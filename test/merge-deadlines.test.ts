import { mergeHarnessPg } from "./merge/advance-harness";
import { askSteps, mergeWaitActions, questionEffects } from "../src/loop";
import { answerPg } from "./questions";
import { expect, onTestFinished, test } from "bun:test";
import { workspaceWithRunners, NOW } from "./runner-slot-fixture";
import { tempStore } from "./pglite";
import { JOB_KIND, type MergeReason } from "../src/core";
import {
  applyWorkItemEvent,
  insertQueuedItem,
  saveItemDependenciesSteps,
  applyWorkCommandSteps,
  claimNextJob,
  enqueueJob,
  getJob,
  getWorkItem,
  joinMergeQueue,
  listMergeQueues,
  openQuestionRowSteps,
  listOpenQuestions,
  listWaitsSteps,
  recordItemPullRequest,
  recordWaitSteps,
  saveMergeWaitSteps,
} from "../src/db";
import { parkMerge } from "../src/merge";
import { sweepLiveness } from "../src/liveness";
import { beginMergeCall } from "./merge-calls";

const hour = 3600000;
const link = "https://github.com/acme/app/pull/11";
async function fixture() {
  const { db, close } = await tempStore();
  onTestFinished(close);
  const { queue } = await workspaceWithRunners(db);
  async function add(id: string) {
    await queue(id);
    for (const event of ["dispatched", "turn_ended", "closeout_accepted"] as const)
      await applyWorkItemEvent(db, id, event, { now: NOW });
    await joinMergeQueue(db, { itemId: id, repository: "acme/app", now: NOW });
  }
  await add("a");
  await recordItemPullRequest(db, { itemId: "a", pullNumber: 11, pullUrl: link, openedAt: NOW });
  const record = (id: string, reason: MergeReason, now = NOW) =>
    db.transaction((q) =>
      saveMergeWaitSteps(q, id, reason, "Missing " + reason, now, now + 60000, {
        repository: "acme/app",
      }),
    );
  const sweep = (now: number) => sweepLiveness(db, now);
  return { db, add, record, sweep };
}
for (const [reason, duration] of [
  ["review", 24 * hour],
  ["dependencies", 24 * hour],
  ["review_unreadable", hour],
  ["merge_unavailable", hour],
  ["merge_plugin", hour],
  ["merge_installation", hour],
  ["repository_config", 0],
] as const) {
  test(reason + " asks once, remains in the merge lane and closes when the wait ends", async () => {
    const { db, sweep, record } = await fixture();
    const due = NOW + duration;
    await record("a", reason);
    expect((await db.run((q) => listWaitsSteps(q, ["a"])))[0]?.deadlineAt).toBe(due);
    if (duration) {
      await sweep(due - 1);
      expect(await listOpenQuestions(db)).toHaveLength(0);
      await record("a", reason, due - 1);
    }
    await sweep(due);
    await sweep(due + 1);
    const open = await listOpenQuestions(db);
    expect(open).toHaveLength(1);
    expect((await db.run((q) => openQuestionRowSteps(q, "session-a")))?.kind).toBe("ci-help");
    expect(open[0]?.body).toContain(link);
    expect(open[0]?.body).toContain("Missing " + reason);
    if (reason === "review_unreadable") expect(await listMergeQueues(db)).toHaveLength(0);
    await record("a", "ci", due + 2);
    expect(await listOpenQuestions(db)).toHaveLength(0);
  });
}
const QUESTION = " What should Paws do?";
const WAITED =
  " Paws keeps checking. Reply with guidance to send the task back to its agent, or stop the task.";
test.each<[string, MergeReason, object, string]>([
  [
    "an approval",
    "review",
    { fact: { code: "approval" } },
    `${link}\n\nWaiting for an approving review on the pull request.${QUESTION}`,
  ],
  [
    "an approval before the merge queue",
    "review",
    { fact: { code: "approval", queue: true } },
    `${link}\n\nWaiting for an approving review on pull request #11. It joins the pmdroid/paws-app merge queue once approved.${QUESTION}`,
  ],
  [
    "open threads",
    "review",
    { fact: { code: "threads", open: 1 }, asks: { threads: [`${link}#discussion_r1`] } },
    `Waiting for 1 unresolved review thread: ${link}#discussion_r1${QUESTION}`,
  ],
  [
    "reviews it can't read",
    "review_unreadable",
    {},
    `${link}\n\nCould not read the pull request's reviews.${QUESTION}`,
  ],
  [
    "the code host's own rule",
    "github_review",
    { link, said: "Waiting on code owner review from acme/web.", fact: { code: "approval" } },
    `${link} has waited 24 hours for a review before it can join the GitHub merge queue. Waiting on code owner review from acme/web.${WAITED}`,
  ],
])("a wait without a line still asks in full about %s", async (_name, reason, detail, body) => {
  const { db, sweep } = await fixture();
  await db.transaction((q) =>
    saveMergeWaitSteps(q, "a", reason, null, NOW, NOW + 60_000, {
      ...{ repository: "acme/app", ...detail },
    }),
  );
  await sweep(NOW + 24 * hour);
  expect((await listOpenQuestions(db)).map((question) => question.body)).toEqual([body]);
});
test("three blocked merges share a single provider question", async () => {
  const { db, add, sweep, record } = await fixture();
  await add("b");
  await add("c");
  for (const id of ["a", "b", "c"]) await record(id, "merge_unavailable");
  await sweep(NOW + hour);
  expect(await listOpenQuestions(db)).toHaveLength(1);
  const rows = await db.run((q) => listWaitsSteps(q));
  expect(rows).toHaveLength(3);
  expect(new Set(rows.map((w) => w.questionId)).size).toBe(1);
});
test("unknown merge outcome uses the merge call clock and frees the next item", async () => {
  const { db, add, sweep } = await fixture();
  await beginMergeCall(db, "a", "head", NOW);
  await add("b");
  await db.transaction((q) => recordWaitSteps(q, { itemId: "b", reason: "ahead" }, NOW + hour - 1));
  const next = await enqueueJob(db, {
    queue: JOB_KIND.merge,
    payload: { itemId: "b" },
    now: NOW,
    runAt: NOW + hour * 2,
  });
  const now = NOW + hour - 1;
  await enqueueJob(db, { queue: JOB_KIND.merge, payload: { itemId: "a" }, now });
  const job = (await claimNextJob(db, { queues: [JOB_KIND.merge], now }))!;
  expect(await parkMerge(db, job, now, { reason: "merge_outcome" })).toBe("parked");
  await sweep(now);
  expect(await listOpenQuestions(db)).toHaveLength(0);
  await sweep(now + 1);
  const [ask] = await listOpenQuestions(db);
  expect(ask?.body).toContain("may have gone through");
  expect(ask?.body).toContain(link);
  expect((await getJob(db, next))?.runAt).toBe(now + 1);
  expect((await listMergeQueues(db)).map((row) => row.itemId)).toEqual(["b"]);
});
test("merge without it releases only the stopped blocker shown and checks the new blocker before merging", async () => {
  const h = await mergeHarnessPg(await tempStore(), { settings: { order: "queue" } });
  onTestFinished(() => h.cleanup());
  const id = "ENG-1";
  await h.addItem(id);
  const now = h.clock.now();
  await insertQueuedItem(h.db, { id: "old", now });
  const save = (...refs: string[]) =>
    h.db.transaction((q) =>
      saveItemDependenciesSteps(
        q,
        id,
        refs.map((ref) => ({ kind: "item", ref })),
      ),
    );
  const cancel = (itemId: string) =>
    h.db.transaction((q) =>
      applyWorkCommandSteps(q, { type: "cancel", itemId, source: "dashboard", requestedAt: now }),
    );
  const park = async () => {
    const step = await h.pass(id);
    if (step.kind !== "wait" || step.reason !== "dependencies")
      throw new Error("Expected a dependency wait");
    const queue = "merge-test-" + h.clock.now();
    await enqueueJob(h.db, { queue, payload: { itemId: id }, now });
    const job = (await claimNextJob(h.db, { queues: [queue], now }))!;
    expect(await parkMerge(h.db, job, h.clock.now(), step, mergeWaitActions)).toBe("parked");
    h.clock.advance(10);
  };
  await save("old");
  await park();
  expect(await listOpenQuestions(h.db)).toHaveLength(0);
  await cancel("old");
  await park();
  await park();
  const questions = await listOpenQuestions(h.db);
  expect(questions).toHaveLength(1);
  expect(questions[0]?.body).toContain("cancelled");
  await insertQueuedItem(h.db, { id: "later", now });
  await cancel("later");
  await save("old", "later");
  const answer = () =>
    answerPg(
      h.db,
      {
        sessionId: "ses-" + id,
        body: "Merge without it",
        deliveryId: String(h.clock.now()),
        answeredBy: "owner",
        now: h.clock.now(),
      },
      questionEffects(h.db, { now: h.clock.now() }),
    );
  await answer();
  await park();
  expect(h.github.merged).toHaveLength(0);
  const [second] = await listOpenQuestions(h.db);
  expect(second?.body).toContain("later");
  expect(second?.body).not.toContain("old (cancelled)");
  await answer();
  expect(await h.pass(id)).toEqual({ kind: "merged" });
});

test("a blocking question takes the place of an unanswered GitHub review reminder", async () => {
  const { db, record, sweep } = await fixture();
  await record("a", "github_review");
  await sweep(NOW + 24 * hour);
  expect(await listOpenQuestions(db)).toHaveLength(1);
  const item = (await getWorkItem(db, "a"))!;
  await db.transaction((q) =>
    askSteps(
      q,
      {
        itemId: item.id,
        sessionId: item.sessionId,
        runId: item.currentRunId,
        version: item.version,
      },
      "clarification",
      "Retry this operation?",
      { now: NOW + 25 * hour },
    ),
  );
  expect((await listOpenQuestions(db)).map((question) => question.body)).toEqual([
    "Retry this operation?",
  ]);
});
test("a queue deadline wakes the merge worker to check GitHub before declaring a failure", async () => {
  const { db, record, sweep } = await fixture();
  const due = NOW + 24 * hour;
  const id = await enqueueJob(db, {
    queue: JOB_KIND.merge,
    payload: { itemId: "a" },
    now: NOW,
    runAt: due + hour,
  });
  await record("a", "github_queue");
  await sweep(due - 1);
  expect((await getJob(db, id))?.runAt).toBe(due + hour);
  await sweep(due);
  expect((await getWorkItem(db, "a"))?.state).toBe("merge_queue");
  expect((await getJob(db, id))?.runAt).toBe(due);
  expect((await db.run((q) => listWaitsSteps(q, ["a"])))[0]?.since).toBe(NOW);
  await applyWorkItemEvent(db, "a", "merge_accepted", { now: due + 1 });
  expect((await getWorkItem(db, "a"))?.state).toBe("merged");
});
