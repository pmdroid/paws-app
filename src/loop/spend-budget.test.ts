import { afterEach, expect, test } from "bun:test";
import {
  getLinkAsk,
  getWorkItem,
  grantSpendSteps,
  insertQueuedItem,
  listOutbox,
  recordAgentUsageSteps,
  type Db,
} from "../db";
import { holdAtSpendSteps, spendHoldSteps } from "./spend-budget";
import { tempStore } from "../../test/pglite";

const NOW = 1_700_000_000_000;
let close = async () => {};
afterEach(() => close());

async function setup() {
  const store = await tempStore();
  close = store.close;
  const item = await insertQueuedItem(store.db, { id: "PAS-7", sessionKey: "ses_1", title: "S" });
  return { db: store.db, item };
}

let command = 0;
async function spend(db: Db, usd: number, runId = "run-a", agent = "claude", review = false) {
  await db.transaction((q) =>
    recordAgentUsageSteps(q, () => undefined, {
      ...{ runId, generation: 1, commandId: `c${++command}`, itemId: "PAS-7" },
      ...{ workspaceId: "ws", repository: null, agent, model: null, accountId: null },
      ...{ observedAt: NOW, ...(review ? { review: true } : {}) },
      usage: { cost: { amount: usd, currency: "USD" } },
    }),
  );
}

const payload = { ...{ itemId: "PAS-7", runId: "run-a", reason: "findings" }, fixRounds: 2 };
const held = { ...payload, handoff: "Fix the findings.", admissionRunnerId: "r", limit: 3 };
const check = (db: Db, stepUsd?: number) =>
  db.run((q) => spendHoldSteps(q, "PAS-7", { stepUsd, payload: held }));

test("$59 starts and $60 holds; runs and agents add up, reviews don't; 0 never holds", async () => {
  const { db } = await setup();
  await spend(db, 30, "run-a", "claude");
  await spend(db, 29, "run-b", "codex");
  await spend(db, 100, "run-b", "claude", true);
  expect(await check(db)).toBeNull();
  await spend(db, 1, "run-b", "codex");
  expect(await check(db)).toEqual({
    ...{ spentUsd: 60, runs: 2, budgetUsd: 60, stepUsd: 60, grantedUsd: 0 },
    held: { reason: "findings", handoff: "Fix the findings.", payload: { fixRounds: 2, limit: 3 } },
  });
  expect(await check(db, 0)).toBeNull();
  expect(await check(db, 10)).toMatchObject({ budgetUsd: 10, stepUsd: 10 });
});

test("a queued item moves to awaiting_input with the spend question, and Keep going's grant moves the next hold to $120", async () => {
  const { db, item } = await setup();
  await spend(db, 60);
  const hold = (await check(db))!;
  expect(
    await db.transaction((q) =>
      holdAtSpendSteps(q, {
        ...{ itemId: item.id, version: item.version, spend: hold },
        ...{ publicUrl: null, now: NOW },
      }),
    ),
  ).toBe(true);
  expect((await getWorkItem(db, item.id))?.state).toBe("awaiting_input");
  const elicitation = (await listOutbox(db)).find((row) => row.op === "elicitation")!;
  expect(elicitation.payload).toMatchObject({ options: ["Keep going (+$60)", "Stop"] });
  const { questionId } = elicitation.payload as { questionId: string };
  const ask = (await getLinkAsk(db, questionId))!;
  await db.transaction((q) => grantSpendSteps(q, ask));
  expect(await check(db)).toBeNull();
  await spend(db, 59);
  expect(await check(db)).toBeNull();
  await spend(db, 1);
  expect(await check(db)).toMatchObject({ spentUsd: 120, budgetUsd: 120, grantedUsd: 60 });
});
