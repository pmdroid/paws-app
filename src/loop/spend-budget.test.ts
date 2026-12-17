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
import { restartSteps } from "./operations";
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

async function spend(db: Db, usd: number, runId = "run-a", agent = "claude", review = false) {
  await db.transaction((q) =>
    recordAgentUsageSteps(q, () => undefined, {
      ...{ runId, generation: 1, commandId: crypto.randomUUID(), itemId: "PAS-7" },
      ...{ workspaceId: "ws", repository: null, agent, model: null, accountId: null },
      ...{ observedAt: NOW, ...(review ? { review: true } : {}) },
      usage: { cost: { amount: usd, currency: "USD" } },
    }),
  );
}

const held = { itemId: "PAS-7", runId: "r", reason: "findings", fixRounds: 2, handoff: "Fix." };
const ITEM = { id: "PAS-7", currentRunId: null };
const check = (db: Db, stepUsd?: number) =>
  db.run((q) => spendHoldSteps(q, ITEM, { stepUsd, payload: held, now: NOW }));

test("$59 starts and $60 holds; runs and agents add up, reviews don't; 0 never holds", async () => {
  const { db } = await setup();
  await spend(db, 30, "run-a", "claude");
  await spend(db, 29, "run-b", "codex");
  await spend(db, 100, "run-b", "claude", true);
  expect(await check(db)).toBeNull();
  await spend(db, 1, "run-b", "codex");
  expect(await check(db)).toEqual({
    ...{ spentUsd: 60, runs: 2, budgetUsd: 60, stepUsd: 60, grantedUsd: 0 },
    held: { reason: "findings", handoff: "Fix.", payload: { fixRounds: 0 } },
  });
  expect(await check(db, 0)).toBeNull();
  expect(await check(db, 10)).toMatchObject({ budgetUsd: 10, stepUsd: 10 });
});

test("a queued item moves to awaiting_input with the spend question, and Keep going's grant moves the next hold to $120", async () => {
  const { db, item } = await setup();
  await spend(db, 60);
  const hold = (await check(db))!;
  const input = { itemId: item.id, version: item.version, spend: hold, publicUrl: null, now: NOW };
  expect(await db.transaction((q) => holdAtSpendSteps(q, input))).toBe(true);
  const waiting = { state: "awaiting_input", version: item.version + 1 };
  expect(await getWorkItem(db, item.id)).toMatchObject(waiting);
  const elicitation = (await listOutbox(db)).find((row) => row.op === "elicitation")!;
  expect(elicitation.payload).toMatchObject({ options: ["Keep going (+$60)", "Stop"] });
  const { questionId } = elicitation.payload as { questionId: string };
  const ask = (await getLinkAsk(db, questionId))!;
  await db.transaction((q) => grantSpendSteps(q, ask));
  await spend(db, 59);
  expect(await check(db)).toBeNull();
  await spend(db, 1);
  expect(await check(db)).toMatchObject({ spentUsd: 120, budgetUsd: 120, grantedUsd: 60 });
});

test("a deferred retry keeps the reason of the restart it retries", async () => {
  const { db, item } = await setup();
  await db.transaction((q) => restartSteps(q, item, { reason: "ci", body: "Fix CI.", now: NOW }));
  await spend(db, 60);
  const payload = { ...held, reason: "transient_failure", retry: 1 };
  const hold = await db.run((q) => spendHoldSteps(q, item, { stepUsd: 60, payload, now: NOW }));
  expect(hold?.held).toMatchObject({ reason: "ci", payload: { fixRounds: 0, retry: 1 } });
});
