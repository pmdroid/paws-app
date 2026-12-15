import { afterEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { beginImplementRun, getWorkItem, insertQueuedItem, listOutbox, type Db } from "../db";
import { findOpenQuestion } from "../questions";
import { saveSchedulingContextSteps } from "../scheduler";
import { decideLinkAsk } from "./link-ask";
import { askSpendBudget, spendOverBudget } from "./spend-budget";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

const NOW = 1_700_000_000_000;
const actor = { workspaceId: "ws", userId: "user-lead", name: "Lea" };
const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function item() {
  const { db, close } = await tempStore();
  open.push(close);
  await insertQueuedItem(db, { id: "PAS-1", sessionKey: "ses_1", title: "Spend" });
  await beginImplementRun(db, "PAS-1", NOW - 10);
  await seed(
    db,
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ delegatedBy: "lead", state: "queued" })
        .where(eq(q.t.workItem.id, "PAS-1")),
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "o", name: "K", createdAt: NOW }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user-lead", linearUserId: "lead", name: "Lea", email: "l@e.com" }),
  );
  await db.transaction(function* (q) {
    yield* q.exec(q.orm.execute(sql`SET LOCAL session_replication_role = replica`));
    yield* q.exec(
      q.orm
        .insert(q.t.runnerCommand)
        .values({ id: "review-1", runnerId: "box", kind: "review", envelope: {}, expiresAt: NOW }),
    );
  });
  await db.run((q) =>
    saveSchedulingContextSteps(q, { itemId: "PAS-1", projectId: "p", projectLeadId: "lead" }),
  );
  return db;
}

let usage = 0;
async function spend(
  db: Db,
  usd: number | null,
  agent = "claude",
  runId = "run-a",
  commandId = `cmd-${usage + 1}`,
) {
  await seed(db, (q) =>
    q.orm.insert(q.t.agentUsage).values({
      id: `usage-${++usage}`,
      commandId,
      runId,
      itemId: "PAS-1",
      workspaceId: "ws",
      agent,
      reported: true,
      observedAt: NOW + usage,
      costMicros: usd === null ? null : BigInt(Math.round(usd * 1_000_000)),
    }),
  );
}

async function ask(db: Db, limit?: number, publicUrl: string | null = "https://paws.example/") {
  const over = await spendOverBudget(db, "PAS-1", limit);
  if (over === null) return null;
  const current = (await getWorkItem(db, "PAS-1"))!;
  const diff = { lines: 793, files: 12 };
  const input = {
    item: current,
    spend: over,
    head: "",
    diff,
    handoff: "Fix it.",
    split: 3,
    now: NOW,
  };
  await askSpendBudget(db, { ...input, publicUrl });
  return (await findOpenQuestion(db, "ses_1"))!;
}

const decide = (db: Db, questionId: string, decision: "continue" | "split" | "stop") =>
  decideLinkAsk(db, {
    questionId,
    decision,
    note: null,
    answeredBy: "lead",
    actor,
    now: NOW + ++usage,
  });

test("a queued item at $59 starts and at $60 asks in awaiting_input, without reviewer spend", async () => {
  const db = await item();
  await spend(db, 30, "claude");
  await spend(db, 29, "codex", "run-b");
  await spend(db, null);
  await spend(db, 5, "claude", "run-a", "review-1");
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

test("Keep going adds the amount it named, and the threshold compares exact micros", async () => {
  const db = await item();
  await spend(db, 1.1);
  expect(await decide(db, (await ask(db, 1.1))!.id, "continue")).toBe("answered");
  await spend(db, 1.1);
  expect(await decide(db, (await ask(db, 1.1))!.id, "continue")).toBe("answered");
  await spend(db, 1.1);
  expect(await spendOverBudget(db, "PAS-1", 1.1)).toMatchObject({ budgetUsd: 3.3 });
  expect(await spendOverBudget(db, "PAS-1", 1)).toMatchObject({ budgetUsd: 3.2 });
});

test("Stop fails the item and Split allows one turn before asking again", async () => {
  const stopped = await item();
  await spend(stopped, 61);
  expect(await decide(stopped, (await ask(stopped))!.id, "stop")).toBe("answered");
  expect(await getWorkItem(stopped, "PAS-1")).toMatchObject({ state: "failed" });
  const split = await item();
  await spend(split, 60);
  expect(await decide(split, (await ask(split))!.id, "split")).toBe("answered");
  expect(await spendOverBudget(split, "PAS-1", undefined)).toBeNull();
  await spend(split, 1);
  expect(await spendOverBudget(split, "PAS-1", undefined)).toMatchObject({ budgetUsd: 60 });
});

test("item_spend_usd 0 never asks", async () => {
  const db = await item();
  await spend(db, 5000);
  expect(await spendOverBudget(db, "PAS-1", 0)).toBeNull();
});

test("without a dashboard link the item still waits on a question in Linear", async () => {
  const db = await item();
  await spend(db, 60);
  expect(await ask(db, undefined, null)).toMatchObject({ kind: "agent", reason: "spend_budget" });
  expect((await getWorkItem(db, "PAS-1"))?.state).toBe("awaiting_input");
});
