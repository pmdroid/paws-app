import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  beginImplementRun,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listOutbox,
  type Db,
} from "../db";
import { findOpenQuestion } from "../questions";
import { saveSchedulingContextSteps } from "../scheduler";
import { decideLinkAsk } from "./link-ask";
import { askSpendBudget, spendOverBudget } from "./spend-budget";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

const NOW = 1_700_000_000_000;
const URL = "https://paws.example/";
const actor = { workspaceId: "ws", userId: "user-lead", name: "Lea" };
const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function item() {
  const { db, close } = await tempStore();
  open.push(close);
  const queued = await insertQueuedItem(db, { id: "PAS-1", sessionKey: "ses_1", title: "Spend" });
  const { run } = await beginImplementRun(db, queued.id, NOW - 10);
  await seed(
    db,
    (q) =>
      q.orm.update(q.t.workItem).set({ delegatedBy: "lead" }).where(eq(q.t.workItem.id, "PAS-1")),
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: NOW }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user-lead", linearUserId: "lead", name: "Lea", email: "lea@example.com" }),
  );
  await db.run((q) =>
    saveSchedulingContextSteps(q, { itemId: "PAS-1", projectId: "p", projectLeadId: "lead" }),
  );
  return { db, runId: run.id };
}

let usage = 0;
async function spend(db: Db, usd: number | null, at = NOW, runId = "run-a", agent = "claude") {
  const id = `usage-${++usage}`;
  await seed(db, (q) =>
    q.orm.insert(q.t.agentUsage).values({
      id,
      commandId: id,
      runId,
      itemId: "PAS-1",
      workspaceId: "ws",
      agent,
      reported: true,
      observedAt: at,
      costMicros: usd === null ? null : BigInt(Math.round(usd * 1_000_000)),
    }),
  );
}

async function ask(db: Db, limit?: number) {
  const over = await spendOverBudget(db, "PAS-1", limit);
  if (over === null) return null;
  const current = (await getWorkItem(db, "PAS-1"))!;
  await askSpendBudget(db, {
    item: current,
    spend: over,
    head: "",
    diff: { lines: 793, files: 12 },
    handoff: "Fix the failing test.",
    split: 3,
    publicUrl: URL,
    now: NOW,
  });
  return (await findOpenQuestion(db, "ses_1"))!;
}

async function decide(db: Db, questionId: string, decision: "continue" | "split" | "stop") {
  return decideLinkAsk(db, {
    questionId,
    decision,
    note: null,
    answeredBy: "lead",
    actor,
    now: NOW + 1,
  });
}

test("an item at $59 starts its turn and at $60 asks to keep going, split or stop", async () => {
  const { db } = await item();
  await spend(db, 59);
  expect(await ask(db)).toBeNull();
  await spend(db, 1);
  const question = await ask(db);
  expect((await getWorkItem(db, "PAS-1"))?.state).toBe("awaiting_input");
  const elicitation = (await listOutbox(db)).find((row) => row.op === "elicitation")!;
  expect(elicitation.payload).toMatchObject({
    questionId: question!.id,
    options: ["Keep going (+$60)", "Split the issue", "Stop"],
  });
  expect(JSON.stringify(elicitation.payload)).toContain(
    "agent spend is $60 across 1 run, at its $60 budget. The latest Closeout diff is 793 lines in 12 files.",
  );
});

test("Keep going raises the budget by one more amount and asks again at $120", async () => {
  const { db } = await item();
  await spend(db, 60);
  const first = (await ask(db))!;
  expect(await decide(db, first.id, "continue")).toBe("answered");
  expect((await getWorkItem(db, "PAS-1"))?.state).toBe("queued");
  expect(JSON.stringify(await listJobs(db))).toContain(
    "A person allowed $60 more: continue the work.\\nFix the failing test.",
  );
  await spend(db, 59.99, NOW + 2);
  expect(await spendOverBudget(db, "PAS-1", undefined)).toBeNull();
  await spend(db, 0.01, NOW + 3);
  expect(await spendOverBudget(db, "PAS-1", undefined)).toMatchObject({ budgetUsd: 120 });
});

test("Stop fails the item at the budget", async () => {
  const { db } = await item();
  await spend(db, 61);
  const question = (await ask(db))!;
  expect(await decide(db, question.id, "stop")).toBe("answered");
  expect(await getWorkItem(db, "PAS-1")).toMatchObject({ state: "failed" });
});

test("Split the issue allows one turn to propose the split, then asks again", async () => {
  const { db } = await item();
  await spend(db, 60);
  const question = (await ask(db))!;
  expect(await decide(db, question.id, "split")).toBe("answered");
  expect(JSON.stringify(await listJobs(db))).toContain("call propose_split with at most 3");
  expect(await spendOverBudget(db, "PAS-1", undefined)).toBeNull();
  await spend(db, 1, NOW + 5);
  expect(await spendOverBudget(db, "PAS-1", undefined)).toMatchObject({ budgetUsd: 60 });
});

test("item_spend_usd 0 never asks", async () => {
  const { db } = await item();
  await spend(db, 5000);
  expect(await spendOverBudget(db, "PAS-1", 0)).toBeNull();
});

test("spend from two runs and two agents adds up, and unpriced usage counts as 0", async () => {
  const { db } = await item();
  await spend(db, 20, NOW, "run-a", "claude");
  await spend(db, 20, NOW, "run-b", "codex");
  await spend(db, null, NOW, "run-b", "claude");
  expect(await spendOverBudget(db, "PAS-1", 50)).toBeNull();
  await spend(db, 10, NOW, "run-b", "codex");
  expect(await spendOverBudget(db, "PAS-1", 50)).toEqual({
    micros: 50_000_000,
    runs: 2,
    budgetUsd: 50,
    stepUsd: 50,
  });
});
