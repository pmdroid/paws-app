import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../core";
import {
  resetOtherLaneCiFailuresSteps,
  JobLoop,
  sessionActivitySteps,
  applyWorkItemEvent,
  claimNextJob,
  enqueueJob,
  recordWaitSteps,
  insertQueuedItem,
  getConfirmedRemoteMerge,
  getJob,
  getWorkItem,
  joinMergeQueue,
  listCiReruns,
  listCiRounds,
  listJobs,
  listMergeQueues,
  listOpenQuestions,
  listRebaseReturns,
  listReviewEscapes,
  mintPawsKeySteps,
  pendingPullCiFailures,
  rebaseReturnedFor,
  recordCiRerun,
  recordCiRunSteps,
  upsertCloseoutStepSteps,
  type CloseoutStepWrite,
  recordRebaseReturn,
  saveWorkItemProject,
  markPersonMergeSteps,
} from "../db";
import { findOpenQuestion } from "../questions";
import {
  createFakeMergeQueue,
  fakeWorkflowCheck,
  CLOSEOUT_DIGEST,
  CLOSEOUT_RECHECK_DIGEST,
  LOG_TAIL,
  type HarnessItem,
  failingTest,
  mergeHarnessPg,
  pendingCi,
  type MergeHarnessPg,
} from "../../test/merge/advance-harness";
import { parkMerge } from "./wait";
import { REBASE_CONFLICT_INSTRUCTION } from "./orders";
import { tempStore } from "../../test/pglite";

let harness: MergeHarnessPg | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

async function start(settings: Parameters<typeof mergeHarnessPg>[1] = {}) {
  harness = await mergeHarnessPg(await tempStore(), settings);
  return harness;
}

async function resumes(h: MergeHarnessPg) {
  return (await listJobs(h.db))
    .filter((job) => job.queue === JOB_KIND.resume)
    .map((job) => job.payload as { itemId: string; handoff: string; reason: string });
}

function mergedOrder(h: MergeHarnessPg, ids: string[]): string[] {
  return h.github.merged.map((merge) => ids[merge.number - 1]!);
}

async function passUntilMerged(h: MergeHarnessPg, id: string) {
  let step = await h.pass(id);
  for (let pass = 0; pass < 3 && step.kind === "wait" && step.reason === "ci"; pass++)
    step = await h.pass(id);
  return step;
}

async function queued(h: MergeHarnessPg): Promise<string[]> {
  return (await listMergeQueues(h.db)).map((entry) => entry.itemId);
}

describe("advanceMerge in the repository merge queue", () => {
  test("ready tasks merge one at a time in the order they joined, and hear each place once", async () => {
    const h = await start({ settings: { order: "queue" } });
    const ids = ["ENG-103", "ENG-101", "ENG-102"];
    for (const id of ids) await h.addItem(id);
    h.state.ci = pendingCi;
    for (const id of ids) {
      await h.pass(id);
      h.clock.advance(1_000);
    }
    expect(await queued(h)).toEqual(ids);
    expect(await h.pass("ENG-101")).toMatchObject({
      kind: "wait",
      reason: "ahead",
      queued: true,
      message: "Second in the acme/app queue. ENG-103 merges first.",
    });
    expect(await h.pass("ENG-103")).toMatchObject({ kind: "wait", reason: "ci" });
    expect(h.github.merged).toEqual([]);

    h.state.ci = () => undefined;
    expect(await h.pass("ENG-101")).toMatchObject({ kind: "wait", reason: "ahead" });
    expect(await h.pass("ENG-103")).toEqual({ kind: "merged" });
    expect(await h.pass("ENG-101")).toEqual({ kind: "merged" });
    expect(await h.pass("ENG-102")).toEqual({ kind: "merged" });
    expect(mergedOrder(h, ids)).toEqual(ids);
    expect(await queued(h)).toEqual([]);
    expect(h.bodies("status").filter((body) => body.includes("acme/app queue"))).toEqual([
      "Second in the acme/app queue. ENG-103 merges first.",
      "Third in the acme/app queue. ENG-101 merges first.",
      "First in the acme/app queue. Merging next.",
      "First in the acme/app queue. Merging next.",
    ]);
  });

  test("a task waiting for a review holds no place, and a ci-green task merges on its own", async () => {
    const h = await start({ settings: { order: "queue" } });
    const ids = ["ENG-111", "ENG-112", "ENG-113", "ENG-114"];
    const items = [];
    for (const id of ids) items.push(await h.addItem(id));
    h.state.orders.set("ENG-114", "ci-green");
    h.state.reviews.set(3, "REVIEW_REQUIRED");
    const hotfix = items[3]!.accepted;
    h.state.ci = (head) => (head === hotfix ? undefined : pendingCi());
    for (const id of ids) {
      await h.pass(id);
      h.clock.advance(1_000);
    }
    expect(await queued(h)).toEqual(["ENG-111", "ENG-112"]);
    expect(mergedOrder(h, ids)).toEqual(["ENG-114"]);
    expect(h.bodies("afterPullRequest")).toEqual([
      "Waiting for an approving review on [pull request #3](https://github.com/acme/app/pull/3). It joins the acme/app merge queue once approved.",
    ]);

    h.state.ci = () => undefined;
    expect(await h.pass("ENG-111")).toEqual({ kind: "merged" });
    expect(await h.pass("ENG-112")).toEqual({ kind: "merged" });
    expect(await h.pass("ENG-113")).toMatchObject({ kind: "wait", reason: "review" });
    h.state.reviews.set(3, "APPROVED");
    expect(await h.pass("ENG-113")).toEqual({ kind: "merged" });
    expect(mergedOrder(h, ids)).toEqual(["ENG-114", "ENG-111", "ENG-112", "ENG-113"]);
  });

  test("a CI failure at the front goes back to the agent, wakes the task behind, and the fix rejoins at the end", async () => {
    const h = await start({ settings: { order: "queue" } });
    const ids = ["ENG-121", "ENG-122", "ENG-123"];
    const items = [];
    for (const id of ids) items.push(await h.addItem(id));
    h.state.ci = pendingCi;
    for (const id of ids) {
      await h.pass(id);
      h.clock.advance(1_000);
    }
    await h.db.transaction((q) =>
      recordWaitSteps(q, { itemId: "ENG-122", reason: "ahead" }, h.clock.now()),
    );
    const behind = await enqueueJob(h.db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "ENG-122" },
      runAt: h.clock.now() + 300_000,
      now: h.clock.now(),
    });

    await insertQueuedItem(h.db, { id: "ENG-124", now: h.clock.now() });
    await h.db.transaction((q) =>
      recordWaitSteps(q, { itemId: "ENG-124", reason: "review" }, h.clock.now()),
    );
    const review = await enqueueJob(h.db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "ENG-124" },
      runAt: h.clock.now() + 300_000,
      now: h.clock.now(),
    });

    const failing = items[0]!.accepted;
    h.state.ci = (head) => (head === failing ? failingTest() : undefined);
    expect(await h.pass("ENG-121")).toEqual({ kind: "returned" });
    expect((await getJob(h.db, behind))?.runAt).toBe(h.clock.now());
    expect((await getJob(h.db, review))?.runAt).toBe(h.clock.now() + 300_000);
    expect((await resumes(h)).map((payload) => [payload.itemId, payload.reason])).toEqual([
      ["ENG-121", "ci"],
    ]);
    expect(await queued(h)).toEqual(["ENG-122", "ENG-123"]);

    expect(await h.pass("ENG-122")).toEqual({ kind: "merged" });
    await h.requeue("ENG-121", "fixed\n");
    h.clock.advance(1_000);
    expect(await h.pass("ENG-121")).toMatchObject({ kind: "wait", reason: "ahead" });
    expect(await queued(h)).toEqual(["ENG-123", "ENG-121"]);
    expect(await h.pass("ENG-123")).toEqual({ kind: "merged" });
    expect(await h.pass("ENG-121")).toEqual({ kind: "merged" });
    expect(mergedOrder(h, ids)).toEqual(["ENG-122", "ENG-123", "ENG-121"]);
  });

  test("changes requested at the front leave the queue and wake the task behind", async () => {
    const h = await start({ settings: { order: "queue" } });
    const ids = ["ENG-125", "ENG-126"];
    for (const id of ids) await h.addItem(id);
    h.state.ci = pendingCi;
    for (const id of ids) {
      await h.pass(id);
      h.clock.advance(1_000);
    }
    await h.db.transaction((q) =>
      recordWaitSteps(q, { itemId: "ENG-126", reason: "ahead" }, h.clock.now()),
    );
    const behind = await enqueueJob(h.db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "ENG-126" },
      runAt: h.clock.now() + 300_000,
      now: h.clock.now(),
    });

    h.state.reviews.set(1, "CHANGES_REQUESTED");
    expect(await h.pass("ENG-125")).toMatchObject({ kind: "wait", reason: "review" });
    expect(await queued(h)).toEqual(["ENG-126"]);
    expect((await getJob(h.db, behind))?.runAt).toBe(h.clock.now());
  });

  test("main dropping its Closeout policy leaves every waiting task accepted and in its place", async () => {
    const h = await start({ settings: { order: "queue" } });
    const ids = ["ENG-165", "ENG-166"];
    for (const id of ids) await h.addItem(id);
    h.state.ci = pendingCi;
    for (const id of ids) {
      await h.pass(id);
      h.clock.advance(1_000);
    }
    h.state.policyDigest = "";
    h.state.recheckDigest = "";
    expect(await h.pass("ENG-166")).toMatchObject({ kind: "wait", reason: "ahead" });
    expect((await listJobs(h.db)).filter((job) => job.queue === JOB_KIND.reverify)).toEqual([]);
    expect(await queued(h)).toEqual(ids);
    h.state.ci = () => undefined;
    expect(await passUntilMerged(h, "ENG-165")).toEqual({ kind: "merged" });
    expect(await passUntilMerged(h, "ENG-166")).toEqual({ kind: "merged" });
    expect(h.verified).toEqual([]);
  });

  test("a re-verifying task keeps its place without holding the lane, and merges next once accepted", async () => {
    const h = await start({ settings: { order: "queue", mainMoved: "ci" } });
    const ids = ["ENG-141", "ENG-142", "ENG-143", "ENG-144"];
    for (const id of ids) await h.addItem(id);
    h.state.ci = pendingCi;
    for (const id of ids) {
      await h.pass(id);
      h.clock.advance(1_000);
    }
    await applyWorkItemEvent(h.db, "ENG-141", "reverify_requested");
    expect(
      (await listMergeQueues(h.db)).map((entry) => [entry.itemId, entry.position, entry.busy]),
    ).toEqual([
      ["ENG-141", 1, true],
      ["ENG-142", 2, false],
      ["ENG-143", 3, false],
      ["ENG-144", 4, false],
    ]);

    h.state.ci = () => undefined;
    expect(await h.pass("ENG-143")).toMatchObject({
      kind: "wait",
      reason: "ahead",
      message: "Third in the acme/app queue. ENG-142 merges first.",
    });
    expect(await h.pass("ENG-142")).toEqual({ kind: "merged" });
    expect(await passUntilMerged(h, "ENG-143")).toEqual({ kind: "merged" });
    expect(await queued(h)).toEqual(["ENG-141", "ENG-144"]);

    await h.closeout("ENG-141");
    expect(await h.pass("ENG-144")).toMatchObject({
      kind: "wait",
      reason: "ahead",
      message: "Second in the acme/app queue. ENG-141 merges first.",
    });
    expect(await passUntilMerged(h, "ENG-141")).toEqual({ kind: "merged" });
    expect(await passUntilMerged(h, "ENG-144")).toEqual({ kind: "merged" });
    expect(mergedOrder(h, ids)).toEqual(["ENG-142", "ENG-143", "ENG-141", "ENG-144"]);
  });

  test("a policy digest change alone leaves every waiting task accepted and in its place", async () => {
    const h = await start({ settings: { order: "queue" } });
    const ids = ["ENG-161", "ENG-162", "ENG-163"];
    for (const id of ids) await h.addItem(id);
    h.state.ci = pendingCi;
    for (const id of ids) {
      await h.pass(id);
      h.clock.advance(1_000);
    }
    h.state.policyDigest = "sha256:changed-policy";
    for (const id of ids.toReversed()) expect(await h.pass(id)).toMatchObject({ kind: "wait" });
    expect(await Promise.all(ids.map(async (id) => (await getWorkItem(h.db, id))?.state))).toEqual(
      ids.map(() => "merge_queue"),
    );
    expect((await listJobs(h.db)).filter((job) => job.queue === JOB_KIND.reverify)).toEqual([]);
    h.state.ci = () => undefined;
    expect(await passUntilMerged(h, "ENG-161")).toEqual({ kind: "merged" });
    expect(mergedOrder(h, ids)).toEqual(["ENG-161"]);
    expect(h.verified).toEqual([]);
  });

  test("a `recheck: true` check change re-verifies every waiting task at once, each keeping its place", async () => {
    const h = await start({ settings: { order: "queue" } });
    const ids = ["ENG-151", "ENG-152", "ENG-153", "ENG-154", "ENG-155"];
    for (const id of ids) await h.addItem(id);
    h.state.ci = pendingCi;
    for (const id of ids) {
      await h.pass(id);
      h.clock.advance(1_000);
    }
    h.state.policyDigest = "sha256:changed-policy";
    h.state.recheckDigest = "sha256:changed-recheck";
    for (const id of ids.toReversed()) expect(await h.pass(id)).toEqual({ kind: "returned" });
    expect(await Promise.all(ids.map(async (id) => (await getWorkItem(h.db, id))?.state))).toEqual(
      ids.map(() => "verifying"),
    );
    const reverify = (await listJobs(h.db)).filter((job) => job.queue === JOB_KIND.reverify);
    expect(reverify.map((job) => (job.payload as { itemId: string }).itemId).toSorted()).toEqual(
      ids,
    );
    expect(new Set(reverify.map((job) => job.status))).toEqual(new Set(["pending"]));
    expect(new Set(reverify.map((job) => job.runAt))).toEqual(new Set([h.clock.now()]));
    expect((await listMergeQueues(h.db)).map((entry) => [entry.itemId, entry.busy])).toEqual(
      ids.map((id) => [id, true]),
    );
    expect(h.github.merged).toEqual([]);
    const running = [];
    for (const _ of ids)
      running.push(await claimNextJob(h.db, { queues: [JOB_KIND.reverify], now: h.clock.now() }));
    expect(
      running.map((job) => (job?.payload as { itemId?: string } | undefined)?.itemId).toSorted(),
    ).toEqual(ids);
  });

  test("a task blocked by the one behind it holds no place: the blocker merges first, then it", async () => {
    const h = await start({ settings: { order: "queue" } });
    const ids = ["ENG-131", "ENG-132"];
    for (const id of ids) await h.addItem(id);
    h.state.blockedBy.set("ENG-131", ["ENG-132"]);
    await joinMergeQueue(h.db, {
      itemId: "ENG-131",
      repository: "acme/app",
      now: h.clock.now(),
    });
    h.clock.advance(1_000);
    await h.db.transaction((q) =>
      recordWaitSteps(q, { itemId: "ENG-131", reason: "dependencies" }, h.clock.now()),
    );
    const waiting = await enqueueJob(h.db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "ENG-131" },
      runAt: h.clock.now() + 300_000,
      now: h.clock.now(),
    });

    expect(await h.pass("ENG-131")).toEqual({
      kind: "wait",
      reason: "dependencies",
      queued: true,
      message: "ENG-131: waiting for ENG-132",
    });
    expect(h.bodies("status")).toEqual(["ENG-131: waiting for ENG-132"]);
    expect(await h.pass("ENG-132")).toEqual({ kind: "merged" });
    expect(h.published).toEqual(["ENG-132"]);
    expect((await getJob(h.db, waiting))?.runAt).toBe(h.clock.now());

    expect(await queued(h)).toEqual(["ENG-131"]);
    expect(await h.pass("ENG-131")).toEqual({ kind: "merged" });
    expect(mergedOrder(h, ids)).toEqual(["ENG-132", "ENG-131"]);
  });

  test("project lanes move independently, and the second lane to merge rebases onto the first's main", async () => {
    const h = await start({ settings: { order: "queue", mainMoved: "ci" } });
    const ids = ["ENG-171", "ENG-172", "ENG-173"];
    for (const id of ids) await h.addItem(id);
    const lanes: Record<string, [string, string]> = {
      "ENG-171": ["project-a", "Billing"],
      "ENG-172": ["project-b", "Search"],
      "ENG-173": ["project-a", "Billing"],
    };
    for (const [id, [lane, name]] of Object.entries(lanes)) {
      h.state.lanes.set(id, lane);
      await saveWorkItemProject(h.db, id, { id: lane, name });
    }
    h.state.ci = pendingCi;
    for (const id of ids) {
      await h.pass(id);
      h.clock.advance(1_000);
    }
    expect(
      (await listMergeQueues(h.db)).map((entry) => [entry.itemId, entry.lane, entry.position]),
    ).toEqual([
      ["ENG-171", "project-a", 1],
      ["ENG-173", "project-a", 2],
      ["ENG-172", "project-b", 1],
    ]);
    expect(h.bodies("status")).toContain(
      "Second in the acme/app queue for Billing. ENG-171 merges first.",
    );

    h.state.ci = () => undefined;
    const accepted = await h.remoteHead("ENG-172");
    expect(await h.pass("ENG-171")).toEqual({ kind: "merged" });
    await h.moveMain("lane-a.txt", "lane a\n");
    /* Why: Lane B's head no longer contains main, so it is not mergeable: it goes through
     * `main_moved = "ci"` (rebase, wait for CI) instead of squashing.
     */
    expect(await h.pass("ENG-172")).toMatchObject({ kind: "wait", reason: "ci" });
    expect(mergedOrder(h, ids)).toEqual(["ENG-171"]);
    const rebased = await h.remoteHead("ENG-172");
    expect(rebased).not.toBe(accepted);
    expect(await h.pass("ENG-172")).toEqual({ kind: "merged" });
    expect(h.github.merged.at(-1)?.expectedHeadSha).toBe(rebased);
    expect(await passUntilMerged(h, "ENG-173")).toEqual({ kind: "merged" });
    expect(mergedOrder(h, ids)).toEqual(["ENG-171", "ENG-172", "ENG-173"]);
  });

  test("two owners' green pull requests in one project merge without waiting for each other", async () => {
    const h = await start({ settings: { order: "queue", mainMoved: "ci" } });
    const owners: Record<string, string> = { "ENG-181": "ann", "ENG-182": "bob" };
    for (const [id, owner] of Object.entries(owners)) {
      await h.addItem(id);
      await saveWorkItemProject(h.db, id, { id: "project-a", name: "Billing" });
      h.state.lanes.set(id, `project-a:${owner}`);
    }
    h.state.ci = pendingCi;
    for (const id of Object.keys(owners)) {
      await h.pass(id);
      h.clock.advance(1_000);
    }
    expect(
      (await listMergeQueues(h.db)).map((entry) => [entry.itemId, entry.lane, entry.position]),
    ).toEqual([
      ["ENG-181", "project-a:ann", 1],
      ["ENG-182", "project-a:bob", 1],
    ]);
    expect((await listMergeQueues(h.db)).map((entry) => entry.laneName)).toEqual([
      "Billing",
      "Billing",
    ]);

    h.state.ci = () => undefined;
    expect(await h.pass("ENG-182")).toEqual({ kind: "merged" });
    expect(mergedOrder(h, ["ENG-181", "ENG-182"])).toEqual(["ENG-182"]);
  });

  test("a task with no dependencies behind a blocked one merges without waiting", async () => {
    const h = await start({ settings: { order: "queue" } });
    const ids = ["ENG-141", "ENG-142"];
    for (const id of ids) await h.addItem(id);
    h.state.blockedBy.set("ENG-141", ["ENG-140"]);
    await joinMergeQueue(h.db, {
      itemId: "ENG-141",
      repository: "acme/app",
      now: h.clock.now(),
    });
    h.clock.advance(1_000);

    expect(await h.pass("ENG-141")).toMatchObject({ kind: "wait", reason: "dependencies" });
    expect(await h.pass("ENG-142")).toEqual({ kind: "merged" });
    expect(await h.pass("ENG-141")).toMatchObject({ kind: "wait", reason: "dependencies" });
    expect(h.published).toEqual(["ENG-142"]);
    expect(mergedOrder(h, ids)).toEqual(["ENG-142"]);
    expect(await queued(h)).toEqual(["ENG-141"]);
  });

  test("work with no issue waits for its dependencies under its Paws key", async () => {
    const h = await start({ settings: { order: "queue" } });
    await h.addItem("native-1");
    await h.db.transaction(function* (q) {
      const pawsKey = yield* mintPawsKeySteps(q);
      yield* q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ linearIssueId: null, linearIdentifier: null, pawsKey })
          .where(eq(q.t.workItem.id, "native-1")),
      );
    });
    const item = await getWorkItem(h.db, "native-1");
    expect([item?.key, item?.linearIdentifier, item?.issue]).toEqual(["PAWS-1", null, null]);
    h.state.blockedBy.set("native-1", ["ENG-150"]);

    expect(await h.pass("native-1")).toEqual({
      kind: "wait",
      reason: "dependencies",
      queued: true,
      message: "PAWS-1: waiting for ENG-150",
    });
    expect(h.bodies("status")).toEqual(["PAWS-1: waiting for ENG-150"]);
    expect(h.bodies().filter((body) => body.includes("null"))).toEqual([]);
  });
});

describe("advanceMerge on failed CI while a task ahead merges first", () => {
  const feedbackJobs = async (h: MergeHarnessPg) =>
    (await listJobs(h.db)).filter((job) => job.queue === JOB_KIND.pullComments);

  async function behind(h: MergeHarnessPg, id: string) {
    await h.addItem("ENG-150");
    const item = await h.addItem(id);
    h.state.ci = pendingCi;
    await h.pass("ENG-150");
    h.clock.advance(1_000);
    return item;
  }

  test("a red check on the current head goes to the agent through the CI feedback batch", async () => {
    const h = await start({ settings: { order: "queue" } });
    const item = await behind(h, "ENG-151");
    h.state.ci = (head) => (head === item.accepted ? failingTest() : pendingCi());
    const observed = h.clock.now();
    expect(await h.pass("ENG-151")).toMatchObject({ kind: "wait", reason: "ahead" });
    const [failure] = await pendingPullCiFailures(h.db, "ENG-151");
    expect(failure).toMatchObject({ head: item.accepted, pullNumber: item.pull });
    expect(failure?.failedChecks).toEqual([
      { name: "test", url: "https://ci.example/1", failsOnBase: false, logTail: LOG_TAIL },
    ]);
    expect((await feedbackJobs(h)).map((job) => job.runAt)).toEqual([observed + 60_000]);
    expect(await h.pass("ENG-151")).toMatchObject({ kind: "wait", reason: "review" });
    expect(h.github.merged).toEqual([]);
  });

  test("a pending check, or a red one on an older head, keeps the item waiting", async () => {
    const h = await start({ settings: { order: "queue" } });
    await behind(h, "ENG-152");
    expect(await h.pass("ENG-152")).toMatchObject({ kind: "wait", reason: "ahead" });
    h.state.ci = failingTest;
    h.state.pullHead = () => "0".repeat(40);
    expect(await h.pass("ENG-152")).toMatchObject({ kind: "wait", reason: "ahead" });
    expect(await pendingPullCiFailures(h.db, "ENG-152")).toEqual([]);
    expect(await feedbackJobs(h)).toEqual([]);
    expect(await resumes(h)).toEqual([]);
  });
});

describe("advanceMerge on failed CI while a review is required", () => {
  const feedbackJobs = async (h: MergeHarnessPg) =>
    (await listJobs(h.db)).filter((job) => job.queue === JOB_KIND.pullComments);

  test("the review gate records the failure once and sends nothing back before the batch", async () => {
    const h = await start({ settings: { order: "queue" } });
    const item = await h.addItem("ENG-131");
    h.state.reviews.set(item.pull, "REVIEW_REQUIRED");
    h.state.ci = failingTest;
    const observed = h.clock.now();
    expect(await h.pass("ENG-131")).toMatchObject({ kind: "wait", reason: "review" });
    expect(h.state.ciReads).toEqual([item.accepted]);
    const [failure] = await pendingPullCiFailures(h.db, "ENG-131");
    expect(failure).toMatchObject({
      head: item.accepted,
      pullNumber: item.pull,
      observedAt: observed,
    });
    expect(failure?.failedChecks).toEqual([
      { name: "test", url: "https://ci.example/1", failsOnBase: false, logTail: LOG_TAIL },
    ]);
    expect((await feedbackJobs(h)).map((job) => job.runAt)).toEqual([observed + 60_000]);

    h.clock.advance(20_000);
    expect(await h.pass("ENG-131")).toMatchObject({ kind: "wait", reason: "review" });
    expect((await pendingPullCiFailures(h.db, "ENG-131"))[0]?.observedAt).toBe(observed);
    expect((await feedbackJobs(h)).map((job) => job.runAt)).toEqual([observed + 60_000]);
    expect(await resumes(h)).toEqual([]);
    expect(await listCiRounds(h.db, "ENG-131")).toEqual([]);
    expect((await getWorkItem(h.db, "ENG-131"))?.state).toBe("merge_queue");
    expect(h.github.merged).toEqual([]);
  });

  test("approval during the batch does not merge; green CI on the same head then merges it", async () => {
    const h = await start({ settings: { order: "queue" } });
    const item = await h.addItem("ENG-132");
    h.state.reviews.set(item.pull, "REVIEW_REQUIRED");
    h.state.ci = failingTest;
    await h.pass("ENG-132");
    h.state.reviews.set(item.pull, "APPROVED");
    expect(await h.pass("ENG-132")).toMatchObject({ kind: "wait", reason: "review" });
    expect(h.github.merged).toEqual([]);
    expect(await resumes(h)).toEqual([]);

    h.state.ci = () => undefined;
    expect(await h.pass("ENG-132")).toEqual({ kind: "merged" });
    expect(await pendingPullCiFailures(h.db, "ENG-132")).toEqual([]);
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([item.accepted]);
    expect(await listCiRounds(h.db, "ENG-132")).toEqual([]);
  });

  test("pending or green CI waits for the review and records nothing; a moved head drops the failure", async () => {
    const h = await start({ settings: { order: "queue" } });
    const item = await h.addItem("ENG-133");
    h.state.reviews.set(item.pull, "CHANGES_REQUESTED");
    h.state.ci = pendingCi;
    expect(await h.pass("ENG-133")).toMatchObject({ kind: "wait", reason: "review" });
    h.state.ci = () => undefined;
    expect(await h.pass("ENG-133")).toMatchObject({ kind: "wait", reason: "review" });
    expect(await pendingPullCiFailures(h.db, "ENG-133")).toEqual([]);
    expect(await feedbackJobs(h)).toEqual([]);

    h.state.ci = failingTest;
    await h.pass("ENG-133");
    expect((await pendingPullCiFailures(h.db, "ENG-133")).map((failure) => failure.head)).toEqual([
      item.accepted,
    ]);
    h.state.pullHead = () => "0".repeat(40);
    expect(await h.pass("ENG-133")).toMatchObject({ kind: "wait", reason: "review" });
    expect(await pendingPullCiFailures(h.db, "ENG-133")).toEqual([]);
    expect(await resumes(h)).toEqual([]);
    expect(await listCiRounds(h.db, "ENG-133")).toEqual([]);
  });
});

describe("advanceMerge on a CI failure", () => {
  test("a failing check goes back to the agent with the end of its log, and the round is recorded", async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    h.state.ci = failingTest;
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("queued");
    const [resume] = await resumes(h);
    expect(resume?.reason).toBe("ci");
    expect(resume?.handoff).toContain(`End of the \`test\` log:\n\`\`\`\n${LOG_TAIL}\n\`\`\``);
    expect(h.bodies("status")).toContain("CI: `test` failed. Sent back to the agent, fix 1 of 3.");
    const rounds = await listCiRounds(h.db, "ENG-1");
    expect(rounds).toHaveLength(1);
    expect(rounds[0]).toMatchObject({ head: item.accepted, next: "agent", fix: 1, fixLimit: 3 });
    expect(rounds[0]?.runId).not.toBeNull();
    expect(rounds[0]?.checks.map((check) => [check.name, check.state])).toEqual([
      ["lint", "passed"],
      ["test", "failed"],
      ["e2e", "passed"],
    ]);
    expect(rounds[0]?.checks[1]).toMatchObject({
      url: "https://ci.example/1",
      logSource: "actions",
      logTail: LOG_TAIL,
    });
  });

  test("CI failing on the accepted head is one candidate review escape per fix round", async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    h.state.ci = failingTest;
    h.state.baseCi = () => [{ name: "e2e", conclusion: "FAILURE", detailsUrl: null }];
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect(await listReviewEscapes(h.db)).toEqual([
      expect.objectContaining({
        itemId: "ENG-1",
        trigger: "ci",
        acceptedHead: item.accepted,
        pullNumber: item.pull,
        detail: { checks: [{ name: "test", failsOnBase: false }] },
      }),
    ]);

    const fix = await h.requeue("ENG-1", "fix 1\n");
    h.state.ci = () => [{ name: "e2e", conclusion: "FAILURE", detailsUrl: null }];
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect(
      (await listReviewEscapes(h.db)).map((row) => [row.acceptedHead, row.detail.checks]),
    ).toEqual([
      [item.accepted, [{ name: "test", failsOnBase: false }]],
      [fix, [{ name: "e2e", failsOnBase: true }]],
    ]);
  });

  test("when the CI fix attempts run out, Paws asks in Linear instead of failing", async () => {
    const h = await start();
    await h.addItem("ENG-1");
    h.state.ciFixAttempts = 1;
    h.state.ci = failingTest;
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    h.clock.advance(1_000);
    await h.requeue("ENG-1", "fix 1\n");
    expect(await h.pass("ENG-1")).toEqual({ kind: "asked" });
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("awaiting_input");
    const question = (await findOpenQuestion(h.db, "ses-ENG-1"))!;
    expect(question.body).toContain(
      "The agent used all 1 fix round across Closeout, CI and review.",
    );
    expect(question.body).toContain("- test (https://ci.example/1)");
    const rounds = await listCiRounds(h.db, "ENG-1");
    expect(rounds.map((round) => [round.next, round.fix, round.fixLimit])).toEqual([
      ["agent", 1, 1],
      ["asked", null, 1],
    ]);
    expect(new Set(rounds.map((round) => round.head)).size).toBe(2);
    expect(await resumes(h)).toHaveLength(1);
  });

  test("with CI fix attempts set to 0, Paws asks on the first failure", async () => {
    const h = await start();
    await h.addItem("ENG-1");
    h.state.ciFixAttempts = 0;
    h.state.ci = failingTest;
    expect(await h.pass("ENG-1")).toEqual({ kind: "asked" });
    expect((await findOpenQuestion(h.db, "ses-ENG-1"))?.body).toContain("Fix rounds are set to 0");
    expect(await resumes(h)).toEqual([]);
  });

  test("a changed CI fix setting applies to the next CI round of a running task", async () => {
    const h = await start();
    await h.addItem("ENG-1");
    h.state.ci = failingTest;
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect(h.bodies("status")).toContain("CI: `test` failed. Sent back to the agent, fix 1 of 3.");
    h.state.ciFixAttempts = 1;
    await h.requeue("ENG-1", "fix 1\n");
    expect(await h.pass("ENG-1")).toEqual({ kind: "asked" });
    expect((await findOpenQuestion(h.db, "ses-ENG-1"))?.body).toContain(
      "The agent used all 1 fix round across Closeout, CI and review.",
    );
  });
});

function cancelledShard(
  conclusion = "CANCELLED",
  shard2 = "SUCCESS",
): ReturnType<typeof failingTest> {
  const job = (
    name: string,
    result: string,
    id: number,
    startedAt: string,
    completedAt: string,
  ) => ({
    name,
    conclusion: result,
    detailsUrl: `https://github.com/acme/app/actions/runs/900/job/${id}`,
    startedAt,
    completedAt,
    checkSuite: { app: { slug: "github-actions" } },
  });
  return [
    job("test (1/4)", conclusion, 1, "2026-11-04T22:21:00Z", "2026-11-04T22:33:00Z"),
    job("test (2/4)", shard2, 2, "2026-11-04T22:21:00Z", "2026-11-04T22:27:00Z"),
    job(
      "lint, format, types, test, dashboard build",
      "FAILURE",
      5,
      "2026-11-04T22:33:10Z",
      "2026-11-04T22:33:20Z",
    ),
  ];
}

describe("advanceMerge on cancelled CI jobs", () => {
  test("a cancelled shard and the aggregate job it fails are re-run once, then the head merges with no agent turn", async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    h.state.ci = () => cancelledShard("CANCELLED");
    expect(await h.pass("ENG-1")).toMatchObject({
      kind: "wait",
      reason: "ci",
      head: item.accepted,
    });
    expect(h.state.ciReruns).toEqual(["/repos/acme/app/actions/runs/900/rerun-failed-jobs"]);
    expect(await listCiReruns(h.db, "ENG-1")).toMatchObject([
      { head: item.accepted, runIds: [900], reason: "cancelled or timed-out CI job" },
    ]);
    expect(h.bodies("status")).toContain(
      `Re-ran cancelled CI jobs on ${item.accepted.slice(0, 7)}.`,
    );
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merge_queue");
    expect(await resumes(h)).toEqual([]);
    expect(await listCiRounds(h.db, "ENG-1")).toEqual([]);

    h.state.ci = () => undefined;
    expect(await passUntilMerged(h, "ENG-1")).toEqual({ kind: "merged" });
    expect(await resumes(h)).toEqual([]);
  });

  test("a re-run cancelled again goes back to the agent as today", async () => {
    const h = await start();
    await h.addItem("ENG-1");
    h.state.ci = () => cancelledShard();
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect(h.state.ciReruns).toHaveLength(1);
    expect((await resumes(h)).map((resume) => resume.reason)).toEqual(["ci"]);
    expect(h.bodies("status")).toContain(
      "CI: `test (1/4)`, `lint, format, types, test, dashboard build` failed. Sent back to the agent, fix 1 of 3.",
    );
  });

  test("a head already re-run is not re-run again", async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    await recordCiRerun(h.db, {
      itemId: "ENG-1",
      head: item.accepted,
      runIds: [899],
      reason: "flaky",
      at: 1,
    });
    h.state.ci = () => cancelledShard();
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect(h.state.ciReruns).toEqual([]);
  });
});

const testJob = "test (3/6)";
const failedJob = (name: string, id = 1) => ({
  name,
  conclusion: "FAILURE",
  detailsUrl: `https://github.com/acme/app/actions/runs/900/job/${id}`,
  databaseId: id,
  checkSuite: { app: { slug: "github-actions" } },
});

async function localPass(
  h: MergeHarnessPg,
  item: HarnessItem,
  id: string,
  step: Partial<CloseoutStepWrite> = {},
) {
  await h.db.run((q) =>
    upsertCloseoutStepSteps(
      q,
      item.id,
      {
        taskId: item.id,
        head: item.accepted,
        base: item.base,
        policyDigest: CLOSEOUT_DIGEST,
        policyPath: null,
        recheckDigest: CLOSEOUT_RECHECK_DIGEST,
      },
      {
        id,
        cause: "result",
        kind: "command",
        state: "passed",
        command: "true",
        detail: "exited 0",
        attempt: 1,
        timeoutSeconds: 10,
        startedAt: 1,
        finishedAt: 2,
        exitCode: 0,
        timedOut: false,
        timeoutReason: null,
        truncated: false,
        logPath: null,
        evidencePath: null,
        findings: null,
        ordinal: 1,
        ...step,
      },
      h.clock.now(),
    ),
  );
}

async function failTestJob(
  h: MergeHarnessPg,
  item: HarnessItem,
  locations: readonly (string | null)[],
  head = item.accepted,
) {
  h.state.ci = () => [failedJob(testJob)];
  await h.db.run((q) =>
    recordCiRunSteps(
      q,
      {
        head,
        kind: "pull_request",
        runId: 900,
        attempt: 1,
        status: "completed",
        conclusion: "failure",
        updatedAt: "2026-11-04T22:33:20Z",
        completedAt: "2026-11-04T22:33:20Z",
        url: "https://github.com/acme/app/actions/runs/900/attempts/1",
        failedJobs: [
          {
            id: 1,
            name: testJob,
            tests: locations.map((location) => ({ name: "test", location })),
          },
        ],
      },
      [item.id],
    ),
  );
}

const selection = (item: HarnessItem, selectedBy: "graph" | "direct" = "graph") => ({
  testSelection: {
    mode: "selected" as const,
    reasons: [],
    selected: 1,
    base: item.base,
    head: item.accepted,
    selectedBy,
    ...(selectedBy === "graph" ? { exact: true as const } : {}),
    targets: ["test/a.test.ts"],
  },
});

describe("advanceMerge with local proof of failed CI", () => {
  test.each([
    ["no mapping", "passed", "exited 0"],
    ["skipped", "skipped", "not selected"],
    ["from CI", "passed", "from CI run https://github.com/acme/app/actions/runs/899"],
    ["carried", "passed", "carried from abc1234"],
    ["bypassed", "failed", "command exited 1"],
  ] as const)("sends %s to the fix round", async (name, state, detail) => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    h.state.ciMappings = [
      { id: "lint", ci: "lint" },
      { id: "other", ci: "lint" },
    ];
    await localPass(h, item, "lint");
    await localPass(h, item, "other", { state, detail });
    h.state.ci = () => [
      failedJob("lint"),
      ...(name === "no mapping" ? [failedJob("build", 2)] : []),
    ];
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect(h.state.ciReruns).toEqual([]);
  });

  test.each([
    { mode: "selected", locations: ["./test/a.test.ts:12", "test/b.test.ts"], proven: true },
    { mode: "selected", locations: ["test/a.test.ts", "test/other.test.ts"], proven: false },
    { mode: "selected", locations: [], proven: false },
    { mode: "selected", locations: [null], proven: false },
    { mode: "selected", locations: Array<string>(5).fill("test/a.test.ts"), proven: false },
    { mode: "full", locations: ["test/other.test.ts"], proven: true },
  ] as const)(
    "checks failing files against the $mode test run ($locations)",
    async ({ mode, locations, proven }) => {
      const h = await start();
      const item = await h.addItem("ENG-1");
      const id = mode === "selected" ? "unit-tests" : "test";
      h.state.ciMappings = [{ id, ci: "test (*)", selectsTests: mode === "selected" }];
      await localPass(h, item, id, {
        testSelection: {
          mode,
          reasons: [],
          selected: mode === "selected" ? 2 : 0,
          base: item.base,
          head: item.accepted,
          ...(mode === "selected" ? { targets: ["test/a.test.ts", "test/b.test.ts"] } : {}),
        },
      });
      await failTestJob(h, item, locations);
      expect(await h.pass(item.id)).toMatchObject(
        proven ? { kind: "wait", reason: "ci" } : { kind: "returned" },
      );
      expect(h.state.ciReruns).toHaveLength(proven ? 1 : 0);
    },
  );

  test.each([
    { name: "outside an exact selection", selectedBy: "graph", file: "z", rerun: true },
    { name: "outside a direct fallback", selectedBy: "direct", file: "z" },
    { name: "in a helper outside an exact selection", selectedBy: "graph", file: "helper" },
    { name: "selected and passed", selectedBy: "graph", file: "a", rerun: true },
    { name: "selected and failed", selectedBy: "graph", file: "a" },
  ] as const)("a failed test $name", async ({ name, selectedBy, file, ...expected }) => {
    const rerun = "rerun" in expected;
    const h = await start();
    const item = await h.addItem("ENG-1");
    h.state.ciMappings = [{ id: "test", ci: "test (*)" }];
    await localPass(h, item, "test", {
      ...(name === "selected and failed"
        ? { state: "failed", detail: "exited 1", exitCode: 1 }
        : {}),
      ...selection(item, selectedBy),
    });
    await failTestJob(h, item, [file === "helper" ? "test/helper.ts:3" : `test/${file}.test.ts:3`]);
    const reason =
      file === "z" ? "the failed tests aren't reached by this change" : "test passed locally";
    expect(await h.pass(item.id)).toMatchObject(
      rerun
        ? {
            kind: "wait",
            reason: "ci",
            message: `Re-ran failed CI jobs on ${item.accepted.slice(0, 7)} once: ${reason}.`,
          }
        : { kind: "returned" },
    );
    expect(h.state.ciReruns).toHaveLength(rerun ? 1 : 0);
    expect(await resumes(h)).toHaveLength(rerun ? 0 : 1);
    if (!rerun) return;
    expect(await listCiReruns(h.db, item.id)).toMatchObject([{ head: item.accepted, reason }]);
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect(h.state.ciReruns).toHaveLength(1);
    expect((await resumes(h)).map((resume) => resume.reason)).toEqual(["ci"]);
  });

  test("a rebased head uses the Closeout run for the accepted head", async () => {
    const h = await start({ settings: { mainMoved: "ci" } });
    const item = await h.addItem("ENG-1");
    h.state.ciMappings = [{ id: "lint", ci: "lint" }];
    await localPass(h, item, "lint");
    await h.moveMain("side.txt", "side\n");
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "ci" });
    const head = await h.remoteHead(item.id);
    expect(head).not.toBe(item.accepted);
    h.state.ci = () => [failedJob("lint")];
    expect(await h.pass(item.id)).toMatchObject({
      kind: "wait",
      reason: "ci",
      head,
      message: `Re-ran failed CI jobs on ${head.slice(0, 7)} once: lint passed locally.`,
    });
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect(await listCiReruns(h.db, item.id)).toMatchObject([{ head, runIds: [900] }]);
  });

  test("a failed shard outside an exact selection re-runs with the summary jobs it fails", async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    const summary = "lint, format, types, test, dashboard build";
    h.state.ciMappings = [
      { id: "test", ci: "test (*)" },
      { id: "lint", ci: summary },
    ];
    await localPass(h, item, "test", selection(item));
    await localPass(h, item, "lint");
    await failTestJob(h, item, ["test/z.test.ts:3"]);
    const at = (minute: number) => `2026-11-04T22:${minute}:00Z`;
    h.state.ci = () => [
      { ...failedJob(testJob), startedAt: at(20), completedAt: at(30) },
      { ...failedJob(summary, 5), startedAt: at(31), completedAt: at(32) },
      { ...failedJob("ci-result", 6), startedAt: at(33), completedAt: at(34) },
    ];
    expect(await h.pass(item.id)).toMatchObject({
      kind: "wait",
      message: `Re-ran failed CI jobs on ${item.accepted.slice(0, 7)} once: the failed tests aren't reached by this change.`,
    });
    expect(h.state.ciReruns).toHaveLength(1);
  });

  test("a failed test outside the selection on a head behind main goes back to the agent", async () => {
    const h = await start({ settings: { mainMoved: "overlap" } });
    const item = await h.addItem("ENG-1");
    h.state.ciMappings = [{ id: "test", ci: "test (*)" }];
    await localPass(h, item, "test", selection(item));
    await h.moveMain("side.txt", "side\n");
    await failTestJob(h, item, ["test/z.test.ts:3"]);
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect(h.state.ciReruns).toEqual([]);
    expect(await h.remoteHead(item.id)).toBe(item.accepted);
  });

  test("a failed test outside the selection on a rebased head goes back to the agent", async () => {
    const h = await start({ settings: { mainMoved: "ci" } });
    const item = await h.addItem("ENG-1");
    h.state.ciMappings = [{ id: "test", ci: "test (*)" }];
    await localPass(h, item, "test", selection(item));
    await h.moveMain("side.txt", "side\n");
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "ci" });
    const head = await h.remoteHead(item.id);
    expect(head).not.toBe(item.accepted);
    await failTestJob(h, item, ["test/z.test.ts:3"], head);
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect(h.state.ciReruns).toEqual([]);
  });
});

describe("advanceMerge when main has a GitHub merge queue", () => {
  const minute = 60_000;
  async function githubQueue(storedCandidates = false) {
    let head = async (): Promise<string> => "";
    const queue = createFakeMergeQueue({
      ahead: 1,
      headOf: () => head(),
    });
    const h = await start({ settings: { order: "queue" }, queue, storedCandidates });
    await h.addItem("ENG-1");
    head = () => h.remoteHead("ENG-1");
    return { h, queue };
  }

  test.each([
    ["required check missing", "ci"],
    ["no check reported", "any CI check"],
    ["running check", null],
  ] as const)(
    "before queue entry, send one reminder only for absent CI (%s)",
    async (_case, missing) => {
      const { h, queue } = await githubQueue(true);
      if (missing !== "any CI check") h.state.required = ["ci"];
      h.state.ci = () => (missing === null ? pendingCi() : []);
      h.state.baseCi = pendingCi;
      const itemId = "ENG-1";
      const loop = new JobLoop(h.db, h.clock);
      await enqueueJob(h.db, { queue: JOB_KIND.merge, payload: { itemId }, now: h.clock.now() });
      const parked: string[] = [];
      loop.register(JOB_KIND.merge, async (job) => {
        const step = await h.pass(itemId);
        if (step.kind !== "wait") throw new Error(step.kind);
        parked.push(await parkMerge(h.db, job, h.clock.now(), step));
      });
      const notes = async () =>
        (await h.db.run((q) => sessionActivitySteps(q, { itemId, sessionIds: [] }))).filter(
          (note) => note.body.includes("workflow or app"),
        );
      await loop.tick();
      h.clock.advance(30 * minute - 1);
      await loop.tick();
      expect(await notes()).toHaveLength(0);
      h.clock.advance(1);
      await loop.tick();
      const messages = missing ? [expect.stringContaining(`result for ${missing}.`)] : [];
      expect((await notes()).map((note) => note.body)).toEqual(messages);
      h.clock.advance(15 * minute);
      await loop.tick();
      expect(parked).toEqual(Array(missing ? 4 : 3).fill("parked"));
      expect((await notes()).map((note) => note.body)).toEqual(messages);
      expect(queue.enqueued).toEqual([]);
    },
  );

  test.each(["missing", "running"] as const)(
    "before queue entry a pull request run is %s ten minutes after a new head",
    async (state) => {
      const { h, queue } = await githubQueue(true);
      const path = ".github/workflows/ci.yml";
      const name = "lint, format, types, test, dashboard build";
      h.state.required = [name];
      h.state.workflows = { files: { [path]: "on:\n  push:\n  pull_request:\n" }, runs: [] };
      h.state.ci = () => [fakeWorkflowCheck(name, "push", "SUCCESS")];
      const due = h.clock.now() + 10 * minute;
      h.clock.advance(10 * minute - 1);
      expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci", recheckAt: due });
      if (state === "running")
        h.state.workflows.runs = [{ path, status: "in_progress", conclusion: null }];
      h.clock.advance(1);
      const step = await h.pass("ENG-1");
      expect(step).toMatchObject({ kind: "wait", reason: "ci" });
      if (state === "running") expect(step).not.toHaveProperty("ask");
      else expect(step).toHaveProperty("ask", true);
      expect(queue.enqueued).toEqual([]);
    },
  );

  test("a repository without CI enters the host queue at five minutes", async () => {
    const { h, queue } = await githubQueue(true);
    h.state.ci = () => [];
    h.state.baseCi = () => [];
    const due = h.clock.now() + 5 * minute;
    h.clock.advance(5 * minute - 1);
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci", recheckAt: due });
    expect(queue.enqueued).toEqual([]);
    h.clock.advance(1);
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", githubQueue: { queued: true } });
    expect(queue.enqueued).toHaveLength(1);
  });

  test("Review-only work is never handed to GitHub's merge queue", async () => {
    const { h, queue } = await githubQueue();
    const issue = (await getWorkItem(h.db, "ENG-1"))!.linearIssueId!;
    await h.db.transaction((q) => markPersonMergeSteps(q, issue, "example", h.clock.now()));
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "review" });
    expect(queue.enqueued).toEqual([]);
    expect(h.github.merged).toEqual([]);
  });

  test("Paws queues the accepted pull request, follows its place, and GitHub merges it", async () => {
    const { h, queue } = await githubQueue();
    const queuedLine = "Second in the acme/app GitHub merge queue.";
    const movedLine = "First in the acme/app GitHub merge queue.";
    expect(await h.pass("ENG-1")).toMatchObject({
      kind: "wait",
      reason: "ahead",
      // Why: The dashboard shows the queue only with all four.
      githubQueue: { queued: true, position: 2, state: "queued", line: queuedLine },
    });
    queue.move(1, 1, "AWAITING_CHECKS");
    expect(await h.pass("ENG-1")).toMatchObject({
      kind: "wait",
      reason: "ci",
      githubQueue: { queued: true, line: movedLine },
    });
    queue.merge(1, "queue-merge-sha");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(queue.enqueued).toHaveLength(1);
    expect(h.github.merged).toEqual([]);
    expect((await getConfirmedRemoteMerge(h.db, "ENG-1"))?.mergeSha).toBe("queue-merge-sha");
    expect(h.bodies("status")).toEqual([
      `Added https://github.com/acme/app/pull/1 to the GitHub merge queue. ${queuedLine}`,
      movedLine,
    ]);
  });

  test("a queued pull request isn't rebased or merged while Paws can't read the rest of it", async () => {
    const { h, queue } = await githubQueue();
    await h.pass("ENG-1");
    const head = await h.remoteHead("ENG-1");
    await h.moveMain("side.txt", "side\n");
    h.state.ci = () => [null];
    h.clock.advance(11 * 60_000);
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", githubQueue: { queued: true } });
    expect(await h.remoteHead("ENG-1")).toBe(head);
    expect(h.github.merged).toEqual([]);
    queue.merge(1);
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  });

  test("a removal for a failing check goes back to the agent, and the fix is queued again", async () => {
    const { h, queue } = await githubQueue();
    await h.pass("ENG-1");
    queue.remove(1, "FAILED_CHECKS");
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    const [resume] = await resumes(h);
    expect(resume?.reason).toBe("ci");
    expect(resume?.handoff).toContain("GitHub's merge queue removed the pull request");
    expect(h.bodies("status")).toContain(
      "CI: `FAILED_CHECKS` failed. Sent back to the agent, fix 1 of 3.",
    );
    await h.requeue("ENG-1", "fix 1\n");
    await h.pass("ENG-1");
    expect(queue.enqueued).toHaveLength(2);
    queue.merge(1);
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.github.merged).toEqual([]);
  });

  test("a GitHub queue conflict asks once the rebase budget is spent", async () => {
    const { h, queue } = await githubQueue();
    for (let round = 0; round < 3; round++) {
      await h.pass("ENG-1");
      queue.remove(1, "MERGE_CONFLICT");
      expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
      await h.requeue("ENG-1", `resolve ${round}\n`);
    }
    await h.pass("ENG-1");
    queue.remove(1, "MERGE_CONFLICT");
    expect(await h.pass("ENG-1")).toEqual({ kind: "asked" });
    expect(await findOpenQuestion(h.db, "ses-ENG-1")).toMatchObject({
      reason: "rebase_budget_spent",
    });
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("awaiting_input");
  });

  test("a person removing the pull request from the queue makes Paws ask in Linear", async () => {
    const { h, queue } = await githubQueue();
    await h.pass("ENG-1");
    queue.remove(1, "MANUAL", "octocat");
    expect(await h.pass("ENG-1")).toEqual({ kind: "asked" });
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("awaiting_input");
    const body = (await findOpenQuestion(h.db, "ses-ENG-1"))?.body ?? "";
    expect(body).toContain("Someone removed");
    expect(body).toContain("from the acme/app GitHub merge queue (MANUAL).");
    expect(body).toContain("What should Paws do?");
  });
});

describe("advanceMerge when main has a GitHub merge queue under another order", () => {
  async function defaultOrder(branches?: string[], baseBranch?: string) {
    let head = async (): Promise<string> => "";
    const queue = createFakeMergeQueue({
      ...(branches ? { branches } : {}),
      ...(baseBranch ? { baseBranch } : {}),
      headOf: () => head(),
    });
    const h = await start({ settings: { order: "queue" }, queue });
    await h.addItem("ENG-1");
    head = () => h.remoteHead("ENG-1");
    if (baseBranch) {
      await h.git(h.bare, "branch", baseBranch, "main");
      h.state.baseBranch = baseBranch;
    }
    return { h, queue };
  }

  test("the accepted pull request is queued on GitHub, never squashed, and merges with the queue", async () => {
    const { h, queue } = await defaultOrder();
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", githubQueue: { queued: true } });
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", githubQueue: { queued: true } });
    queue.merge(1, "queue-merge-sha");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(queue.enqueued).toHaveLength(1);
    expect(h.github.merged).toEqual([]);
    expect((await getConfirmedRemoteMerge(h.db, "ENG-1"))?.mergeSha).toBe("queue-merge-sha");
  });

  test("without a merge queue on main, Paws squashes as before", async () => {
    const { h, queue } = await defaultOrder([]);
    expect(await passUntilMerged(h, "ENG-1")).toEqual({ kind: "merged" });
    expect(queue.enqueued).toEqual([]);
    expect(new Set(queue.calls)).toEqual(new Set(["exists"]));
    expect(h.github.merged).toHaveLength(1);
  });

  test("a squash refused for the merge queue after a stale answer is queued next instead of asking", async () => {
    const { h, queue } = await defaultOrder([]);
    h.state.mergeDenial = async () => {
      queue.branches.add("main");
      return {
        status: 405,
        body: {
          message: "Repository rule violations found",
          errors: [{ message: "Changes must be made through the merge queue" }],
        },
      };
    };
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    h.state.mergeDenial = null;
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", githubQueue: { queued: true } });
    expect(await findOpenQuestion(h.db, "ses-ENG-1")).toBeNull();
    queue.merge(1);
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(queue.enqueued).toHaveLength(1);
    expect(h.github.merged).toEqual([]);
  });

  test("a pull request retargeted to a branch with a merge queue joins that branch's queue", async () => {
    const { h, queue } = await defaultOrder(["release"], "release");
    h.state.mergeDenial = async () => ({
      status: 405,
      body: { message: "Changes must be made through the merge queue" },
    });
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    h.state.mergeDenial = null;
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", githubQueue: { queued: true } });
    h.clock.advance(11 * 60_000);
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", githubQueue: { queued: true } });
    expect(queue.enqueued).toHaveLength(1);
    expect(h.github.merged).toEqual([]);
    expect(await findOpenQuestion(h.db, "ses-ENG-1")).toBeNull();
  });
});

describe("advanceMerge when GitHub's merge queue needs a review", () => {
  const owners =
    "Pull request Waiting on code owner review from acme/front-end and/or acme/platform.";
  const waiting = "Waiting for code owner review from acme/front-end and/or acme/platform.";

  async function refused(refusal: string) {
    let head = async (): Promise<string> => "";
    const queue = createFakeMergeQueue({ headOf: () => head() });
    queue.refusal = refusal;
    const h = await start({ settings: { order: "queue" }, queue });
    await h.addItem("ENG-1");
    head = () => h.remoteHead("ENG-1");
    return { h, queue };
  }

  test("a missing code owner review waits in the merge queue, then the approved head is queued and merges", async () => {
    const { h, queue } = await refused(owners);
    const step = await h.pass("ENG-1");
    expect(step).toMatchObject({
      kind: "wait",
      reason: "review",
      githubQueue: { queued: false },
    });
    expect(step.kind === "wait" && step.message).toStartWith(waiting);
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merge_queue");
    expect(h.bodies("status")).toEqual([
      `${waiting} Paws adds https://github.com/acme/app/pull/1 to the acme/app GitHub merge queue once it is approved.`,
    ]);
    const since = h.clock.now();
    h.clock.advance(30 * 60_000);
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "review" });
    h.clock.advance(30 * 60_000);
    queue.refusal = null;
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", githubQueue: { queued: true } });
    h.clock.advance(5 * 60_000);
    queue.merge(1, "queue-merge-sha");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(queue.enqueued).toHaveLength(3);
    expect(h.github.merged).toEqual([]);
    const marks = await h.db.run((q) =>
      q.all(
        q.orm
          .select({ kind: q.t.mergeWaitMark.kind, at: q.t.mergeWaitMark.at })
          .from(q.t.mergeWaitMark),
      ),
    );
    expect(marks.toSorted((a, b) => a.at - b.at || a.kind.localeCompare(b.kind))).toEqual([
      { kind: "review_started", at: since },
      { kind: "enqueued", at: since + 60 * 60_000 },
      { kind: "review_ended", at: since + 60 * 60_000 },
    ]);
  });

  test("after 24 hours without a review Paws asks once, and the item stays in the merge queue", async () => {
    const { h } = await refused(
      "Pull request At least 1 approving review is required by reviewers with write access.",
    );
    await h.pass("ENG-1");
    h.clock.advance(24 * 60 * 60_000);
    expect(await h.pass("ENG-1")).toMatchObject({
      kind: "wait",
      reason: "review",
      githubQueue: { queued: false },
    });
    h.clock.advance(24 * 60 * 60_000);
    await h.pass("ENG-1");
    const questions = await listOpenQuestions(h.db);
    expect(questions).toHaveLength(1);
    expect(questions[0]?.body).toContain("https://github.com/acme/app/pull/1 has waited 24 hours");
    expect(questions[0]?.body).toContain("approving review is required by reviewers");
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merge_queue");
  });

  test("any other refusal fails the merge as before", async () => {
    const { h } = await refused('Pull request Required status check "test" is failing.');
    const step = await h.pass("ENG-1");
    expect(step).toMatchObject({ kind: "failed", reason: "merge" });
    expect(step.kind === "failed" && step.message).toEndWith('check "test" is failing.');
  });
});

describe("advanceMerge while the pull request waits for a review", () => {
  const NOTICE =
    "Waiting for an approving review on [pull request #1](https://github.com/acme/app/pull/1). It joins the acme/app merge queue once approved.";

  async function waiting() {
    const h = await start({ settings: { order: "queue" } });
    await h.addItem("ENG-1", { file: "ok.txt", content: "agent\n" });
    h.state.reviews.set(1, "REVIEW_REQUIRED");
    return h;
  }

  test("a conflicting pull request goes back to rebase without waiting for the approval", async () => {
    const h = await waiting();
    const main = await h.moveMain("ok.txt", "from-main\n");
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect((await resumes(h)).map((payload) => [payload.reason, payload.handoff])).toEqual([
      ["conflict", REBASE_CONFLICT_INSTRUCTION],
    ]);
    expect(await listRebaseReturns(h.db, "ENG-1", 0)).toMatchObject([
      { base: main, reason: "merge" },
    ]);
    expect(await rebaseReturnedFor(h.db, "ENG-1", await h.remoteHead("ENG-1"))).toBe(true);
    expect(h.bodies("afterPullRequest")).toEqual([]);
  });

  test("a clean pull request keeps waiting for the review", async () => {
    const h = await waiting();
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "review" });
    expect(await resumes(h)).toEqual([]);
    expect(h.bodies("afterPullRequest")).toEqual([NOTICE]);
  });

  test("a mergeable GitHub never computes keeps waiting for the review", async () => {
    const h = await waiting();
    await h.moveMain("ok.txt", "from-main\n");
    h.state.lazyMergeable.set(1, 100);
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "review" });
    expect(h.state.pullReads.get(1)).toBe(4);
    expect(await resumes(h)).toEqual([]);
    expect(h.bodies("afterPullRequest")).toEqual([NOTICE]);
  });

  test("with the rebase budget spent Paws asks instead of sending it back", async () => {
    const h = await waiting();
    const main = await h.moveMain("ok.txt", "from-main\n");
    for (let spent = 0; spent < 3; spent++)
      await recordRebaseReturn(h.db, {
        itemId: "ENG-1",
        jobId: 900 + spent,
        candidate: `earlier-${spent}`,
        reason: "merge",
        base: main,
        files: null,
        recordedAt: h.clock.now(),
      });
    expect(await h.pass("ENG-1")).toEqual({ kind: "asked" });
    expect(await findOpenQuestion(h.db, "ses-ENG-1")).toMatchObject({
      reason: "rebase_budget_spent",
    });
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("awaiting_input");
    expect(await resumes(h)).toEqual([]);
    expect(h.bodies("afterPullRequest")).toEqual([]);
  });

  test("a missing review waits before any git work, even while fetch fails, and merges once approved", async () => {
    const h = await waiting();
    await joinMergeQueue(h.db, { itemId: "ENG-1", repository: "acme/app", now: h.clock.now() });
    const gitCalls: string[][] = [];
    h.state.beforeGit = (args) => {
      gitCalls.push(args);
      if (args.includes("fetch"))
        throw new Error("fetch failed: Git process cleanup could not be verified");
    };
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "review" });
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "review" });
    expect(h.bodies("afterPullRequest")).toEqual([NOTICE]);
    expect(await queued(h)).toEqual([]);
    expect(gitCalls).toEqual([]);
    expect(h.published).toEqual([]);
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merge_queue");

    h.state.beforeGit = () => {};
    h.state.reviews.set(1, "APPROVED");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([
      await h.remoteHead("ENG-1"),
    ]);
  });

  test("an unreadable review still waits without merging", async () => {
    const h = await waiting();
    h.state.reviews.set(1, "UNREADABLE");
    expect(await h.pass("ENG-1")).toMatchObject({
      kind: "wait",
      reason: "review",
      message: "Could not read the pull request's reviews.",
    });
    expect(h.github.merged).toEqual([]);
    expect(h.bodies("afterPullRequest")).toEqual([]);
  });

  test("an unreadable review stops an item that has a place, which it keeps until it merges", async () => {
    const h = await start({ settings: { order: "queue" } });
    await h.addItem("ENG-1");
    await joinMergeQueue(h.db, { itemId: "ENG-1", repository: "acme/app", now: h.clock.now() });
    h.state.reviews.set(1, "UNREADABLE");
    for (let pass = 0; pass < 2; pass++) {
      expect(await h.pass("ENG-1")).toMatchObject({
        kind: "wait",
        reason: "review",
        message: "Could not read the pull request's reviews.",
      });
      expect(h.github.merged).toEqual([]);
      expect(await queued(h)).toEqual(["ENG-1"]);
    }
    h.state.reviews.set(1, "APPROVED");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.github.merged).toHaveLength(1);
  });

  test("an unreadable review stops the merge when finished work merges without a queue", async () => {
    const h = await start({ settings: { order: "ci-green" } });
    await h.addItem("ENG-1");
    h.state.reviews.set(1, "UNREADABLE");
    expect(await h.pass("ENG-1")).toMatchObject({
      kind: "wait",
      reason: "review",
      message: "Could not read the pull request's reviews.",
    });
    expect(h.github.merged).toEqual([]);
    h.state.reviews.delete(1);
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  });

  test("an unreadable review keeps the pull request out of GitHub's merge queue", async () => {
    let head = async (): Promise<string> => "";
    const queue = createFakeMergeQueue({ headOf: () => head() });
    const h = await start({ settings: { order: "ci-green" }, queue });
    await h.addItem("ENG-1");
    head = () => h.remoteHead("ENG-1");
    h.state.reviews.set(1, "UNREADABLE");
    expect(await h.pass("ENG-1")).toMatchObject({
      kind: "wait",
      reason: "review",
      message: "Could not read the pull request's reviews.",
    });
    expect(queue.enqueued).toEqual([]);

    h.state.reviews.set(1, "APPROVED");
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", githubQueue: { queued: true } });
    expect(queue.enqueued).toHaveLength(1);

    h.state.reviews.set(1, "UNREADABLE");
    queue.merge(1);
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  });

  test("a check Paws can't read stops the merge, and the item keeps its place", async () => {
    const h = await start({ settings: { order: "queue" } });
    await h.addItem("ENG-1");
    const passed = { name: "test", conclusion: "SUCCESS", detailsUrl: null };
    h.state.ci = () => [passed, null];
    await expect(h.pass("ENG-1")).rejects.toThrow("could not read GitHub CI and review threads");
    expect(h.github.merged).toEqual([]);
    expect(await queued(h)).toEqual(["ENG-1"]);
    h.state.ci = () => [passed];
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  });

  test("the GitHub merge queue path waits for the review before any git work", async () => {
    const queue = createFakeMergeQueue();
    const h = await start({ settings: { order: "queue" }, queue });
    await h.addItem("ENG-1");
    h.state.reviews.set(1, "REVIEW_REQUIRED");
    h.state.beforeGit = () => {
      throw new Error("fetch failed");
    };
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "review" });
    expect(h.bodies("afterPullRequest")).toEqual([NOTICE]);
    expect(h.published).toEqual([]);
    expect(queue.enqueued).toEqual([]);
  });

  test("a pull request that starts conflicting while it waits goes back on the next turn", async () => {
    const h = await waiting();
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "review" });
    await h.moveMain("ok.txt", "from-main\n");
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect((await resumes(h)).map((payload) => payload.handoff)).toEqual([
      REBASE_CONFLICT_INSTRUCTION,
    ]);
    expect(h.bodies("afterPullRequest")).toEqual([NOTICE]);
  });
});

describe("CI failure collection window", () => {
  for (const finish of ["FAILURE", "SUCCESS", null]) {
    test(`acme waits for all checks: ${finish ?? "20 minute cap"}`, async () => {
      const h = await start();
      await h.addItem("ACME-1440");
      let conclusion: string | null = null;
      h.state.ci = () => [
        { name: "acme test", conclusion: "FAILURE", detailsUrl: "https://ci.example/test" },
        { name: "acme shard", conclusion, detailsUrl: "https://ci.example/shard" },
      ];
      expect(await h.pass("ACME-1440")).toMatchObject({
        kind: "wait",
        reason: "ci",
        message: "CI failed: acme test; waiting for acme shard to finish (up to 20 min)",
      });
      expect(await resumes(h)).toEqual([]);
      h.clock.advance(19 * 60_000);
      expect(await h.pass("ACME-1440")).toMatchObject({ kind: "wait", reason: "ci" });
      expect(await resumes(h)).toEqual([]);
      conclusion = finish;
      if (finish === null) h.clock.advance(60_000);
      expect(await h.pass("ACME-1440")).toEqual({ kind: "returned" });
      const turns = await resumes(h);
      expect(turns).toHaveLength(1);
      expect(turns[0]!.handoff).toContain("acme test");
      if (finish === "FAILURE") expect(turns[0]!.handoff).toContain("- acme shard");
      if (finish === "SUCCESS") expect(turns[0]!.handoff).not.toContain("acme shard");
      if (finish === null)
        expect(turns[0]!.handoff).toContain("acme shard (https://ci.example/shard): still running");
    });
  }
});

test("acme head movement starts a fresh CI collection window", async () => {
  const h = await start();
  const item = await h.addItem("ACME-1441");
  h.state.ci = () => [
    { name: "acme test", conclusion: "FAILURE", detailsUrl: null },
    { name: "acme shard", conclusion: null, detailsUrl: null },
  ];
  expect(await h.pass("ACME-1441")).toMatchObject({ kind: "wait", reason: "ci" });
  h.clock.advance(19 * 60_000);
  await h.db.run((q) => resetOtherLaneCiFailuresSteps(q, "ACME-1441", "another-head"));
  // Invariant: Returning to the original head must also start a new window.
  expect(await h.pass("ACME-1441")).toMatchObject({ kind: "wait", head: item.accepted });
  h.clock.advance(60_000);
  expect(await h.pass("ACME-1441")).toMatchObject({ kind: "wait", reason: "ci" });
  expect(await resumes(h)).toEqual([]);
});

describe("CI collection across merge paths", () => {
  const checks = (shard: string | null) => [
    { name: "acme test", conclusion: "FAILURE", detailsUrl: "https://ci.example/test" },
    { name: "acme shard", conclusion: shard, detailsUrl: "https://ci.example/shard" },
  ];

  test("acme GitHub queue waits then hands off both failures", async () => {
    let head = async (): Promise<string> => "";
    const queue = createFakeMergeQueue({ headOf: () => head() });
    const h = await start({ settings: { order: "queue" }, queue });
    await h.addItem("ACME-queue");
    head = () => h.remoteHead("ACME-queue");
    h.state.ci = () => checks(null);
    expect(await h.pass("ACME-queue")).toMatchObject({
      kind: "wait",
      reason: "ci",
      message: "CI failed: acme test; waiting for acme shard to finish (up to 20 min)",
    });
    expect(await resumes(h)).toEqual([]);
    expect(queue.enqueued).toEqual([]);
    h.state.ci = () => checks("FAILURE");
    expect(await h.pass("ACME-queue")).toEqual({ kind: "returned" });
    expect(await resumes(h)).toHaveLength(1);
    expect((await resumes(h))[0]!.handoff).toContain("acme shard");
  });

  test("acme final squash recheck starts the same collection window", async () => {
    const h = await start();
    await h.addItem("ACME-recheck");
    let reads = 0;
    h.state.ci = () =>
      ++reads === 1
        ? [{ name: "acme test", conclusion: "SUCCESS", detailsUrl: null }]
        : checks(null);
    expect(await h.pass("ACME-recheck")).toMatchObject({ kind: "wait", reason: "ci" });
    expect(await resumes(h)).toEqual([]);
    expect(h.github.merged).toEqual([]);
    h.clock.advance(20 * 60_000);
    expect(await h.pass("ACME-recheck")).toEqual({ kind: "returned" });
    expect(await resumes(h)).toHaveLength(1);
    expect((await resumes(h))[0]!.handoff).toContain(
      "acme shard (https://ci.example/shard): still running",
    );
  });

  test("acme review hold does not enqueue partial CI feedback", async () => {
    const h = await start({ settings: { order: "queue" } });
    const item = await h.addItem("ACME-review");
    h.state.reviews.set(item.pull, "REVIEW_REQUIRED");
    h.state.ci = () => checks(null);
    await h.pass("ACME-review");
    expect(await pendingPullCiFailures(h.db, "ACME-review")).toEqual([]);
    h.clock.advance(19 * 60_000);
    await h.pass("ACME-review");
    expect(await pendingPullCiFailures(h.db, "ACME-review")).toEqual([]);
    h.state.ci = () => checks("FAILURE");
    await h.pass("ACME-review");
    const [failure] = await pendingPullCiFailures(h.db, "ACME-review");
    expect(failure!.failedChecks.map((check) => check.name)).toEqual(["acme test", "acme shard"]);
    expect(await resumes(h)).toEqual([]);
  });
});

test("acme review CI at the cap retains unfinished checks for its feedback handoff", async () => {
  const h = await start({ settings: { order: "queue" } });
  const item = await h.addItem("ACME-review-cap");
  h.state.reviews.set(item.pull, "REVIEW_REQUIRED");
  h.state.ci = () => [
    { name: "acme test", conclusion: "FAILURE", detailsUrl: null },
    { name: "acme shard", conclusion: null, detailsUrl: null },
  ];
  await h.pass("ACME-review-cap");
  h.clock.advance(20 * 60_000);
  await h.pass("ACME-review-cap");
  const [failure] = await pendingPullCiFailures(h.db, "ACME-review-cap");
  expect(
    failure!.checks.filter((check) => check.waitingForCiFix).map((check) => check.name),
  ).toEqual(["acme shard"]);
  expect(failure!.failedChecks.map((check) => check.name)).toEqual(["acme test"]);
});
