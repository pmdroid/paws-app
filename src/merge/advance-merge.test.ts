import { findOpenQuestion } from "../questions";
import { afterEach, describe, expect, test } from "bun:test";
import { JOB_KIND } from "../core";
import {
  applyWorkItemEvent,
  claimNextJob,
  finishCloseoutProgress,
  markCloseoutAccepted,
  completeMergedItem,
  enqueueJob,
  getJob,
  getConfirmedRemoteMerge,
  getWorkItem,
  listJobs,
  listMergeQueues,
  listOutbox,
  listRebaseReturns,
  recordPullReview,
  reserveHootWrite,
  applyLinearIssueProject,
  requireManualMergeSteps,
  insertItemContinuationSteps,
} from "../db";
import { createFakeMergeQueue } from "../github";
import {
  CLOSEOUT_RECHECK_DIGEST,
  CLOSEOUT_DIGEST,
  mergeHarnessPg,
  pendingCi,
  type MergeHarnessPg,
} from "./advance-harness";
import { REBASE_CONFLICT_INSTRUCTION, REBASE_CONFLICT_THOUGHT } from "./orders";
import { parkMerge } from "./wait";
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
    .map((job) => job.payload as { handoff: string; reason: string });
}

async function onMovedMain(h: MergeHarnessPg, head: string, main: string): Promise<boolean> {
  return h
    .git(h.bare, "merge-base", "--is-ancestor", main, head)
    .then(() => true)
    .catch(() => false);
}

async function backInQueue(h: MergeHarnessPg, id: string): Promise<void> {
  const item = (await getWorkItem(h.db, id))!;
  if (item.state === "queued") await applyWorkItemEvent(h.db, id, "dispatched");
  await applyWorkItemEvent(h.db, id, "turn_ended");
  await h.closeout(id);
}

async function reverifyJobs(h: MergeHarnessPg): Promise<string[]> {
  return (await listJobs(h.db))
    .filter((job) => job.queue === JOB_KIND.reverify)
    .map((job) => job.jobKey ?? "");
}

describe("advanceMerge and a changes-requested review", () => {
  test("a review recorded while the merge attempt runs holds the squash", async () => {
    const h = await start();
    await h.addItem("ENG-1");
    const recorded: Promise<boolean>[] = [];
    // The webhook lands after the first guard, during the readiness reads.
    h.state.ci = () => {
      if (recorded.length === 0)
        recorded.push(
          recordPullReview(h.db, {
            reviewId: 41,
            itemId: "ENG-1",
            state: "changes_requested",
            pullNumber: 1,
            head: null,
            reviewer: "rev",
            body: "Please rename it.",
            receivedAt: h.clock.now(),
          }),
        );
      return undefined;
    };
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "review" });
    expect(await recorded[0]).toBe(true);
    expect(h.github.merged).toEqual([]);
    expect(await getConfirmedRemoteMerge(h.db, "ENG-1")).toBeNull();
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merge_queue");
  });
});

describe("advanceMerge: the lane only merges mergeable(S)", () => {
  test("green CI merges the accepted head with it as the expected head, without Closeout", async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.github.merged).toEqual([
      { repository: "acme/app", number: 1, expectedHeadSha: item.accepted },
    ]);
    expect(await getConfirmedRemoteMerge(h.db, "ENG-1")).toMatchObject({
      pullNumber: 1,
      mergeSha: `fake-merge-${item.accepted}`,
    });
    expect(h.verified).toEqual([]);
  });

  test("pending CI waits on the accepted head and the next pass merges it", async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    h.state.ci = pendingCi;
    expect(await h.pass("ENG-1")).toMatchObject({
      kind: "wait",
      reason: "ci",
      base: item.base,
      head: item.accepted,
    });
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merge_queue");
    expect(h.github.merged).toEqual([]);
    h.state.ci = () => undefined;
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.verified).toEqual([]);
  });

  test("parking refreshes the CI snapshot and removes it on rebase and review", async () => {
    const h = await start({ settings: { mainMoved: "ci" } });
    const itemId = "ENG-1";
    const item = await h.addItem(itemId);
    const startedAt = "2026-12-08T17:00:00Z";
    const completedAt = "2026-12-08T17:02:00Z";
    const url = "https://ci.example/checks";
    const required = ["build", "graphql", "lint", "test-1", "test-2", "types"];
    h.state.required = required;
    const green = (name: string) => ({ name, conclusion: "SUCCESS", startedAt, completedAt });
    h.state.ci = () => [
      { name: "audit", status: "QUEUED", detailsUrl: url },
      green("types"),
      { name: "test-2", status: "IN_PROGRESS", startedAt },
      green("lint"),
      green("graphql"),
      { name: "test-1", status: "IN_PROGRESS", startedAt },
      green("build"),
    ];
    const jobId = await enqueueJob(h.db, {
      queue: JOB_KIND.merge,
      payload: { itemId, head: item.accepted, summary: "Closeout accepted." },
      now: h.clock.now(),
    });
    const pass = async (reason: "ci" | "review" = "ci") => {
      const job = (await claimNextJob(h.db, { now: h.clock.now(), queues: [JOB_KIND.merge] }))!;
      expect(job.id).toBe(jobId);
      const step = await h.pass(itemId, job.payload as Record<string, unknown>);
      expect(step).toMatchObject({ kind: "wait", reason });
      if (step.kind !== "wait") throw new Error(`Expected a wait, got ${step.kind}`);
      expect(await parkMerge(h.db, job, h.clock.now(), step)).toBe("parked");
      const parked = (await getJob(h.db, jobId))!;
      h.clock.advance(parked.runAt - h.clock.now());
      return parked.payload;
    };
    const snapshot = [...required, "audit"].map((name) => {
      const state = name === "audit" ? "queued" : name.startsWith("test-") ? "running" : "passed";
      return {
        name,
        state,
        required: name !== "audit",
        url: name === "audit" ? url : null,
        startedAt: name === "audit" ? null : startedAt,
        completedAt: state === "passed" ? completedAt : null,
      };
    });
    expect(await pass()).toMatchObject({ ciWaitHead: item.accepted, ciWaitChecks: snapshot });
    const firstRead = h.state.ci;
    h.state.ci = (head) =>
      firstRead(head)?.map((check) => (check?.name === "test-1" ? green("test-1") : check));
    snapshot[3] = { ...snapshot[3]!, state: "passed", completedAt };
    expect(await pass()).toMatchObject({ ciWaitChecks: snapshot });

    await h.moveMain("side.txt", "side\n");
    const rebased = await pass();
    const head = await h.remoteHead(itemId);
    expect(head).not.toBe(item.accepted);
    expect(rebased).toMatchObject({ ciWaitHead: head });
    expect(rebased).not.toHaveProperty("ciWaitChecks");

    const optional = Array.from({ length: 60 }, (_, i) => `extra-${String(i).padStart(2, "0")}`);
    h.state.required = ["test-2"];
    h.state.ci = () => [
      ...optional.toReversed().map(green),
      { name: "test-2", status: "QUEUED", startedAt },
    ];
    expect(await pass()).toMatchObject({
      ciWaitHead: head,
      ciWaitChecks: [
        { name: "test-2", state: "queued", required: true },
        ...optional.slice(0, 59).map((name) => ({ name, state: "passed", required: false })),
      ],
    });
    await recordPullReview(h.db, {
      reviewId: 41,
      itemId,
      state: "changes_requested",
      pullNumber: item.pull,
      head,
      reviewer: "rev",
      body: "Please rename it.",
      receivedAt: h.clock.now(),
    });
    expect(await pass("review")).not.toHaveProperty("ciWaitChecks");
  });

  test("main moved: the lane rebases, pushes and sends the new head to Closeout without merging", async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    const main = await h.moveMain("side.txt", "side\n");
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    const rebased = await h.remoteHead("ENG-1");
    expect(rebased).not.toBe(item.accepted);
    expect(await onMovedMain(h, rebased, main)).toBe(true);
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("verifying");
    expect(await reverifyJobs(h)).toEqual([`reverify:ENG-1:${rebased}:merge:1`]);
    expect(h.github.merged).toEqual([]);
    // After the pull request only the title moves.
    expect(h.bodies("status")).toEqual([`Rebased onto main ${main.slice(0, 7)}, re-verifying.`]);
    expect(h.bodies("thought")).toEqual([]);
    expect(h.bodies("afterPullRequest")).toEqual([]);

    expect(await h.closeout("ENG-1")).toBe(rebased);
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([rebased]);
    expect(h.verified).toEqual([rebased]);
  });

  test("a head Closeout has not accepted goes back to verifying, unchanged", async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    await Bun.write(`${item.worktree}/late.txt`, "late\n");
    await h.git(item.worktree, "add", ".");
    await h.git(item.worktree, "commit", "-qm", "late change");
    const head = await h.git(item.worktree, "rev-parse", "HEAD");
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("verifying");
    expect(await reverifyJobs(h)).toEqual([`reverify:ENG-1:${head}:merge:1`]);
    expect(h.github.merged).toEqual([]);
    expect(h.bodies()).toEqual([]);
  });

  test("a policy digest change alone leaves the accepted head accepted, and it merges", async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    h.state.policyDigest = "sha256:changed-policy";
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([item.accepted]);
    expect(await reverifyJobs(h)).toEqual([]);
    expect(h.verified).toEqual([]);
  });

  test("a change to a `recheck: true` check, or a policy that cannot be read, sends the head back", async () => {
    for (const change of [
      { digest: "sha256:changed-policy", recheck: "sha256:changed-recheck" },
      { digest: null, recheck: CLOSEOUT_RECHECK_DIGEST },
    ]) {
      const h = await start();
      const item = await h.addItem("ENG-1");
      h.state.policyDigest = change.digest;
      h.state.recheckDigest = change.recheck;
      expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
      expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("verifying");
      expect(await reverifyJobs(h)).toEqual([`reverify:ENG-1:${item.accepted}:merge:1`]);
      expect(h.github.merged).toEqual([]);
      await h.cleanup();
      harness = undefined;
    }
  });

  test("a pull request head that changed releases the lane: no rebase, no merge, place kept", async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    h.state.pullHead = () => "c".repeat(40);
    expect(await h.pass("ENG-1")).toMatchObject({
      kind: "wait",
      reason: "ci",
      head: item.accepted,
      message: "The pull request head changed before the merge. Reading it again.",
    });
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merge_queue");
    expect(await h.remoteHead("ENG-1")).toBe(item.accepted);
    expect(await reverifyJobs(h)).toEqual([]);
    expect(h.github.merged).toEqual([]);
  });

  test("a stop during the facts read merges nothing and makes the pass obsolete", async () => {
    const h = await start();
    await h.addItem("ENG-1");
    h.state.ci = () => {
      h.state.stopped = true;
      return undefined;
    };
    expect(await h.pass("ENG-1")).toEqual({ kind: "obsolete" });
    expect(h.github.merged).toEqual([]);
  });
});

describe("repository manual-merge-only policy", () => {
  test.each(["ci-green", "queue", "github-queue"] as const)(
    "keeps an ordinary item out of automatic %s after a project move and policy change",
    async (order) => {
      const queue = createFakeMergeQueue();
      const h = await start({ settings: { order }, queue });
      const item = await h.addItem("ENG-1");
      const current = (await getWorkItem(h.db, item.id))!;
      await h.db.transaction((q) => requireManualMergeSteps(q, item.id));
      await applyLinearIssueProject(h.db, current.linearIssueId, null);
      expect((await getWorkItem(h.db, item.id))?.manualMergeOnly).toBe(true);
      h.state.ci = pendingCi;
      expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "ci" });
      h.state.ci = () => undefined;
      const step = await h.pass(item.id);
      const receipt = {
        pullNumber: 1,
        url: "https://github.com/acme/app/pull/1",
        head: item.accepted,
      };
      expect(step).toMatchObject({
        kind: "wait",
        reason: "review",
        queued: true,
        manualReview: receipt,
      });
      if (step.kind !== "wait") throw new Error("Expected manual merge wait");
      const jobId = await enqueueJob(h.db, {
        queue: JOB_KIND.merge,
        payload: { itemId: item.id },
        now: h.clock.now(),
      });
      const job = (await claimNextJob(h.db, { now: h.clock.now(), queues: [JOB_KIND.merge] }))!;
      expect(job.id).toBe(jobId);
      expect(await parkMerge(h.db, job, h.clock.now(), step)).toBe("parked");
      expect((await getJob(h.db, jobId))?.payload).toMatchObject({
        mergeWait: { manualReview: receipt },
      });
      expect(h.github.merged).toEqual([]);
      expect(queue.enqueued).toEqual([]);
      expect(await listMergeQueues(h.db)).toEqual([]);
      h.state.handMerged.set(1, "manual-merge-sha");
      expect(await h.pass(item.id)).toEqual({ kind: "merged" });
    },
  );

  test.each(["ci-green", "github-queue"] as const)(
    "checks trusted policy again immediately before %s mutation",
    async (order) => {
      let head = "";
      const queue = createFakeMergeQueue({ headOf: () => head });
      const h = await start({
        settings: { order },
        ...(order === "github-queue" ? { queue } : {}),
      });
      const item = await h.addItem("ENG-1");
      head = item.accepted;
      let reads = 0;
      h.state.manualMergePolicy = async () => (++reads === 1 ? "automatic" : "manual");
      expect(await h.pass(item.id)).toMatchObject({
        kind: "wait",
        reason: "review",
        manualReview: { head },
      });
      expect(reads).toBe(2);
      expect(h.github.merged).toEqual([]);
      expect(queue.enqueued).toEqual([]);
    },
  );

  test("unknown trusted policy waits for that item without changing other automatic work", async () => {
    const h = await start();
    const held = await h.addItem("ENG-1");
    const normal = await h.addItem("ENG-2");
    h.state.manualMergePolicy = async (id) => (id === held.id ? "unknown" : "automatic");
    expect(await h.pass(held.id)).toMatchObject({ kind: "wait", reason: "policy" });
    expect(await h.pass(normal.id)).toEqual({ kind: "merged" });
    expect(h.github.merged.map(({ number }) => number)).toEqual([2]);
  });

  test("a new head after rebase and Closeout still waits for a human merge", async () => {
    const h = await start({ settings: { mainMoved: "closeout" } });
    const item = await h.addItem("ENG-1");
    await h.db.transaction((q) => requireManualMergeSteps(q, item.id));
    await h.moveMain("side.txt", "side\n");
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    const rebased = await h.remoteHead(item.id);
    expect(rebased).not.toBe(item.accepted);
    expect(await h.closeout(item.id)).toBe(rebased);
    expect(await h.pass(item.id)).toMatchObject({
      kind: "wait",
      reason: "review",
      manualReview: { head: rebased },
    });
    expect(h.github.merged).toEqual([]);
  });

  test("re-delegating an existing branch carries its manual-merge restriction", async () => {
    const h = await start();
    const earlier = await h.addItem("ENG-1");
    const next = await h.addItem("ENG-2");
    await h.db.transaction(function* (q) {
      yield* requireManualMergeSteps(q, earlier.id);
      yield* insertItemContinuationSteps(q, next.id, earlier.id, "paws/ENG-1");
    });
    expect((await getWorkItem(h.db, next.id))?.manualMergeOnly).toBe(true);
    expect(await h.pass(next.id)).toMatchObject({ kind: "wait", reason: "review" });
    expect(h.github.merged).toEqual([]);
  });
});

describe("Hoot review-only merge policy", () => {
  test("pending CI is not ready; green CI waits for a human and observes their merge", async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    const linear = (await getWorkItem(h.db, item.id))!.linearIssueId;
    expect(await reserveHootWrite(h.db, linear, "synthetic-payload-digest")).toBe(true);
    h.state.ci = pendingCi;
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    h.state.ci = () => undefined;
    const saved = await h.pass("ENG-1");
    const receipt = {
      pullNumber: 1,
      url: "https://github.com/acme/app/pull/1",
      head: item.accepted,
    };
    expect(saved).toMatchObject({
      kind: "wait",
      reason: "review",
      queued: true,
      head: item.accepted,
      message: "Checks passed. Waiting for a person to merge this Hoot pull request in GitHub.",
      manualReview: receipt,
    });
    if (saved.kind !== "wait") throw new Error("Expected the manual merge wait.");
    const jobId = await enqueueJob(h.db, {
      queue: JOB_KIND.merge,
      payload: { itemId: item.id, head: item.accepted },
      now: h.clock.now(),
    });
    const job = (await claimNextJob(h.db, { now: h.clock.now(), queues: [JOB_KIND.merge] }))!;
    expect(job.id).toBe(jobId);
    expect(await parkMerge(h.db, job, h.clock.now(), saved)).toBe("parked");
    expect((await getJob(h.db, jobId))?.payload).toMatchObject({
      mergeWait: { manualReview: receipt },
    });
    expect(h.github.merged).toEqual([]);
    await h.addItem("ENG-2");
    expect(await h.pass("ENG-2")).toEqual({ kind: "merged" });
    expect(h.github.merged.map((merge) => merge.number)).toEqual([2]);
    h.state.handMerged.set(1, "manual-pull-merge");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect((await getConfirmedRemoteMerge(h.db, "ENG-1"))?.mergeSha).toBe("manual-pull-merge");
  });

  test("a Paws-generated split part inherits review-only and does not squash", async () => {
    const h = await start();
    await h.addItem("ENG-1");
    const child = await h.addItem("ENG-2");
    const parent = (await getWorkItem(h.db, "ENG-1"))!;
    const part = (await getWorkItem(h.db, "ENG-2"))!;
    await reserveHootWrite(h.db, parent.linearIssueId, "synthetic-parent");
    await h.db.transaction(function* (q) {
      yield* q.exec(
        q.orm.insert(q.t.issueSplit).values({
          id: "split",
          itemId: parent.id,
          parentIssueId: parent.linearIssueId,
          parentIdentifier: parent.linearIdentifier,
          drafts: [],
          status: "filed",
          createdAt: h.clock.now(),
        }),
      );
      yield* q.exec(
        q.orm.insert(q.t.issueSplitPart).values({
          issueId: part.linearIssueId,
          splitId: "split",
          identifier: part.linearIdentifier,
          position: 0,
        }),
      );
    });
    expect(await h.pass("ENG-2")).toMatchObject({
      kind: "wait",
      reason: "review",
      head: child.accepted,
    });
    expect(h.github.merged).toEqual([]);
  });
});

describe("advanceMerge and a pull request merged outside the lane", () => {
  test("a hand merge on GitHub merges the item without publishing or squashing again", async () => {
    const h = await start({ settings: { order: "queue" } });
    await h.addItem("ENG-1");
    const later = await enqueueJob(h.db, {
      queue: JOB_KIND.merge,
      jobKey: "merge:ENG-1:later",
      payload: { itemId: "ENG-1" },
      now: h.clock.now(),
    });
    h.state.handMerged.set(1, "hand-merge-sha");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.published).toEqual([]);
    expect(h.github.merged).toEqual([]);
    expect(await getConfirmedRemoteMerge(h.db, "ENG-1")).toMatchObject({
      pullNumber: 1,
      pullUrl: "https://github.com/acme/app/pull/1",
      mergeSha: "hand-merge-sha",
    });
    expect(
      await h.db.run((q) =>
        q.all(q.orm.select({ itemId: q.t.mergeQueueEntry.itemId }).from(q.t.mergeQueueEntry)),
      ),
    ).toEqual([]);
    // What the job runner does with a merged step: the item is merged and its merge work stops.
    await completeMergedItem(h.db, { itemId: "ENG-1", now: h.clock.now() });
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merged");
    expect((await listJobs(h.db)).find((job) => job.id === later)?.status).toBe("cancelled");
  });

  test("a hand merge during the turn merges the item instead of failing it", async () => {
    const h = await start();
    await h.addItem("ENG-1");
    h.state.handMerged.set(1, "hand-merge-sha");
    h.state.handMergeSeenAfter = 1;
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.published).toEqual(["ENG-1"]);
    expect(h.github.merged).toEqual([]);
    expect((await getConfirmedRemoteMerge(h.db, "ENG-1"))?.mergeSha).toBe("hand-merge-sha");
  });

  test("a stop after the hand merge is read completes the item and makes the pass obsolete", async () => {
    const h = await start();
    await h.addItem("ENG-1");
    h.state.handMerged.set(1, "hand-merge-sha");
    h.state.stopped = true;
    expect(await h.pass("ENG-1")).toEqual({ kind: "obsolete" });
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merged");
  });
});

describe("advanceMerge on a rebase conflict", () => {
  async function conflicting() {
    const h = await start();
    const item = await h.addItem("ENG-1", { file: "ok.txt", content: "agent\n" });
    const main = await h.moveMain("ok.txt", "from-main\n");
    return { h, main, item };
  }

  test("a conflict goes back to the agent to rebase, and the resolved branch then merges", async () => {
    const { h, main, item: added } = await conflicting();
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    const item = (await getWorkItem(h.db, "ENG-1"))!;
    expect(item.state).toBe("queued");
    expect(item.checkpoint?.phase).toBe("running");
    expect(await resumes(h)).toEqual([
      {
        itemId: "ENG-1",
        runId: item.currentRunId,
        handoff: REBASE_CONFLICT_INSTRUCTION,
        reason: "conflict",
      },
    ] as never);
    expect(
      (await listRebaseReturns(h.db, "ENG-1", 0)).map((row) => ({
        base: row.base,
        files: row.files,
      })),
    ).toEqual([{ base: main, files: ["ok.txt"] }]);
    expect(h.bodies("thought")).toContain(REBASE_CONFLICT_THOUGHT);

    await h.git(added.worktree, "reset", "-q", "--hard", "refs/paws/upstream-main");
    await Bun.write(`${added.worktree}/ok.txt`, "agent\n");
    await h.git(added.worktree, "commit", "-qam", "Resolve the conflict with main");
    // Publication pushes the agent's resolution; the lane itself never pushes a head it merges.
    await h.git(added.worktree, "push", "-qf", "origin", "HEAD:paws/ENG-1");
    await backInQueue(h, "ENG-1");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(await onMovedMain(h, h.github.merged[0]!.expectedHeadSha, main)).toBe(true);
  });

  test("after three returns for the same main the task asks and names the commit and files", async () => {
    const { h, main } = await conflicting();
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
      await backInQueue(h, "ENG-1");
    }
    expect(await h.pass("ENG-1")).toEqual({ kind: "asked" });
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("awaiting_input");
    expect(await findOpenQuestion(h.db, "ses-ENG-1")).toMatchObject({
      reason: "rebase_budget_spent",
      body: expect.stringContaining(
        `Main commits: ${main.slice(0, 7)}. Conflicting files: ok.txt.`,
      ),
    });
    expect((await resumes(h)).map((payload) => payload.handoff)).toEqual([
      REBASE_CONFLICT_INSTRUCTION,
      REBASE_CONFLICT_INSTRUCTION,
      REBASE_CONFLICT_INSTRUCTION,
    ]);
  });

  test("a newer main cannot refill the used-up conflict budget", async () => {
    const { h } = await conflicting();
    for (let attempt = 0; attempt < 3; attempt++) {
      await h.pass("ENG-1");
      await backInQueue(h, "ENG-1");
    }
    await h.moveMain("ok.txt", "from-main-again\n");
    expect(await h.pass("ENG-1")).toEqual({ kind: "asked" });
    expect(await resumes(h)).toHaveLength(3);
  });

  test("a person's reply after the returns ran out returns the next conflict to the agent", async () => {
    const { h } = await conflicting();
    for (let attempt = 0; attempt < 3; attempt++) {
      await h.pass("ENG-1");
      await backInQueue(h, "ENG-1");
    }
    await enqueueJob(h.db, {
      queue: JOB_KIND.resume,
      jobKey: "linear-turn:ses-ENG-1:1",
      payload: { itemId: "ENG-1", handoff: "retry" },
      now: h.clock.now(),
    });
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect(
      (await resumes(h)).filter((payload) => payload.handoff === REBASE_CONFLICT_INSTRUCTION),
    ).toHaveLength(4);
  });

  test("a rebase that fails without a conflict fails the task", async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    await h.moveMain("side.txt", "side\n");
    const hooks = `${item.worktree}-hooks`;
    await Bun.write(`${hooks}/pre-rebase`, "#!/bin/sh\nexit 1\n");
    await h.git(item.worktree, "config", "core.hooksPath", hooks);
    await Bun.$`chmod 755 ${hooks}/pre-rebase`;
    expect(await h.pass("ENG-1")).toEqual({
      kind: "failed",
      reason: "merge",
      message: "rebase failed",
    });
    expect(await resumes(h)).toEqual([]);
    expect(h.github.merged).toEqual([]);
  });
});

describe('advanceMerge and "When main moved before the merge"', () => {
  test("ci: the rebased head merges once its CI is green, without a Closeout job", async () => {
    const h = await start({ settings: { mainMoved: "ci" } });
    const item = await h.addItem("ENG-1");
    const main = await h.moveMain("side.txt", "side\n");
    h.state.ci = pendingCi;
    const rebased = await h.pass("ENG-1");
    const head = await h.remoteHead("ENG-1");
    expect(head).not.toBe(item.accepted);
    expect(await onMovedMain(h, head, main)).toBe(true);
    expect(rebased).toMatchObject({ kind: "wait", reason: "ci", base: main, head });
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("merge_queue");
    expect(h.bodies("status")).toEqual([
      `Branch updated onto main ${main.slice(0, 7)}, waiting for CI. Closeout does not run again, because "When main moved before the merge" for this task is set to wait for CI in Settings → Merging.`,
    ]);
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci", head });
    expect(h.github.merged).toEqual([]);

    h.state.ci = () => undefined;
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([head]);
    expect(await reverifyJobs(h)).toEqual([]);
    expect(h.verified).toEqual([]);
  });

  test("ci: main moving again rebases the carried head, and it still merges without Closeout", async () => {
    const h = await start({ settings: { mainMoved: "ci" } });
    await h.addItem("ENG-1");
    await h.moveMain("side.txt", "side\n");
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    const main = await h.moveMain("other.txt", "other\n");
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    const head = await h.remoteHead("ENG-1");
    expect(await onMovedMain(h, head, main)).toBe(true);
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([head]);
    expect(await reverifyJobs(h)).toEqual([]);
  });

  test("ci: a `recheck: true` check that changed since Closeout accepted sends the rebased head to Closeout", async () => {
    const h = await start({ settings: { mainMoved: "ci" } });
    await h.addItem("ENG-1");
    await h.moveMain("side.txt", "side\n");
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    const head = await h.remoteHead("ENG-1");
    h.state.policyDigest = "sha256:changed-policy";
    h.state.recheckDigest = "sha256:changed-recheck";
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect((await getWorkItem(h.db, "ENG-1"))?.state).toBe("verifying");
    expect(await reverifyJobs(h)).toEqual([`reverify:ENG-1:${head}:merge:2`]);
    expect(h.github.merged).toEqual([]);
  });

  test("closeout: the rebased head runs Closeout before it merges", async () => {
    const h = await start({ settings: { mainMoved: "closeout" } });
    await h.addItem("ENG-1");
    await h.moveMain("side.txt", "side\n");
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    const head = await h.remoteHead("ENG-1");
    expect(await reverifyJobs(h)).toEqual([`reverify:ENG-1:${head}:merge:1`]);
    expect(h.github.merged).toEqual([]);
    await h.closeout("ENG-1");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.verified).toEqual([head]);
  });

  test("overlap: main changed other files, so the accepted head merges without a rebase", async () => {
    const h = await start({ settings: { mainMoved: "overlap" } });
    const item = await h.addItem("ENG-1");
    await h.moveMain("side.txt", "side\n");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(await h.remoteHead("ENG-1")).toBe(item.accepted);
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([item.accepted]);
    expect(await reverifyJobs(h)).toEqual([]);
    expect(h.verified).toEqual([]);
  });

  test("overlap: main changed the same package, so the branch is rebased and waits for CI", async () => {
    const h = await start({ settings: { mainMoved: "overlap" } });
    h.state.packages = ["apps/*"];
    const item = await h.addItem("ENG-1", { file: "apps/web/a.txt", content: "a\n" });
    const main = await h.moveMain("apps/web/b.txt", "b\n");
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    const head = await h.remoteHead("ENG-1");
    expect(head).not.toBe(item.accepted);
    expect(h.bodies("status")).toEqual([
      `Main changed apps/web, which this pull request changes too. Branch updated onto main ${main.slice(0, 7)}, waiting for CI.`,
    ]);
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([head]);
    expect(await reverifyJobs(h)).toEqual([]);
  });

  test("green: main changed the same package, and the accepted head still merges without a rebase", async () => {
    const h = await start({ settings: { mainMoved: "green" } });
    h.state.packages = ["apps/*"];
    const item = await h.addItem("ENG-1", { file: "apps/web/a.txt", content: "a\n" });
    await h.moveMain("apps/web/b.txt", "b\n");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(await h.remoteHead("ENG-1")).toBe(item.accepted);
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([item.accepted]);
    expect(await reverifyJobs(h)).toEqual([]);
  });

  test("green: GitHub's up-to-date rule still updates the branch and waits for CI", async () => {
    const h = await start({ settings: { mainMoved: "green" } });
    h.state.upToDateRule = true;
    const item = await h.addItem("ENG-1");
    await h.moveMain("side.txt", "side\n");
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    expect(await h.remoteHead("ENG-1")).not.toBe(item.accepted);
  });

  test("overlap: GitHub's up-to-date rule updates the branch and waits for CI", async () => {
    const h = await start({ settings: { mainMoved: "overlap" } });
    h.state.upToDateRule = true;
    const item = await h.addItem("ENG-1");
    await h.moveMain("side.txt", "side\n");
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    const head = await h.remoteHead("ENG-1");
    expect(head).not.toBe(item.accepted);
    expect(h.bodies("status")[0]).toContain("GitHub requires branches to be up to date");
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([head]);
    expect(await reverifyJobs(h)).toEqual([]);
  });
});

for (const changedIdentity of [false, true]) {
  test(`latest rejection blocks a stale accepted head with ${changedIdentity ? "a newer" : "an overwritten"} identity`, async () => {
    const h = await start();
    const item = await h.addItem("ENG-1");
    await finishCloseoutProgress(
      h.db,
      item.id,
      {
        taskId: item.id,
        base: item.base,
        head: item.accepted,
        policyDigest: changedIdentity ? "changed-policy" : CLOSEOUT_DIGEST,
        policyPath: null,
        recheckDigest: CLOSEOUT_RECHECK_DIGEST,
      },
      "rejected",
      Date.now(),
    );
    // An old database can still contain the superseded accepted_head.
    await markCloseoutAccepted(h.db, item.id, item.accepted);
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect(h.github.merged).toEqual([]);
    expect((await getWorkItem(h.db, item.id))?.state).toBe("verifying");
  });
}

describe("advanceMerge on a conflicting pull request waiting for CI", () => {
  async function queued() {
    const h = await start({ settings: { order: "queue" } });
    for (const id of ["ENG-1", "ENG-2"]) {
      await h.addItem(id);
      await enqueueJob(h.db, {
        queue: JOB_KIND.merge,
        jobKey: `merge:${id}`,
        payload: {
          itemId: id,
          head: (await getWorkItem(h.db, id))!.checkpoint!.wipCommit,
        },
        now: h.clock.now(),
      });
    }
    return h;
  }

  test("a DIRTY pull request with no checks goes back to rebase and the next item moves up", async () => {
    const h = await queued();
    h.state.ci = pendingCi;
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    expect(await h.pass("ENG-2")).toMatchObject({ kind: "wait", reason: "ahead" });
    // GitHub reports the front conflicting with its base and runs no CI on it.
    h.state.mergeState = "dirty";
    h.state.ci = () => [];
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect(await resumes(h)).toEqual([
      expect.objectContaining({ handoff: REBASE_CONFLICT_INSTRUCTION, reason: "conflict" }),
    ]);
    expect(
      (await listOutbox(h.db)).filter((row) => row.idempotencyKey.startsWith("merge-conflict:")),
    ).toHaveLength(1);
    expect((await listMergeQueues(h.db)).map((entry) => entry.itemId)).toEqual(["ENG-2"]);
    h.state.mergeState = null;
    h.state.ci = () => undefined;
    expect(await h.pass("ENG-2")).toEqual({ kind: "merged" });
  });

  test("a CLEAN pull request still waits for CI", async () => {
    const h = await queued();
    h.state.ci = pendingCi;
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    expect(await h.pass("ENG-2")).toMatchObject({ kind: "wait", reason: "ahead" });
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    expect(await resumes(h)).toEqual([]);
    expect((await listMergeQueues(h.db)).map((entry) => entry.itemId)).toEqual(["ENG-1", "ENG-2"]);
  });

  test("an UNKNOWN pull request waits for CI and is read again on the next poll", async () => {
    const h = await queued();
    h.state.ci = pendingCi;
    h.state.mergeState = "dirty";
    h.state.lazyMergeable.set(1, 100);
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    const reads = h.state.pullReads.get(1) ?? 0;
    expect(reads).toBeGreaterThan(0);
    expect(await resumes(h)).toEqual([]);
    h.state.lazyMergeable.set(1, 0);
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect(h.state.pullReads.get(1)).toBeGreaterThan(reads);
    expect((await listMergeQueues(h.db)).map((entry) => entry.itemId)).toEqual([]);
  });

  test("a head sent back once goes back again when it conflicts with a newer main", async () => {
    const h = await start({ settings: { order: "queue", mainMoved: "green" } });
    await h.addItem("ENG-1");
    h.state.ci = pendingCi;
    h.state.mergeState = "dirty";
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    await h.requeue("ENG-1");
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    expect(await resumes(h)).toHaveLength(1);
    await h.moveMain("other.txt", "main\n");
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect(await resumes(h)).toHaveLength(2);
    expect((await listRebaseReturns(h.db, "ENG-1", 0)).map((row) => row.base)).toHaveLength(2);
  });
});

test("a 405 for a failing required check goes back to the agent instead of asking", async () => {
  const h = await start();
  await h.addItem("ENG-1");
  const check = (conclusion: string) => [{ name: "test", conclusion, detailsUrl: null }];
  h.state.ci = () => check("SUCCESS");
  h.state.mergeDenial = async () => {
    h.state.ci = () => check("FAILURE");
    return { status: 405, body: { message: 'Required status check "test" is failing.' } };
  };
  expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
  expect(h.github.merged).toEqual([]);
  expect(await findOpenQuestion(h.db, "ses-ENG-1")).toBeNull();
});
