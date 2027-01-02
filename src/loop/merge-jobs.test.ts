import { deliverGitHub, gitHubHeaders } from "../../test/github-delivery";
import { postGitHubWebhook } from "../../test/github-host";
import { githubDeliveryRows } from "../../test/pglite-fixtures";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../core";
import {
  JobLoop,
  mergeWaitsSteps,
  mergeCallInFlight,
  bindWorkItemRepository,
  claimNextJob,
  completeJob,
  enqueueJob,
  getJob,
  getWorkItem,
  beginImplementRun,
  enterMergeQueue,
  insertQueuedItem,
  joinMergeQueue,
  listJobs,
  listOutbox,
  listRuns,
  listWorkItemEventRows,
  markCloseoutAccepted,
} from "../db";
import { MergeCallError } from "../merge";
import {
  GITHUB_QUEUE_WAIT_MS,
  MERGE_BACKSTOP_POLL_MS,
  MERGE_CI_ASK_AFTER_MS,
  ciWaitVerification,
  parkMerge,
} from "../merge";
import {
  CI_WAKE_CHECK_MS,
  acceptCodeHostDelivery,
  armCiWake,
  askAboutSlowCi,
  retryMergeLater,
  waitForCiWake,
  waitForGitHubRateLimit,
  waitForMergeTurn,
} from "./merge-jobs";
import { questionEffects } from "./question-effects";
import { worktreeBranch } from "./sources";
import { tempStore } from "../../test/pglite";
import { beginMergeCall } from "../../test/merge-calls";
import { answerOpenSteps } from "../../test/questions";

const opened: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of opened.splice(0)) await close();
});

async function queue() {
  const store = await tempStore();
  let closed: Promise<void> | undefined;
  const close = () => (closed ??= store.close());
  opened.push(close);
  return { db: store.db, close, clock: new FakeClock(1_000) };
}

test("a merge waiting on a GitHub review checks every 15 minutes without expiring, and a review wakes it", async () => {
  const { db, clock } = await queue();
  await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
  const id = await enqueueJob(db, {
    queue: JOB_KIND.merge,
    payload: { itemId: "eng-1", head: "h" },
    now: clock.now(),
  });
  const loop = new JobLoop(db, clock);
  loop.register(JOB_KIND.merge, async (job) => {
    await parkMerge(db, job, clock.now(), {
      reason: "review",
      head: "h",
      githubQueue: { queued: false },
    });
  });
  expect((await loop.tick())?.id).toBe(id);
  const parked = (await getJob(db, id))!;
  expect(parked).toMatchObject({ status: "pending", runAt: clock.now() + 15 * 60_000 });
  expect((await db.run((q) => mergeWaitsSteps(q, ["eng-1"]))).get("eng-1")?.reason).toBe(
    "github_review",
  );
  const payload = JSON.stringify({ action: "submitted", pull_request: { head: { sha: "h" } } });
  const delivery = { deliveryId: "review-approved", event: "pull_request_review", payload };
  expect(await deliverGitHub(db, delivery, clock.now())).toBe(true);
  expect((await getJob(db, id))!.runAt).toBe(clock.now());
});

test("a merge waiting behind the task ahead reads again within 15 minutes, and a finished check wakes it", async () => {
  const { db, close, clock } = await queue();
  try {
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    const push = { deliveryId: "push", event: "push", payload: "{}" };
    expect(await deliverGitHub(db, push, clock.now())).toBe(true);
    const id = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1", head: "h" },
      now: clock.now(),
    });
    const loop = new JobLoop(db, clock);
    loop.register(JOB_KIND.merge, async (job) => {
      await parkMerge(db, job, clock.now(), { queued: true, reason: "ahead", line: "Second." });
    });
    expect((await loop.tick())?.id).toBe(id);
    expect((await getJob(db, id))!.runAt).toBeLessThanOrEqual(clock.now() + 15 * 60_000);
    const payload = JSON.stringify({
      action: "completed",
      check_run: { head_sha: "h", conclusion: "failure" },
    });
    const failed = { deliveryId: "check-failed", event: "check_run", payload };
    expect(await deliverGitHub(db, failed, clock.now())).toBe(true);
    expect((await getJob(db, id))!.runAt).toBe(clock.now());
  } finally {
    await close();
  }
});

test("unknown merge outcomes back off without expiring or spending job attempts", async () => {
  const { db, close, clock } = await queue();
  try {
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    const id = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1", head: "h" },
      now: clock.now(),
      maxAttempts: 1,
    });
    const loop = new JobLoop(db, clock);
    let reason: "merge_outcome" | "ci" = "merge_outcome";
    let backstop = false;
    loop.register(JOB_KIND.merge, async (job) => {
      expect(await parkMerge(db, job, clock.now(), { reason })).toBe("parked");
      backstop =
        reason === "ci" &&
        (await getJob(db, job.id))!.runAt === clock.now() + MERGE_BACKSTOP_POLL_MS;
    });
    for (const delay of [10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]) {
      expect((await loop.tick())?.id).toBe(id);
      const parked = (await getJob(db, id))!;
      expect(parked.status).toBe("pending");
      expect(parked.attempts).toBe(0);
      expect(parked.runAt).toBe(clock.now() + delay);
      expect((await db.run((q) => mergeWaitsSteps(q, ["eng-1"]))).get("eng-1")?.since).toBe(1000);
      clock.advance(delay);
    }
    await beginMergeCall(db, "eng-1", "h", clock.now());
    const delivery = {
      deliveryId: "uncertain-merge-confirmation",
      event: "pull_request",
      payload: JSON.stringify({
        action: "closed",
        pull_request: { merged: true, head: { sha: "h" } },
      }),
    };
    expect(await deliverGitHub(db, delivery, clock.now())).toBe(true);
    expect(await deliverGitHub(db, delivery, clock.now())).toBe(false);
    expect(await mergeCallInFlight(db, "eng-1")).toBe(true);
    reason = "ci";
    await loop.tick();
    expect(backstop).toBe(true);
  } finally {
    await close();
  }
});

describe("merge CI wait", () => {
  test("a parked merge remembers what it waits for, for the Merge queue page", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1" },
      now: clock.now(),
    });
    const loop = new JobLoop(db, clock, { leaseMs: 60_000 });
    let reason: "review" | "ci" = "review";
    loop.register(JOB_KIND.merge, async (job) => {
      await parkMerge(db, job, clock.now(), {
        queued: reason === "review",
        reason,
        line: reason === "review" ? "Waiting for an approving review." : "CI 4 of 6 done.",
      });
    });
    await loop.tick();
    expect((await db.run((q) => mergeWaitsSteps(q, ["eng-1"]))).get("eng-1")).toMatchObject({
      reason: "review",
      line: "Waiting for an approving review.",
    });
    reason = "ci";
    clock.advance(MERGE_BACKSTOP_POLL_MS);
    await loop.tick();
    expect((await db.run((q) => mergeWaitsSteps(q, ["eng-1"]))).get("eng-1")).toMatchObject({
      reason: "ci",
      line: "CI 4 of 6 done.",
    });
  });

  test("a queued wait that left GitHub's merge queue records it, so the next pass does not ask", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1", githubQueue: { queued: true, position: 1 } },
      now: clock.now(),
    });
    const loop = new JobLoop(db, clock, { leaseMs: 60_000 });
    loop.register(JOB_KIND.merge, async (job) => {
      await parkMerge(db, job, clock.now(), {
        queued: true,
        reason: "policy",
        line: "The Closeout policy on main doesn't load.",
        githubQueue: { queued: false },
      });
    });
    const ran = await loop.tick();
    expect((await getJob(db, ran!.id))?.payload).toMatchObject({
      githubQueue: { queued: false },
    });
  });

  test("a merge whose CI is still pending does not keep a running job", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    await insertQueuedItem(db, { id: "eng-2", now: clock.now() });
    await bindWorkItemRepository(db, "eng-1", {
      owner: "acme",
      repo: "one",
      remoteUrl: "https://github.com/acme/one.git",
    });
    await bindWorkItemRepository(db, "eng-2", {
      owner: "acme",
      repo: "one",
      remoteUrl: "https://github.com/acme/one.git",
    });
    await beginImplementRun(db, "eng-2", clock.now());
    await enterMergeQueue(db, "eng-2", { phase: "merge_queue", wipCommit: "h" });
    await joinMergeQueue(db, {
      itemId: "eng-2",
      repository: "acme/one",
      now: clock.now(),
    });
    await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1" },
      now: clock.now(),
    });
    await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-2" },
      now: clock.now(),
    });
    const loop = new JobLoop(db, clock, { leaseMs: 60_000 });
    loop.register(JOB_KIND.merge, async (job) => {
      expect(await parkMerge(db, job, clock.now())).toBe("parked");
    });
    const ran = await loop.tick();
    const parked = ran === null ? null : await getJob(db, ran.id);
    expect(parked?.status).toBe("pending");
    expect(parked?.lockedBy).toBeNull();
    expect(parked?.attempts).toBe(0);
    expect(parked?.runAt).toBe(clock.now() + MERGE_BACKSTOP_POLL_MS);
    expect(parked?.payload).toMatchObject({
      itemId: "eng-1",
    });
    const other = await claimNextJob(db, {
      workerId: "worker",
      leaseMs: 2 * MERGE_BACKSTOP_POLL_MS,
      now: clock.now(),
      queues: [JOB_KIND.merge],
    });
    expect(other?.payload).toEqual({ itemId: "eng-2" });
    expect(other?.status).toBe("running");
    clock.advance(MERGE_BACKSTOP_POLL_MS);
    expect(
      await claimNextJob(db, {
        workerId: "worker",
        leaseMs: 60_000,
        now: clock.now(),
        queues: [JOB_KIND.merge],
      }),
    ).toBeNull();
    if (other === null) throw new Error("missing claim");
    expect(await completeJob(db, other, clock.now())).toBe(true);
    expect(
      (await claimNextJob(db, { now: clock.now(), queues: [JOB_KIND.merge] }))?.payload,
    ).toMatchObject({ itemId: "eng-1" });
  });

  test("CI pending past the wait limit parks at the backstop and does not fail", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    await beginImplementRun(db, "eng-1", clock.now());
    await enterMergeQueue(db, "eng-1", { phase: "merge_queue", wipCommit: "h" });
    await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1" },
      now: clock.now(),
    });
    const first = (await claimNextJob(db, {
      now: clock.now(),
      queues: [JOB_KIND.merge],
    }))!;
    expect(await parkMerge(db, first, clock.now(), { reason: "ci", head: "h" })).toBe("parked");
    clock.advance(45 * 60_000);
    const again = (await claimNextJob(db, {
      now: clock.now(),
      queues: [JOB_KIND.merge],
    }))!;
    expect(again.id).toBe(first.id);
    expect(await parkMerge(db, again, clock.now(), { reason: "ci", head: "h" })).toBe("parked");
    expect(await getJob(db, first.id)).toMatchObject({
      status: "pending",
      runAt: clock.now() + MERGE_BACKSTOP_POLL_MS,
    });
    expect((await getWorkItem(db, "eng-1"))?.state).toBe("merge_queue");
  });

  test("CI that turns green during the backstop wait merges once", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    const id = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1" },
      now: clock.now(),
    });
    const loop = new JobLoop(db, clock);
    let green = false;
    let merges = 0;
    loop.register(JOB_KIND.merge, async (job) => {
      if (green) merges += 1;
      else
        expect(await parkMerge(db, job, clock.now(), { reason: "ci", head: "h" })).toBe("parked");
    });
    await loop.tick();
    clock.advance(45 * 60_000);
    await loop.tick();
    clock.advance(MERGE_BACKSTOP_POLL_MS);
    green = true;
    await loop.tick();
    clock.advance(MERGE_BACKSTOP_POLL_MS);
    await loop.tick();
    expect(merges).toBe(1);
    expect((await getJob(db, id))?.status).toBe("done");
  });
  test("a reclaimed merge job keeps the verified base, head, and summary", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    await bindWorkItemRepository(db, "eng-1", {
      owner: "acme",
      repo: "one",
      remoteUrl: "https://github.com/acme/one.git",
    });
    await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1" },
      now: clock.now(),
    });
    const first = await claimNextJob(db, { now: clock.now(), queues: [JOB_KIND.merge] });
    if (first === null) throw new Error("missing claim");
    expect(
      await parkMerge(db, first, clock.now(), {
        base: "base-sha",
        head: "head-sha",
        summary: "accepted once",
      }),
    ).toBe("parked");
    clock.advance(MERGE_BACKSTOP_POLL_MS);
    const again = await claimNextJob(db, { now: clock.now(), queues: [JOB_KIND.merge] });
    expect(again?.id).toBe(first.id);
    expect(ciWaitVerification(again?.payload)).toEqual({
      base: "base-sha",
      head: "head-sha",
      summary: "accepted once",
    });
  });
});

describe("merge job retries", () => {
  test("waiting for the task's other job does not spend an attempt", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    const id = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1", head: "head-sha" },
      maxAttempts: 2,
      now: clock.now(),
    });
    const loop = new JobLoop(db, clock, { leaseMs: 60_000 });
    loop.register(JOB_KIND.merge, async (job) => {
      await waitForMergeTurn(db, job, clock.now());
    });
    for (let pass = 0; pass < 5; pass++) {
      await loop.tick();
      clock.advance(10_000);
    }
    expect(await getJob(db, id)).toMatchObject({
      status: "pending",
      attempts: 0,
      payload: { itemId: "eng-1", head: "head-sha" },
    });
  });

  test("GitHub's rate limit parks every merge until its reset, spread over a minute, without spending attempts", async () => {
    const { db, clock } = await queue();
    clock.advance(Date.UTC(2026, 10, 29, 7, 45, 0) - clock.now());
    const resetAt = clock.now() + 20 * 60_000;
    const ids: number[] = [];
    for (const itemId of ["eng-1", "eng-2", "eng-3"]) {
      await insertQueuedItem(db, { id: itemId, now: clock.now() });
      ids.push(
        await enqueueJob(db, {
          queue: JOB_KIND.merge,
          payload: { itemId, head: "h" },
          maxAttempts: 1,
          now: clock.now(),
        }),
      );
    }
    const loop = new JobLoop(db, clock, { leaseMs: 60_000 });
    loop.register(JOB_KIND.merge, async (job) => {
      expect(await waitForGitHubRateLimit(db, job, resetAt, clock.now())).toBe("parked");
    });
    for (const _ of ids) await loop.tick();
    const parked = await Promise.all(ids.map(async (id) => (await getJob(db, id))!));
    for (const job of parked) {
      expect(job).toMatchObject({ status: "pending", attempts: 0 });
      expect(job.runAt).toBeGreaterThanOrEqual(resetAt + 30_000);
      expect(job.runAt).toBeLessThan(resetAt + 90_000);
      const itemId = (job.payload as { itemId: string }).itemId;
      expect((await db.run((q) => mergeWaitsSteps(q, [itemId]))).get(itemId)).toMatchObject({
        reason: "rate_limit",
        detail: { until: resetAt },
      });
    }
    expect(new Set(parked.map((job) => job.runAt)).size).toBe(3);
    const payload = JSON.stringify({
      action: "completed",
      check_run: { head_sha: "h", conclusion: "success" },
    });
    const delivery = { deliveryId: "check-during-limit", event: "check_run", payload };
    expect(await deliverGitHub(db, delivery, clock.now())).toBe(true);
    for (const job of parked) expect((await getJob(db, job.id))!.runAt).toBe(job.runAt);
    expect(await loop.tick()).toBeNull();
  });

  test("a failed attempt waits for its backoff and keeps the attempt spent", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    const id = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1" },
      now: clock.now(),
    });
    const loop = new JobLoop(db, clock, { leaseMs: 60_000 });
    loop.register(JOB_KIND.merge, async (job) => {
      await retryMergeLater(db, job, clock.now(), 30_000, new Error("GitHub returned 502"));
    });
    await loop.tick();
    expect(await getJob(db, id)).toMatchObject({
      status: "pending",
      attempts: 1,
      runAt: clock.now() + 30_000,
      lastError: "GitHub returned 502",
    });
    clock.advance(29_000);
    expect(await loop.tick()).toBeNull();
  });

  test("a squash GitHub kept answering with 5xx waits for its backoff without spending the attempt", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    const id = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1" },
      now: clock.now(),
    });
    const loop = new JobLoop(db, clock, { leaseMs: 60_000 });
    loop.register(JOB_KIND.merge, async (job) => {
      await retryMergeLater(
        db,
        job,
        clock.now(),
        30_000,
        new MergeCallError("GitHub answered 500."),
      );
    });
    await loop.tick();
    expect(await getJob(db, id)).toMatchObject({
      status: "pending",
      attempts: 0,
      runAt: clock.now() + 30_000,
      lastError: "GitHub answered 500.",
    });
  });
});

describe("GitHub deliveries", () => {
  const head = "a".repeat(40);

  async function parked(githubQueue?: { queued: boolean }) {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    const id = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1", head },
      now: clock.now(),
    });
    const job = await claimNextJob(db, { now: clock.now(), queues: [JOB_KIND.merge] });
    if (job === null) throw new Error("missing claim");
    await parkMerge(db, job, clock.now(), {
      base: "b".repeat(40),
      head,
      summary: "accepted",
      ...(githubQueue ? { githubQueue } : {}),
    });
    const branch = worktreeBranch((await getWorkItem(db, "eng-1"))!);
    return { db, clock, id, branch };
  }

  function deliver(
    db: Awaited<ReturnType<typeof queue>>["db"],
    now: number,
    event: string,
    payload: unknown,
    deliveryId = `d-${event}`,
  ) {
    return deliverGitHub(db, { deliveryId, event, payload: JSON.stringify(payload) }, now);
  }

  test("a check_suite delivery for the head wakes its merge job at once", async () => {
    const { db, clock, id } = await parked();
    expect((await getJob(db, id))?.runAt).toBeGreaterThan(clock.now());
    expect(
      await deliver(db, clock.now(), "check_suite", {
        action: "completed",
        check_suite: { head_sha: head, head_branch: "elsewhere", pull_requests: [] },
      }),
    ).toBe(true);
    expect((await getJob(db, id))?.runAt).toBe(clock.now());
  });

  test("Paws' own row wakes no merge job and isn't stored, and the same row of another App is", async () => {
    const { db, clock, id } = await parked();
    const parkedAt = (await getJob(db, id))?.runAt;
    const accepted: string[] = [];
    const send = async (event: string, app: number) => {
      const deliveryId = `${event}-${app}`;
      const row = { name: "Paws", head_sha: head, conclusion: "failure", app: { id: app } };
      const payload = JSON.stringify({ action: "completed", [event]: row });
      const response = await postGitHubWebhook(
        new Request("https://paws.example/webhooks/github", {
          method: "POST",
          body: payload,
          headers: gitHubHeaders("secret", { deliveryId, event, payload }),
        }),
        "secret",
        {
          accept: async (delivery) => {
            accepted.push(delivery.deliveryId);
            await acceptCodeHostDelivery(db, delivery, clock.now());
          },
        },
      );
      expect(response.status).toBe(200);
    };
    await send("check_run", 99);
    await send("check_suite", 99);
    expect(accepted).toEqual([]);
    expect(await githubDeliveryRows(db)).toEqual([]);
    expect((await getJob(db, id))?.runAt).toBe(parkedAt);
    await send("check_run", 7);
    expect(accepted).toEqual(["check_run-7"]);
    expect(await githubDeliveryRows(db)).toHaveLength(1);
    expect((await getJob(db, id))?.runAt).toBe(clock.now());
  });

  test("only a failing completed check_run wakes the merge job", async () => {
    const { db, clock, id } = await parked();
    const parkedAt = (await getJob(db, id))?.runAt;
    for (const [n, conclusion] of ["success", "skipped", "neutral", "cancelled"].entries())
      await deliver(
        db,
        clock.now(),
        "check_run",
        { action: "completed", check_run: { head_sha: head, conclusion } },
        `quiet-${n}`,
      );
    expect((await getJob(db, id))?.runAt).toBe(parkedAt);
    await deliver(
      db,
      clock.now(),
      "check_run",
      { action: "completed", check_run: { head_sha: head, conclusion: "failure" } },
      "failed-run",
    );
    expect((await getJob(db, id))?.runAt).toBe(clock.now());
  });

  async function recheckWaitingForCi() {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    await enqueueJob(db, { queue: JOB_KIND.reverify, payload: { itemId: "eng-1" }, now: 0 });
    const job = await claimNextJob(db, { now: clock.now(), queues: [JOB_KIND.reverify] });
    if (job === null) throw new Error("missing claim");
    await armCiWake(db, job.id, head);
    const branch = worktreeBranch((await getWorkItem(db, "eng-1"))!);
    const sleeps: number[] = [];
    const checkRun = (sha: string, headBranch?: string) =>
      deliver(db, clock.now(), "check_run", {
        action: "completed",
        check_run: {
          head_sha: sha,
          conclusion: "failure",
          ...(headBranch ? { check_suite: { head_branch: headBranch } } : {}),
        },
      });
    const wait = (sleep: (ms: number, wake: AbortSignal) => Promise<void>) =>
      waitForCiWake(db, job.id, head, 15 * 60_000, async (ms, wake) => {
        sleeps.push(ms);
        await sleep(ms, wake);
      });
    return { branch, sleeps, checkRun, wait };
  }

  test("a check_run delivery for its head wakes a waiting re-check at once", async () => {
    const { sleeps, checkRun, wait } = await recheckWaitingForCi();
    let asleep: () => void = () => {};
    const sleeping = new Promise<void>((resolve) => (asleep = resolve));
    const waited = wait(
      (_ms, wake) =>
        new Promise((resolve) => {
          wake.addEventListener("abort", () => resolve());
          asleep();
        }),
    );
    await sleeping;
    await checkRun(head);
    await waited;
    expect(sleeps).toEqual([CI_WAKE_CHECK_MS]);
  });

  test("a delivery for its branch during the CI read ends the next wait without sleeping", async () => {
    const { branch, sleeps, checkRun, wait } = await recheckWaitingForCi();
    await checkRun("c".repeat(40), branch);
    await wait(async () => {});
    expect(sleeps).toEqual([]);
  });

  test("a delivery for another head and branch leaves a re-check waiting until the backstop", async () => {
    const { sleeps, checkRun, wait } = await recheckWaitingForCi();
    await checkRun("c".repeat(40), "elsewhere");
    await wait(async () => {});
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(15 * 60_000);
  });

  test("a check that only started, or a pending status, does not wake the merge job", async () => {
    const { db, clock, id } = await parked();
    const runAt = (await getJob(db, id))?.runAt;
    await deliver(db, clock.now(), "check_run", {
      action: "created",
      check_run: { head_sha: head },
    });
    await deliver(db, clock.now(), "check_suite", {
      action: "requested",
      check_suite: { head_sha: head },
    });
    await deliver(db, clock.now(), "status", { state: "pending", sha: head });
    expect((await getJob(db, id))?.runAt).toBe(runAt);
  });

  test("a redelivered delivery id is recorded once and wakes nothing again", async () => {
    const { db, clock, id } = await parked();
    const payload = { state: "success", sha: head, branches: [] };
    expect(await deliver(db, clock.now(), "status", payload)).toBe(true);
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.job)
          .set({ runAt: clock.now() + 60_000 })
          .where(eq(q.t.job.id, id)),
      ),
    );
    expect(await deliver(db, clock.now(), "status", payload)).toBe(false);
    expect((await getJob(db, id))?.runAt).toBe(clock.now() + 60_000);
  });

  test("check_run, status, pull_request and review deliveries match by head or branch", async () => {
    const cases: [string, (branch: string) => unknown][] = [
      [
        "check_run",
        () => ({
          action: "completed",
          check_run: { head_sha: head, conclusion: "timed_out" },
        }),
      ],
      [
        "check_run",
        (branch) => ({
          action: "completed",
          check_run: { conclusion: "action_required", check_suite: { head_branch: branch } },
        }),
      ],
      ["status", (branch) => ({ sha: "c".repeat(40), branches: [{ name: branch }] })],
      [
        "pull_request",
        (branch) => ({
          action: "synchronize",
          pull_request: { head: { sha: "c".repeat(40), ref: branch } },
        }),
      ],
      [
        "pull_request_review",
        () => ({ action: "submitted", pull_request: { head: { sha: head, ref: "other" } } }),
      ],
    ];
    for (const [index, [event, payload]] of cases.entries()) {
      const { db, clock, id, branch } = await parked();
      expect(await deliver(db, clock.now(), event, payload(branch), `d-${index}`)).toBe(true);
      expect((await getJob(db, id))?.runAt, `${event} ${index}`).toBe(clock.now());
    }
  });

  async function wokenBy(payload: Record<string, unknown>) {
    const { db, clock, id, branch } = await parked();
    const pull = { head: { sha: head, ref: branch }, ...fields(payload.pull_request) };
    await deliver(db, clock.now(), "pull_request", { ...payload, pull_request: pull });
    return (await getJob(db, id))!.runAt === clock.now();
  }
  const fields = (value: unknown) => (value ?? {}) as Record<string, unknown>;

  test.each([
    ["edited", {}],
    ["edited", { changes: { body: { from: "old" }, title: { from: "old" } } }],
    ["labeled", {}],
    ["unlabeled", {}],
    ["assigned", {}],
    ["review_requested", {}],
    ["review_request_removed", {}],
  ])("a pull request that is %s with %j leaves its merge job parked", async (action, more) => {
    expect(await wokenBy({ action, ...more })).toBe(false);
  });

  test.each([
    ["synchronize", {}],
    ["ready_for_review", {}],
    ["converted_to_draft", {}],
    ["closed", {}],
    ["closed", { pull_request: { merged: true } }],
    ["reopened", {}],
    ["edited", { changes: { base: { ref: { from: "release" } } } }],
    ["enqueued", {}],
    ["dequeued", {}],
  ])("a pull request that is %s with %j wakes its merge job", async (action, more) => {
    expect(await wokenBy({ action, ...more })).toBe(true);
  });

  test("a delivery for another head or branch leaves the merge job parked", async () => {
    const { db, clock, id } = await parked();
    const runAt = (await getJob(db, id))?.runAt;
    await deliver(db, clock.now(), "pull_request", {
      pull_request: { head: { sha: "c".repeat(40), ref: "paws/eng-2" } },
    });
    await deliver(db, clock.now(), "merge_group", { merge_group: { head_sha: "d".repeat(40) } });
    expect((await getJob(db, id))?.runAt).toBe(runAt);
  });

  test("status delivery checks every branch and respects the bound repository", async () => {
    const { db, clock, id, branch } = await parked();
    await bindWorkItemRepository(db, "eng-1", {
      owner: "acme",
      repo: "one",
      remoteUrl: "https://github.com/acme/one.git",
    });
    const status = (name: string) =>
      deliver(
        db,
        clock.now(),
        "status",
        {
          repository: { full_name: name },
          state: "success",
          sha: "c".repeat(40),
          branches: [{ name: "elsewhere" }, { name: branch }],
        },
        "status-" + name,
      );
    await status("acme/other");
    expect((await getJob(db, id))!.runAt).toBeGreaterThan(clock.now());
    await status("Acme/One");
    expect((await getJob(db, id))!.runAt).toBe(clock.now());
  });

  test("a merge_group delivery wakes merges in GitHub's merge queue", async () => {
    const { db, clock, id } = await parked({ queued: true });
    await deliver(db, clock.now(), "merge_group", {
      action: "destroyed",
      merge_group: { head_sha: "d".repeat(40), head_ref: "refs/heads/gh-readonly-queue/main/pr-7" },
    });
    expect((await getJob(db, id))?.runAt).toBe(clock.now());
  });

  test("a delivery while the merge job runs makes its next pass run at once", async () => {
    const { db, clock, id } = await parked();
    clock.advance(MERGE_BACKSTOP_POLL_MS);
    const job = await claimNextJob(db, { now: clock.now(), queues: [JOB_KIND.merge] });
    expect(job?.id).toBe(id);
    clock.advance(1_000);
    await deliver(db, clock.now(), "check_suite", {
      action: "completed",
      check_suite: { head_sha: head },
    });
    expect(await parkMerge(db, job!, clock.now(), { head })).toBe("parked");
    expect(await getJob(db, id)).toMatchObject({ status: "pending", runAt: clock.now() });
  });
});

describe("main moving", () => {
  const main = "c".repeat(40);
  const repository = { full_name: "acme/app", default_branch: "main" };

  async function twoQueued() {
    const { db, clock } = await queue();
    for (const id of ["eng-1", "eng-2"]) {
      await insertQueuedItem(db, { id, now: clock.now() });
      await beginImplementRun(db, id, clock.now());
      await enterMergeQueue(db, id, {
        phase: "merge_queue",
        baseSha: "b".repeat(40),
        wipCommit: id,
      });
      await joinMergeQueue(db, { itemId: id, repository: "acme/app", now: clock.now() });
      clock.advance(1_000);
    }
    return { db, clock };
  }

  async function sweeps(db: Awaited<ReturnType<typeof queue>>["db"]) {
    return (await listJobs(db))
      .filter((job) => job.queue === JOB_KIND.queueConflicts)
      .map((job) => job.payload);
  }

  test("a push to the default branch, its redelivery and the merged pull request check the queue once", async () => {
    const { db, clock } = await twoQueued();
    const push = { ref: "refs/heads/main", after: main, repository };
    await deliverGitHub(
      db,
      { deliveryId: "p-1", event: "push", payload: JSON.stringify(push) },
      clock.now(),
    );
    await deliverGitHub(
      db,
      { deliveryId: "p-2", event: "push", payload: JSON.stringify(push) },
      clock.now(),
    );
    await deliverGitHub(
      db,
      {
        deliveryId: "pr-1",
        event: "pull_request",
        payload: JSON.stringify({
          action: "closed",
          pull_request: {
            merged: true,
            merge_commit_sha: main,
            base: { ref: "main" },
            head: { sha: "d".repeat(40), ref: "paws/other" },
          },
          repository,
        }),
      },
      clock.now(),
    );
    expect(await sweeps(db)).toEqual([{ repository: "acme/app", main }]);
  });

  test("a push to another branch or a closed unmerged pull request checks nothing", async () => {
    const { db, clock } = await twoQueued();
    await deliverGitHub(
      db,
      {
        deliveryId: "p-1",
        event: "push",
        payload: JSON.stringify({ ref: "refs/heads/paws/eng-1", after: main, repository }),
      },
      clock.now(),
    );
    await deliverGitHub(
      db,
      {
        deliveryId: "pr-1",
        event: "pull_request",
        payload: JSON.stringify({
          action: "closed",
          pull_request: { merged: false, base: { ref: "main" } },
          repository,
        }),
      },
      clock.now(),
    );
    expect(await sweeps(db)).toEqual([]);
  });
});

describe("merge poll backstop", () => {
  async function ciWait(wait: Parameters<typeof parkMerge>[3] = { head: "h" }) {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", now: clock.now() });
    const id = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1" },
      now: clock.now(),
    });
    const reads: number[] = [];
    const outcomes: string[] = [];
    const loop = new JobLoop(db, clock, { leaseMs: 60_000 });
    loop.register(JOB_KIND.merge, async (job) => {
      reads.push(clock.now() - 1_000);
      outcomes.push(await parkMerge(db, job, clock.now(), wait));
    });
    const tickFor = async (ms: number) => {
      for (let at = 0; at <= ms; at += 60_000) {
        await loop.tick();
        clock.advance(60_000);
      }
    };
    return { db, clock, id, loop, reads, outcomes, tickFor };
  }

  test("a 45-minute CI wait with no deliveries reads GitHub at most once per 15 minutes", async () => {
    const { reads, tickFor } = await ciWait();
    await tickFor(45 * 60_000);
    expect(reads).toEqual([0, 15, 30, 45].map((m) => m * 60_000));
  });

  test("a completed check_run for the waiting head wakes the CI wait at once", async () => {
    const { db, clock, id, loop, reads, tickFor } = await ciWait();
    await loop.tick();
    clock.advance(4 * 60_000);
    const check_run = { head_sha: "h", conclusion: "failure" };
    const payload = JSON.stringify({ action: "completed", check_run });
    const delivery = { deliveryId: "c", event: "check_run", payload };
    expect(await deliverGitHub(db, delivery, clock.now())).toBe(true);
    expect((await getJob(db, id))?.runAt).toBe(clock.now());
    await tickFor(41 * 60_000);
    expect(reads).toEqual([0, 4, 19, 34].map((m) => m * 60_000));
  });

  test("queue waits park for 15 minutes while deliveries flow, and a re-read for 10 seconds", async () => {
    for (const [wait, delay] of [
      [{ queued: true, reason: "ahead" }, MERGE_BACKSTOP_POLL_MS],
      [{ head: "h", githubQueue: { queued: true } }, MERGE_BACKSTOP_POLL_MS],
      [{ head: "h", reread: true }, 10_000],
    ] as const) {
      const { db, clock, id, loop } = await ciWait(wait);
      const ping = { deliveryId: "ping", event: "ping", payload: "{}" };
      await deliverGitHub(db, ping, clock.now());
      await loop.tick();
      expect((await getJob(db, id))?.runAt).toBe(clock.now() + delay);
    }
  });

  test("a push to its repository's main wakes the waiting merge, and one to another does not", async () => {
    const { db, clock, id, loop } = await ciWait();
    const remoteUrl = "https://github.com/acme/one.git";
    await bindWorkItemRepository(db, "eng-1", { owner: "acme", repo: "one", remoteUrl });
    await loop.tick();
    const push = (full_name: string) => ({
      deliveryId: full_name,
      event: "push",
      payload: JSON.stringify({
        ref: "refs/heads/main",
        repository: { full_name, default_branch: "main" },
      }),
    });
    await deliverGitHub(db, push("acme/two"), clock.now() + 1);
    expect((await getJob(db, id))?.runAt).toBe(clock.now() + MERGE_BACKSTOP_POLL_MS);
    await deliverGitHub(db, push("Acme/One"), clock.now() + 1);
    expect((await getJob(db, id))?.runAt).toBe(clock.now() + 1);
  });

  test("the slow CI ask and the GitHub queue deadline fire on time, even after a wake just before", async () => {
    for (const [wait, outcome, at] of [
      [{ head: "h" }, "ask", MERGE_CI_ASK_AFTER_MS],
      [{ head: "h", githubQueue: { queued: true } }, "expired", GITHUB_QUEUE_WAIT_MS],
    ] as const) {
      const { db, clock, id, loop, outcomes } = await ciWait(wait);
      await loop.tick();
      clock.advance(at - 60_000);
      await loop.tick();
      expect((await getJob(db, id))?.runAt).toBe(1_000 + at);
      clock.advance(60_000);
      await loop.tick();
      expect(outcomes).toEqual(["parked", "parked", outcome]);
    }
  });
});

describe("slow CI question", () => {
  const checks = "Waiting for checks: lint, test (1/4)";

  async function askedAboutSlowCi() {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", sessionKey: "ses", now: clock.now() });
    await beginImplementRun(db, "eng-1", clock.now());
    await enterMergeQueue(db, "eng-1", { phase: "merge_queue", wipCommit: "h" });
    await markCloseoutAccepted(db, "eng-1", "h");
    await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "eng-1" },
      now: clock.now(),
    });
    const first = (await claimNextJob(db, {
      now: clock.now(),
      queues: [JOB_KIND.merge],
    }))!;
    expect(await parkMerge(db, first, clock.now(), { reason: "ci", head: "h" })).toBe("parked");
    clock.advance(MERGE_CI_ASK_AFTER_MS);
    const again = (await claimNextJob(db, {
      now: clock.now(),
      queues: [JOB_KIND.merge],
    }))!;
    expect(await parkMerge(db, again, clock.now(), { reason: "ci", head: "h" })).toBe("ask");
    expect(await askAboutSlowCi(db, "eng-1", { checks, now: clock.now() })).toBe(true);
    expect(await askAboutSlowCi(db, "eng-1", { checks, now: clock.now() })).toBe(false);
    await completeJob(db, again, clock.now());
    return { db, clock };
  }

  async function reply(db: Awaited<ReturnType<typeof queue>>["db"], body: string, now: number) {
    return (
      await db.transaction((q) =>
        answerOpenSteps(
          q,
          { sessionId: "ses", deliveryId: `reply:${body}`, body, answeredBy: "pascal", now },
          questionEffects(db, { now }),
        ),
      )
    ).status;
  }

  test("CI pending for six hours asks once and names the pending checks and branch", async () => {
    const { db } = await askedAboutSlowCi();
    const questions = await db.run((q) =>
      q.all(
        q.orm.select({ body: q.t.question.body, options: q.t.question.options }).from(q.t.question),
      ),
    );
    expect(questions).toHaveLength(1);
    expect(questions[0]!.body).toContain(checks);
    expect(questions[0]!.body).toContain(
      `\`${worktreeBranch((await getWorkItem(db, "eng-1"))!)}\``,
    );
    expect(questions[0]!.options).toEqual(["Merge the accepted work", "Stop"]);
    expect((await getWorkItem(db, "eng-1"))?.state).toBe("awaiting_input");
  });

  test("no pull_request run asks at once, with the CI-didn't-report question", async () => {
    const { db, clock } = await queue();
    await insertQueuedItem(db, { id: "eng-1", sessionKey: "ses", now: clock.now() });
    await beginImplementRun(db, "eng-1", clock.now());
    await enterMergeQueue(db, "eng-1", { phase: "merge_queue", wipCommit: "h" });
    await enqueueJob(db, { queue: JOB_KIND.merge, payload: { itemId: "eng-1" }, now: clock.now() });
    const job = (await claimNextJob(db, { now: clock.now(), queues: [JOB_KIND.merge] }))!;
    expect(await parkMerge(db, job, clock.now(), { reason: "ci", ask: true })).toBe("ask");
    const input = {
      checks: "CI didn't report: GitHub started no pull_request run",
      neverStarted: true,
      now: clock.now(),
    };
    expect(await askAboutSlowCi(db, "eng-1", input)).toBe(true);
    expect(await askAboutSlowCi(db, "eng-1", input)).toBe(false);
    const asked = await db.run((q) => q.all(q.orm.select().from(q.t.question)));
    expect(asked.map((row) => row.body.split(";")[0])).toEqual([
      "GitHub started no pull_request CI run on the accepted head within 10 minutes, so Paws hasn't merged it",
    ]);
  });

  test("Merge returns the accepted head to the merge queue and starts a fresh wait", async () => {
    const { db, clock } = await askedAboutSlowCi();
    const runs = (await listRuns(db, "eng-1")).length;
    expect(await reply(db, "Merge the accepted work", clock.now())).toBe("answered");
    expect(await getWorkItem(db, "eng-1")).toMatchObject({
      state: "merge_queue",
      acceptedHead: "h",
    });
    expect(await listRuns(db, "eng-1")).toHaveLength(runs);
    const job = (await claimNextJob(db, { now: clock.now(), queues: [JOB_KIND.merge] }))!;
    expect(job.payload).toMatchObject({ itemId: "eng-1", head: "h" });
    expect(await parkMerge(db, job, clock.now(), { reason: "ci", head: "h" })).toBe("parked");
    expect(await getJob(db, job.id)).toMatchObject({
      runAt: clock.now() + MERGE_BACKSTOP_POLL_MS,
    });
    expect((await db.run((q) => mergeWaitsSteps(q, ["eng-1"]))).get("eng-1")).toMatchObject({
      since: clock.now(),
      deadlineAt: clock.now() + MERGE_CI_ASK_AFTER_MS,
    });
  });

  test("Stop fails the item by answer and keeps the accepted branch", async () => {
    const { db, clock } = await askedAboutSlowCi();
    expect(await reply(db, "Stop", clock.now())).toBe("answered");
    expect((await getWorkItem(db, "eng-1"))?.state).toBe("failed");
    expect((await listWorkItemEventRows(db, "eng-1", 1))[0]?.event).toBe("answer_stopped");
    expect((await listOutbox(db)).at(-1)?.payload).toMatchObject({
      kind: "error",
      body: expect.stringMatching(
        /^Stopped while GitHub CI was pending, as asked\. The accepted work is on branch `.+`\.$/,
      ),
    });
    expect((await listJobs(db)).some((job) => job.status === "pending")).toBe(false);
  });
});
