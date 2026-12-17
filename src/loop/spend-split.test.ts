import { afterEach, expect, test } from "bun:test";
import { JOB_KIND } from "../core";
import {
  consumeSpendSplitSteps,
  deferWorkItemSteps,
  enqueueJob,
  getLinkAsk,
  getWorkItem,
  insertLinkAsk,
  insertQueuedItem,
  listJobs,
  recordAgentUsageSteps,
  spendSplitGrantedSteps,
  type Db,
} from "../db";
import type { StoredQuestion } from "../questions";
import { answerRunnerRepositorySteps } from "./runner-repository";
import { dispatchSpendSplitSteps } from "./spend-budget";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";

const NOW = 1_700_000_000_000;
let close = async () => {};
afterEach(() => close());

const split = {
  itemId: "PAS-7",
  spendSplit: "spend-q",
  handoff: "Split the issue.",
  reason: "answer",
};
const held = { reason: "answer" as const, handoff: "", payload: {} };

async function setup(state = "queued") {
  const store = await tempStore();
  close = store.close;
  const { db } = store;
  await insertQueuedItem(db, { id: "PAS-7", sessionKey: "ses_1", title: "S" });
  await seed(
    db,
    (q) => q.orm.update(q.t.workItem).set({ delegatedBy: "lead", state }),
    (q) =>
      q.orm.insert(q.t.question).values({
        ...{ id: "spend-q", itemId: "PAS-7", sessionId: "ses_1", body: "Spend?" },
        ...{ status: "answered", createdAt: NOW },
      }),
  );
  const spend = { spentUsd: 60, runs: 1, budgetUsd: 60, stepUsd: 60, grantedUsd: 0, held };
  await insertLinkAsk(db, {
    ...{ questionId: "spend-q", itemId: "PAS-7", kind: "spend", headCommit: "", link: "" },
    ...{ title: "Spend", detail: "", answerers: [], createdAt: NOW, spend },
  });
  await seed(db, (q) =>
    q.orm.update(q.t.linkAsk).set({ decision: "split", closedAt: NOW, closedReason: "decided" }),
  );
  await db.transaction((q) =>
    recordAgentUsageSteps(q, () => undefined, {
      ...{ runId: "run-a", generation: 1, commandId: "c1", itemId: "PAS-7" },
      ...{ workspaceId: "ws", repository: null, agent: "claude", model: null, accountId: null },
      ...{ observedAt: NOW, usage: { cost: { amount: 60, currency: "USD" } } },
    }),
  );
  return db;
}

const granted = (db: Db) => db.run((q) => spendSplitGrantedSteps(q, "spend-q"));

test("the grant is consumed once and splitStartedAt is set once", async () => {
  const db = await setup();
  expect(await db.transaction((q) => consumeSpendSplitSteps(q, "spend-q", NOW + 1))).toBe(true);
  expect(await db.transaction((q) => consumeSpendSplitSteps(q, "spend-q", NOW + 2))).toBe(false);
  expect((await getLinkAsk(db, "spend-q"))?.spend?.splitStartedAt).toBe(NOW + 1);
  expect(await granted(db)).toBe(false);
});

test("a staging failure before assignment leaves the grant unused, and the retry job keeps it", async () => {
  const db = await setup("running");
  await enqueueJob(db, { queue: JOB_KIND.resume, jobKey: "split", payload: split, now: NOW });
  const assignment = db.transaction(function* (q) {
    yield* dispatchSpendSplitSteps(q, "PAS-7", split, NOW + 1);
    throw new Error("staging failed");
  });
  await expect(assignment).rejects.toThrow("staging failed");
  expect(await granted(db)).toBe(true);
  const item = (await getWorkItem(db, "PAS-7"))!;
  const retry = { retry: 1, delayMs: 0, handoff: null, message: null, now: NOW + 2 };
  await db.transaction((q) => deferWorkItemSteps(q, item, retry));
  const job = (await listJobs(db)).find((row) => row.jobKey !== "split")!;
  expect(job.payload).toMatchObject({ spendSplit: "spend-q", handoff: split.handoff });
  await db.transaction((q) =>
    dispatchSpendSplitSteps(q, "PAS-7", job.payload as Record<string, unknown>, NOW + 3),
  );
  expect(await granted(db)).toBe(false);
});

test("Retry on the repository question after the split job settled done keeps its handoff and grant", async () => {
  const db = await setup("awaiting_input");
  await enqueueJob(db, { queue: JOB_KIND.resume, jobKey: "split", payload: split, now: NOW });
  await seed(db, (q) => q.orm.update(q.t.job).set({ status: "done" }));
  const question = { id: "repo-q", itemId: "PAS-7", answer: "Retry" } as StoredQuestion;
  await db.transaction((q) =>
    answerRunnerRepositorySteps(q, question, NOW + 1, undefined, {
      ready: false,
    }),
  );
  const job = (await listJobs(db)).find((row) => row.jobKey === "runner-repository:repo-q");
  expect(job?.payload).toMatchObject({ spendSplit: "spend-q", handoff: split.handoff });
});
