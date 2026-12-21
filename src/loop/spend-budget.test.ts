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
import { withoutForeignKeys } from "../../test/pglite-fixtures";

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
const check = (db: Db, stepUsd = 60) =>
  db.run((q) => spendHoldSteps(q, "PAS-7", { stepUsd, stepTurns: 0, payload: held }));

test("$59 starts and $60 holds; runs and agents add up, reviews don't; 0 never holds; a retry keeps its restart reason", async () => {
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
  const payload = { ...held, reason: "transient_failure", retry: 1 };
  const item = (await getWorkItem(db, "PAS-7"))!;
  await db.transaction((q) => restartSteps(q, item, { reason: "ci", body: "Fix CI.", now: NOW }));
  const hold = await db.run((q) =>
    spendHoldSteps(q, "PAS-7", { stepUsd: 60, stepTurns: 0, payload }),
  );
  expect(hold?.held).toMatchObject({ reason: "ci", payload: { fixRounds: 0, retry: 1 } });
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

const turnsCheck = (db: Db, stepUsd = 0, stepTurns = 15) =>
  db.run((q) => spendHoldSteps(q, "PAS-7", { stepUsd, stepTurns, payload: held }));

async function askAtLimit(db: Db, item: { id: string; version: number }) {
  const over = (await turnsCheck(db, 60))!;
  const input = { itemId: item.id, version: item.version, spend: over, publicUrl: null, now: NOW };
  expect(await db.transaction((q) => holdAtSpendSteps(q, input))).toBe(true);
  const elicitation = (await listOutbox(db)).find((row) => row.op === "elicitation")!;
  const { questionId } = elicitation.payload as { questionId: string };
  return { payload: elicitation.payload, ask: (await getLinkAsk(db, questionId))! };
}

test("14 implementer turns start and 15 hold; reviews, helpers and task commands don't count; 0 never holds; Keep going moves the next hold to 30", async () => {
  const { db, item } = await setup();
  await spend(db, 1, "run-a", "claude", true);
  await db.transaction((q) =>
    recordAgentUsageSteps(q, () => undefined, {
      ...{ runId: "run-a", generation: null, commandId: "helper", itemId: "PAS-7" },
      ...{ workspaceId: "ws", repository: null, agent: "claude", model: null, accountId: null },
      observedAt: NOW,
    }),
  );
  await withoutForeignKeys(db);
  const answer = { runnerId: "r", runId: "run-a", generation: 1, envelope: {}, expiresAt: NOW };
  await db.transaction((q) =>
    q.exec(q.orm.insert(q.t.runnerCommand).values({ ...answer, id: "answer", kind: "task" })),
  );
  await db.transaction((q) =>
    recordAgentUsageSteps(q, () => undefined, {
      ...{ runId: "run-a", generation: 1, commandId: "answer", itemId: "PAS-7" },
      ...{ workspaceId: "ws", repository: null, agent: "claude", model: null, accountId: null },
      observedAt: NOW,
    }),
  );
  for (let turn = 0; turn < 14; turn++) await spend(db, 0, turn < 7 ? "run-a" : "run-b");
  expect(await turnsCheck(db)).toBeNull();
  await spend(db, 0, "run-b");
  expect(await turnsCheck(db, 0, 0)).toBeNull();
  expect(await turnsCheck(db)).toMatchObject({
    underBudget: true,
    turns: { count: 15, limit: 15, step: 15, granted: 0 },
  });
  const { payload, ask } = await askAtLimit(db, item);
  expect(payload).toMatchObject({ options: ["Keep going (+15 turns)", "Stop"] });
  expect(ask).toMatchObject({ title: "This item reached its agent turn limit." });
  expect(ask.detail).toStartWith(
    "It had 15 agent turns; the limit is 15. Agent spend so far is $0",
  );
  await db.transaction((q) => grantSpendSteps(q, ask));
  for (let turn = 15; turn < 29; turn++) await spend(db, 0);
  expect(await turnsCheck(db, 60)).toBeNull();
  await spend(db, 0);
  expect(await turnsCheck(db, 60)).toMatchObject({ turns: { count: 30, limit: 30, granted: 15 } });
});

test("an item over both limits gets one question that names both, and Keep going raises both", async () => {
  const { db, item } = await setup();
  for (let turn = 0; turn < 15; turn++) await spend(db, 4);
  const { payload, ask } = await askAtLimit(db, item);
  expect(payload).toMatchObject({ options: ["Keep going (+$60, +15 turns)", "Stop"] });
  expect(ask.title).toBe("This item reached its agent turn limit and spend budget.");
  expect(ask.detail).toStartWith(
    "It had 15 agent turns; the limit is 15. Agent spend so far is $60 across 1 run, at its $60 budget.",
  );
  await db.transaction((q) => grantSpendSteps(q, ask));
  expect(await turnsCheck(db, 60)).toBeNull();
  expect((await getLinkAsk(db, ask.questionId))!.spend).toMatchObject({
    grantedUsd: 60,
    turns: { granted: 15 },
  });
});
