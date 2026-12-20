import { afterEach, expect, test } from "bun:test";
import {
  getLinkAsk,
  getWorkItem,
  listJobs,
  insertQueuedItem,
  listOutbox,
  openSpendLinkAsksSteps,
  recordAgentUsageSteps,
  updateSettingSectionsSteps,
  type Db,
  type LinkAskSpend,
  type Q,
} from "../db";
import { JOB_KIND } from "../core";
import { getQuestion } from "../questions";
import { askWithLinkSteps, keepGoingUnderLimit, LIMIT_RAISED_NOTE } from "./link-ask";
import { holdAtSpendSteps, spendHoldSteps, underLimitsSteps } from "./spend-budget";
import { tempStore } from "../../test/pglite";

const NOW = 1_700_000_000_000;
let close = async () => {};
afterEach(() => close());

async function setup() {
  const store = await tempStore();
  close = store.close;
  // The limits a workspace that had both switches on keeps after the startup upgrade.
  await limits(store.db, { turns: 15, spend_usd: 60 });
  return store.db;
}

async function limits(db: Db, item_limits: { turns?: number; spend_usd?: number }) {
  await db.transaction((q) =>
    updateSettingSectionsSteps(q, ["item_limits"], () => ({ item_limits })),
  );
}

async function heldItem(
  db: Db,
  id: string,
  turns: number,
  usd: number,
  repo: LinkAskSpend["repositoryLimits"] = {},
) {
  await insertQueuedItem(db, { id, sessionKey: `ses_${id}`, title: id });
  for (let turn = 0; turn < turns; turn++)
    await db.transaction((q) =>
      recordAgentUsageSteps(q, () => undefined, {
        ...{ runId: "run", generation: 1, commandId: crypto.randomUUID(), itemId: id },
        ...{ workspaceId: "ws", repository: null, agent: "a", model: null, accountId: null },
        ...{ observedAt: NOW, usage: { cost: { amount: usd, currency: "USD" } } },
      }),
    );
  const item = (await getWorkItem(db, id))!;
  const payload = { reason: "findings", handoff: "Fix." };
  const spend = await db.run((q) => spendHoldSteps(q, id, { stepUsd: 60, stepTurns: 15, payload }));
  const where = { itemId: id, version: item.version, publicUrl: null, now: NOW };
  const input = { ...where, spend: { ...spend!, repositoryLimits: repo } };
  expect(await db.transaction((q) => holdAtSpendSteps(q, input))).toBe(true);
  return (await db.run((q) => openSpendLinkAsksSteps(q))).find((ask) => ask.itemId === id)!;
}

const resume = async (db: Db, questionId: string) => {
  const spend = (await getLinkAsk(db, questionId))!.spend!;
  const under = (q: Q, id: string) => underLimitsSteps(q, id, spend);
  return (await keepGoingUnderLimit(db, questionId, under, NOW + 1)) !== null;
};

test("an item at 15 turns restarts at a limit of 20 with no new question and stays waiting at 15", async () => {
  const db = await setup();
  const ask = await heldItem(db, "PAS-1", 15, 0);
  await limits(db, { turns: 15 });
  expect(await resume(db, ask.questionId)).toBe(false);
  expect(await getLinkAsk(db, ask.questionId)).toEqual(ask);
  expect(await getQuestion(db, ask.questionId)).toMatchObject({ status: "open" });
  await limits(db, { turns: 20 });
  expect(await resume(db, ask.questionId)).toBe(true);
  expect((await getWorkItem(db, "PAS-1"))!.state).not.toBe("awaiting_input");
  const decided = (await getLinkAsk(db, ask.questionId))!;
  expect([decided.decision, decided.spend?.turns?.granted]).toEqual(["continue", 0]);
  const outbox = (await listOutbox(db)).map((row) => `${row.op} ${JSON.stringify(row.payload)}`);
  expect(outbox.filter((row) => row.startsWith("elicitation")).length).toBe(1);
  expect(outbox.some((row) => row.includes(LIMIT_RAISED_NOTE))).toBe(true);
});

test("items over only the spend limit restart; one over both restarts only when both allow it", async () => {
  const db = await setup();
  const spendOnly = [await heldItem(db, "PAS-1", 2, 30), await heldItem(db, "PAS-2", 3, 20)];
  const both = await heldItem(db, "PAS-3", 15, 4);
  await limits(db, { spend_usd: 100, turns: 15 });
  for (const ask of spendOnly) expect(await resume(db, ask.questionId)).toBe(true);
  expect(await resume(db, both.questionId)).toBe(false);
  await limits(db, { spend_usd: 100, turns: 20 });
  expect(await resume(db, both.questionId)).toBe(true);
});

test("an item waiting on a review-rounds question is not touched", async () => {
  const db = await setup();
  const item = await insertQueuedItem(db, { id: "PAS-1", sessionKey: "ses_1", title: "R" });
  const { question } = await db.transaction((q) =>
    askWithLinkSteps(q, {
      ...{ item, runId: item.currentRunId, kind: "rounds", head: "1234567abcdef", detail: "" },
      rounds: {
        ...{ rounds: [{ head: "1234567abcdef", findings: 2, lines: 40 }], open: [] },
        ...{ bugClass: null, limit: 4, handoff: "" },
      },
      ...{ publicUrl: "https://paws.example/", now: NOW },
    }),
  );
  await limits(db, { turns: 100, spend_usd: 1000 });
  expect(await db.run((q) => openSpendLinkAsksSteps(q))).toEqual([]);
  expect(await getQuestion(db, question.id)).toMatchObject({ status: "open" });
});

test("a save, or a hold already under the saved limits, queues the recheck; a paws.yaml limit holds", async () => {
  const db = await setup();
  const pinned = await heldItem(db, "PAS-1", 15, 0, { item_turns: 15 });
  const queued = async () =>
    (await listJobs(db)).filter((job) => job.queue === JOB_KIND.itemLimitsSaved).length;
  await limits(db, { turns: 20 });
  expect(await queued()).toBe(2);
  expect(await resume(db, pinned.questionId)).toBe(false);
  await heldItem(db, "PAS-2", 15, 0);
  expect(await queued()).toBe(3);
});
