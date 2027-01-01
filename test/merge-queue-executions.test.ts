import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_LEASE_MS, JOB_KIND, type WorkItemState } from "../src/core";
import {
  applyWorkCommand,
  applyWorkItemEvent,
  cancelExecutionSteps,
  enqueueJob,
  getConfirmedRemoteMerge,
  getWorkItem,
  JobLoop,
  listJobs,
  markPersonMergeSteps,
  mergeCallInFlight,
  mergeExecutionSteps,
  mergeWaitsSteps,
  recordItemCandidateSteps,
  recordPullReview,
  restart,
  sawInHostQueueSteps,
  type Db,
} from "../src/db";
import { registerExecutions } from "../src/executions";
import { deliveryKinds, mergeWaitActions } from "../src/loop";
import { leaveHostQueue, leaveQueueHandler, parkMerge } from "../src/merge";
import type { HostMergeQueue } from "../src/plugins";
import { findOpenQuestion } from "../src/questions";
import {
  createFakeMergeQueue,
  mergeHarnessPg,
  type HarnessItem,
  type MergeHarnessPg,
} from "./merge/advance-harness";
import { serverPostgres, tempStore } from "./pglite";
import { dying } from "./stopping-store";
import { waitFor } from "./wait-for";

let harness: MergeHarnessPg | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

async function open() {
  const base = process.env.PAWS_TEST_DATABASE_URL;
  const server = base ? await serverPostgres(base, 4) : null;
  const store = server ? { db: server.store, close: () => server.close() } : await tempStore();
  let head = async (): Promise<string> => "";
  const queue = createFakeMergeQueue({ headOf: () => head() });
  const h = (harness = await mergeHarnessPg(store, { settings: { order: "queue" }, queue }));
  const item = await h.addItem("ENG-1");
  head = () => h.remoteHead(item.id);
  return { h, queue, item };
}

type Enter = ReturnType<HostMergeQueue["enter"]>;

/* Why: Lets a test step in around the call that adds the pull request to the queue. */
function around(h: MergeHarnessPg, step: (send: () => Enter) => Enter) {
  h.state.wrapHost = (host) => ({
    ...host,
    mergeQueue: {
      ...host.mergeQueue!,
      enter: (ready, call) => step(() => host.mergeQueue!.enter(ready, call)),
    },
  });
}

const mergeOf = (db: Db, id: string) => db.run((q) => mergeExecutionSteps(q, id));

/* Why: After this time a request that got lost can't change anything any more. */
const OVER_MS = 90_000;

type Death =
  | "before the request"
  | "after the request, before the answer"
  | "after the answer, before saving";
const deaths: Death[] = [
  "before the request",
  "after the request, before the answer",
  "after the answer, before saving",
];

async function died(h: MergeHarnessPg, item: HarnessItem, when: Death, since = OVER_MS) {
  const plane = dying(h.db, Infinity);
  const gone = Promise.withResolvers<"stopped">();
  const forEver = () => {
    gone.resolve("stopped");
    return new Promise<never>(() => {});
  };
  around(h, async (send) => {
    plane.stopNow();
    if (when === "before the request") return forEver();
    const answer = await send();
    return when === "after the answer, before saving" ? answer : forEver();
  });
  const pass = plane.orStopped(h.pass(item.id, undefined, plane.db));
  expect(await Promise.race([pass, gone.promise])).toBe("stopped");
  expect(await mergeOf(h.db, item.id)).toMatchObject({
    ...{ state: "working", starts: 1 },
    input: { head: item.accepted, number: item.pull, repository: "acme/app", queue: true },
  });
  h.clock.advance(since);
  h.state.wrapHost = (host) => host;
}

async function loopOf(h: MergeHarnessPg, item: HarnessItem) {
  const loop = new JobLoop(h.db, h.clock, { workerId: "other" });
  const now = () => h.clock.now();
  const kinds = deliveryKinds({ store: h.db, hostOf: h.hostOf(item.id), now });
  await registerExecutions(h.db, loop, h.clock, kinds, new AbortController().signal);
  while (await loop.tick());
}

const queued = { kind: "wait", githubQueue: { queued: true, position: 1 } };

describe("a control plane that dies around the call to GitHub's merge queue", () => {
  test.each(deaths)("%s: the merge lane sees whether it is in there", async (when) => {
    const { h, queue, item } = await open();
    await died(h, item, when);
    if (when === "before the request") {
      expect(await h.pass(item.id)).toEqual({ kind: "returned" });
      expect(await mergeOf(h.db, item.id)).toMatchObject({
        ...{ state: "done", number: 1 },
        result: { merged: false, outcome: "not_merged", looked: true },
      });
      await h.closeout(item.id);
    }
    expect(await h.pass(item.id)).toMatchObject(queued);
    expect(await h.pass(item.id)).toMatchObject(queued);
    expect(queue.enqueued).toEqual([{ pullRequestId: `PR_${item.pull}`, head: item.accepted }]);
    expect(h.lines.filter(({ body }) => body.startsWith("Added "))).toHaveLength(1);
    queue.merge(item.pull, "queue-merge-sha");
    expect(await h.pass(item.id)).toEqual({ kind: "merged" });
    expect(h.github.merged).toEqual([]);
  });

  test.each(deaths)("%s: the job loop of another one looks too", async (when) => {
    const { h, queue, item } = await open();
    await died(h, item, when);
    await loopOf(h, item);
    const entered = when !== "before the request";
    expect(await mergeOf(h.db, item.id)).toMatchObject({
      ...{ state: "done", starts: 2 },
      result: { merged: false, outcome: entered ? "queued" : "not_merged", looked: true },
    });
    expect(await h.pass(item.id)).toMatchObject(entered ? queued : { kind: "returned" });
    expect(queue.enqueued).toHaveLength(Number(entered));
  });

  test("nobody says that it isn't in there before the call is over", async () => {
    const { h, queue, item } = await open();
    await died(h, item, "before the request", DEFAULT_LEASE_MS + 1);
    await loopOf(h, item);
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "merge_outcome" });
    expect(await mergeOf(h.db, item.id)).toMatchObject({ state: "waiting", number: 1 });
    h.clock.advance(OVER_MS);
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect(queue.enqueued).toEqual([]);
  });

  test("the queue merged it meanwhile", async () => {
    const { h, queue, item } = await open();
    await died(h, item, "after the request, before the answer");
    queue.merge(item.pull, "queue-merge-sha");
    h.state.handMerged.set(item.pull, "queue-merge-sha");
    await loopOf(h, item);
    expect(await mergeOf(h.db, item.id)).toMatchObject({
      ...{ state: "done", number: 1 },
      result: { merged: true, commit: "queue-merge-sha", looked: true },
    });
    expect(await h.pass(item.id)).toEqual({ kind: "merged" });
  });

  test("the queue threw it out meanwhile, so Closeout looks at the commit again", async () => {
    const { h, queue, item } = await open();
    await died(h, item, "after the request, before the answer");
    queue.remove(item.pull, "FAILED_CHECKS");
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect((await getWorkItem(h.db, item.id))?.state).toBe("verifying");
  });

  test("the queue threw it out after another one looked, so the agent hears why", async () => {
    const { h, queue, item } = await open();
    await died(h, item, "after the request, before the answer");
    await loopOf(h, item);
    queue.remove(item.pull, "FAILED_CHECKS");
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    const resume = (await listJobs(h.db)).find((job) => job.queue === JOB_KIND.resume);
    expect(resume?.payload).toMatchObject({ reason: "ci" });
    await h.requeue(item.id);
    expect(await h.pass(item.id)).toMatchObject(queued);
    expect(queue.enqueued).toHaveLength(2);
  });

  test("another commit asks a person once and adds nothing", async () => {
    const { h, queue, item } = await open();
    await died(h, item, "before the request");
    h.state.pullHead = () => "d".repeat(40);
    expect(await h.pass(item.id)).toEqual({ kind: "asked" });
    expect(await mergeOf(h.db, item.id)).toMatchObject({ state: "unclear", number: 1 });
    expect(queue.enqueued).toEqual([]);
  });
});

describe("the call to GitHub's merge queue", () => {
  test("two control planes at once send one", async () => {
    const { h, queue, item } = await open();
    const gate = Promise.withResolvers<void>();
    around(h, async (send) => {
      await gate.promise;
      return send();
    });
    const first = h.pass(item.id);
    await waitFor(async () => (await mergeOf(h.db, item.id))?.state === "working");
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "merge_outcome" });
    gate.resolve();
    expect(await first).toMatchObject(queued);
    expect(queue.enqueued).toHaveLength(1);
    expect(await mergeOf(h.db, item.id)).toMatchObject({
      ...{ state: "done", number: 1 },
      result: { merged: false, outcome: "queued" },
    });
    expect(await mergeCallInFlight(h.db, item.id)).toBe(false);
  });

  test("an answer that got lost is read back, and a stop waits for it", async () => {
    const { h, queue, item } = await open();
    around(h, async (send) => {
      await send();
      return { known: false, reason: "merge queue request failed: reset" };
    });
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "merge_outcome" });
    const stop = { type: "stop", source: "dashboard", itemId: item.id } as const;
    const requestedAt = h.clock.now();
    expect((await applyWorkCommand(h.db, { ...stop, requestedAt })).deferred).toBe(true);
    expect((await getWorkItem(h.db, item.id))?.state).toBe("merge_queue");
    h.state.wrapHost = (host) => host;
    h.clock.advance(30_000);
    await loopOf(h, item);
    expect(await mergeOf(h.db, item.id)).toMatchObject({
      state: "done",
      result: { merged: false, outcome: "queued", looked: true },
    });
    expect(queue.enqueued).toHaveLength(1);
  });

  test("a stop waits until Paws has looked at least once, however long that takes", async () => {
    const { h, item } = await open();
    around(h, async (send) => {
      await send();
      return { known: false, reason: "merge queue request failed: reset" };
    });
    await h.pass(item.id);
    expect(await mergeOf(h.db, item.id)).toMatchObject({ state: "waiting", starts: 1 });
    h.clock.advance(10 * OVER_MS);
    const stop = { type: "stop", source: "dashboard", itemId: item.id } as const;
    const requestedAt = h.clock.now();
    expect((await applyWorkCommand(h.db, { ...stop, requestedAt })).deferred).toBe(true);
    expect((await getWorkItem(h.db, item.id))?.state).toBe("merge_queue");
  });

  test.each([
    ["doesn't answer", async () => ({ known: false, reason: "GitHub didn't answer." })],
    ["isn't there any more", null],
  ] satisfies [string, HostMergeQueue["read"] | null][])(
    "a queue that %s says nothing about a lost call: Paws looks again",
    async (_, read) => {
      const { h, queue, item } = await open();
      await died(h, item, "after the request, before the answer");
      h.state.wrapHost = ({ mergeQueue, ...host }) => ({
        ...host,
        ...(read ? { mergeQueue: { ...mergeQueue!, read } } : {}),
      });
      await loopOf(h, item);
      expect(await mergeOf(h.db, item.id)).toMatchObject({
        ...{ state: "waiting", errors: 0 },
        reason: "Waiting for the code host to show whether it merged.",
      });
      h.state.wrapHost = (host) => host;
      h.clock.advance(60_000);
      await loopOf(h, item);
      expect(await mergeOf(h.db, item.id)).toMatchObject({
        state: "done",
        result: { merged: false, outcome: "queued", looked: true },
      });
      expect(queue.enqueued).toHaveLength(1);
    },
  );

  test("a word that it is in there changes nothing while the call for it is open", async () => {
    const { h, item } = await open();
    await died(h, item, "before the request", DEFAULT_LEASE_MS + 1);
    const lost = (await mergeOf(h.db, item.id))!;
    const input = { ...lost.input, queue: true as const };
    expect(await h.db.transaction((q) => sawInHostQueueSteps(q, input, null, h.clock.now()))).toBe(
      false,
    );
    expect(await mergeOf(h.db, item.id)).toEqual(lost);
  });

  test("a refusal is known at once", async () => {
    const { h, queue, item } = await open();
    queue.refusal = "No room";
    expect(await h.pass(item.id)).toMatchObject({ kind: "failed" });
    expect(await mergeOf(h.db, item.id)).toMatchObject({
      ...{ state: "done" },
      result: { merged: false, outcome: "blocked" },
    });
  });

  test("rules that change between the risk and the call keep it out", async () => {
    const { h, queue, item } = await open();
    h.state.sameRiskRules = () => false;
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "policy", reread: true });
    expect(await mergeOf(h.db, item.id)).toBeNull();
    expect(queue.enqueued).toEqual([]);
  });

  test("it leaves the queue when a person has to approve the commit now", async () => {
    const { h, queue, item } = await open();
    expect(await h.pass(item.id)).toMatchObject(queued);
    h.state.risk = () => "missing";
    const payload = { itemId: item.id, githubQueue: { queued: true, position: 1 } };
    expect(await h.pass(item.id, payload)).toEqual({ kind: "asked" });
    expect(queue.isQueued(item.pull)).toBe(false);
    expect(h.state.riskAsked).toEqual([item.accepted]);
  });

  test("it leaves the queue when Closeout doesn't accept the commit any more", async () => {
    const { h, queue, item } = await open();
    expect(await h.pass(item.id)).toMatchObject(queued);
    await h.db.run((q) => q.exec(q.orm.update(q.t.workItem).set({ acceptedHead: null })));
    const payload = { itemId: item.id, githubQueue: { queued: true, position: 1 } };
    expect(await h.pass(item.id, payload)).toEqual({ kind: "returned" });
    expect(queue.isQueued(item.pull)).toBe(false);
    expect((await getWorkItem(h.db, item.id))?.state).toBe("verifying");
  });

  test.each([null, "b".repeat(40)])(
    "one whose sender died leaves the queue when Closeout accepts %p by now",
    async (accepted) => {
      const { h, queue, item } = await open();
      await died(h, item, "after the answer, before saving");
      await loopOf(h, item);
      expect(queue.isQueued(item.pull)).toBe(true);
      await h.db.run((q) => q.exec(q.orm.update(q.t.workItem).set({ acceptedHead: accepted })));
      expect(await h.pass(item.id)).toEqual({ kind: "returned" });
      expect(queue.isQueued(item.pull)).toBe(false);
    },
  );

  test.each(["linear", "dashboard"])("a stop from %s takes it out of the queue", async (source) => {
    const { h, queue, item } = await open();
    expect(await h.pass(item.id)).toMatchObject(queued);
    const loop = new JobLoop(h.db, h.clock, { workerId: "other" });
    loop.register(
      JOB_KIND.leaveMergeQueue,
      leaveQueueHandler(h.db, h.hostOf(item.id), () => h.clock.now()),
    );
    const requestedAt = h.clock.now();
    const stop = { type: "stop", source, itemId: item.id, requestedAt } as const;
    expect(await applyWorkCommand(h.db, stop, requestedAt)).toMatchObject({ applied: true });
    expect(queue.isQueued(item.pull)).toBe(true);
    while (await loop.tick());
    expect(queue.isQueued(item.pull)).toBe(false);
  });

  test.each([
    ["stays with the same commit", undefined, true],
    ["leaves with another commit", "fixed\n", false],
  ])("work that is back in the merge lane before that ran %s", async (_, fix, stays) => {
    const { h, queue, item } = await open();
    expect(await h.pass(item.id)).toMatchObject(queued);
    const work = (await getWorkItem(h.db, item.id))!;
    const now = h.clock.now();
    expect(await restart(h.db, work, { reason: "review", body: "Fix it", now })).not.toBeNull();
    await h.requeue(item.id, fix);
    const loop = new JobLoop(h.db, h.clock, { workerId: "other" });
    loop.register(
      JOB_KIND.leaveMergeQueue,
      leaveQueueHandler(h.db, h.hostOf(item.id), () => h.clock.now()),
    );
    while (await loop.tick());
    expect(queue.isQueued(item.pull)).toBe(stays);
  });

  test("one that the queue merged a moment ago counts as merged", async () => {
    const { h, queue, item } = await open();
    expect(await h.pass(item.id)).toMatchObject(queued);
    queue.merge(item.pull, "queue-merge-sha");
    h.state.risk = () => "missing";
    const payload = { itemId: item.id, githubQueue: { queued: true, position: 1 } };
    expect(await h.pass(item.id, payload)).toEqual({ kind: "merged" });
    expect(h.state.riskAsked).toEqual([]);
  });

  test("a commit that Closeout didn't accept never goes in", async () => {
    const { h, queue, item } = await open();
    await h.db.run((q) => q.exec(q.orm.update(q.t.workItem).set({ acceptedHead: "a".repeat(40) })));
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect(queue.enqueued).toEqual([]);
    expect((await getWorkItem(h.db, item.id))?.state).toBe("verifying");
  });
});

type Mode = "still in" | "no answer" | "an error" | "gone";

/* Why: The code host takes the wish to leave and says that the pull request is in there all the same. */
function holding(h: MergeHarnessPg, queue: ReturnType<typeof createFakeMergeQueue>) {
  const state = { mode: "still in" as Mode, asked: 0 };
  h.state.wrapHost = (host) => ({
    ...host,
    mergeQueue: {
      ...host.mergeQueue!,
      leave: async (change, call) => {
        state.asked += 1;
        if (state.mode === "gone") return host.mergeQueue!.leave(change, call);
        if (state.mode === "an error") throw new Error("socket hang up");
        if (state.mode === "no answer") return { known: false, reason: "GitHub didn't answer." };
        expect(queue.isQueued(change.number)).toBe(true);
        return { known: true, value: { state: "queued", position: 1 } };
      },
    },
  });
  return state;
}

const BROKEN_POLICY = {
  ...{ ok: false as const, message: "no probe", path: ".agents/closeout.yaml" },
  ...{ main: "a".repeat(40), commit: "b".repeat(40) },
};
const accept = (h: MergeHarnessPg, head: string | null) =>
  h.db.run((q) => q.exec(q.orm.update(q.t.workItem).set({ acceptedHead: head })));

type Way = {
  why: string;
  recovered?: true;
  change(h: MergeHarnessPg, item: HarnessItem): unknown;
  after: Record<string, unknown>;
  state?: WorkItemState;
};
const ways: Way[] = [
  {
    ...{ why: "a lost answer, and Closeout doesn't accept the commit any more", recovered: true },
    ...{ change: (h) => accept(h, null), after: { kind: "returned" }, state: "verifying" },
  },
  {
    ...{ why: "a lost answer, and Closeout accepts another commit", recovered: true },
    ...{ change: (h) => accept(h, "b".repeat(40)), after: { kind: "returned" } },
    state: "verifying",
  },
  {
    why: "a person has to approve the commit",
    change: (h) => void (h.state.risk = () => "missing"),
    after: { kind: "asked" },
  },
  {
    why: "Closeout doesn't accept the commit any more",
    ...{ change: (h) => accept(h, null), after: { kind: "returned" }, state: "verifying" },
  },
  {
    why: "the policy on main is unreadable",
    change: (h) => void (h.state.mainPolicy = BROKEN_POLICY),
    after: { kind: "wait", reason: "policy", githubQueue: { queued: false } },
  },
  {
    why: "main asks for more than Closeout checked",
    change: (h) => void (h.state.policyDigest = h.state.recheckDigest = "sha256:one-more-check"),
    ...{ after: { kind: "returned" }, state: "verifying" },
  },
  {
    why: "the merged settings file doesn't load",
    change: (h) => void (h.state.repositoryConfigError = async () => "bad indent"),
    after: { kind: "wait", waitReason: "repository_config", githubQueue: { queued: false } },
  },
  {
    why: "the merged policy doesn't load",
    change: (h) =>
      void (h.state.mergeResultPolicy = async () => ({ error: "bad", reference: "docs" })),
    ...{ after: { kind: "returned" }, state: "queued" },
  },
  {
    why: "a review asks for changes",
    change: (h, item) =>
      recordPullReview(h.db, {
        ...{ reviewId: 41, itemId: item.id, state: "changes_requested", pullNumber: item.pull },
        ...{ head: null, reviewer: "rev", body: "Rename it.", receivedAt: h.clock.now() },
      }),
    after: { kind: "wait", reason: "review" },
  },
  {
    why: "GitHub wants another review",
    change: (h, item) => void h.state.reviews.set(item.pull, "REVIEW_REQUIRED"),
    after: { kind: "wait", reason: "review" },
  },
  {
    why: "it waits for other work now",
    change: (h, item) => void h.state.blockedBy.set(item.id, ["ENG-9"]),
    after: { kind: "wait", reason: "dependencies" },
  },
  {
    why: "a person merges it now",
    change: async (h, item) => {
      const issue = (await getWorkItem(h.db, item.id))!.linearIssueId!;
      await h.db.transaction((q) => markPersonMergeSteps(q, issue, "example", h.clock.now()));
    },
    after: { kind: "wait", reason: "review" },
  },
];

async function handedOver(way: Way) {
  const { h, queue, item } = await open();
  if (way.recovered) {
    await died(h, item, "after the request, before the answer");
    await loopOf(h, item);
  } else expect(await h.pass(item.id)).toMatchObject(queued);
  const host = holding(h, queue);
  await way.change(h, item);
  return { h, queue, item, host };
}

const fresh = (item: HarnessItem) => ({ itemId: item.id, head: item.accepted, summary: "ok" });

describe("a pull request that GitHub's merge queue doesn't let go of", () => {
  test.each(ways)("$why", async (way) => {
    const { h, queue, item, host } = await handedOver(way);
    const said = h.lines.length;
    const pushed = h.published.length;
    const before = await getWorkItem(h.db, item.id);
    const modes: Mode[] = ["still in", "no answer", "an error", "still in"];
    for (const [round, mode] of modes.entries()) {
      host.mode = mode;
      /* Why: The third round is another control plane with a job that knows nothing of the queue. */
      const step = await h.pass(item.id, round === 2 ? fresh(item) : undefined);
      expect(step).toMatchObject({
        ...{ kind: "wait", reason: "leaving_queue", githubQueue: { queued: true } },
        message: expect.stringContaining(
          mode === "still in" ? "GitHub still has the pull request" : "GitHub doesn't say whether",
        ),
      });
      expect(host.asked).toBe(round + 1);
      expect((await mergeOf(h.db, item.id))?.result).not.toHaveProperty("seen");
      expect((await mergeOf(h.db, item.id))?.result).not.toHaveProperty("left");
    }
    expect(await getWorkItem(h.db, item.id)).toEqual(before);
    expect(h.lines).toHaveLength(said);
    expect(h.state.riskAsked).toEqual([]);
    expect(h.state.policyHolds).toEqual([]);
    expect(await findOpenQuestion(h.db, `ses-${item.id}`)).toBeNull();
    expect(h.published.length - pushed).toBeLessThanOrEqual(modes.length);
    expect(queue.isQueued(item.pull)).toBe(true);

    host.mode = "gone";
    expect(await h.pass(item.id)).toMatchObject(way.after);
    expect(queue.isQueued(item.pull)).toBe(false);
    if (way.state) expect((await getWorkItem(h.db, item.id))?.state).toBe(way.state);
    expect((await mergeOf(h.db, item.id))?.result).toMatchObject({ left: true });
    const jobs = await listJobs(h.db);
    expect(jobs.filter((job) => job.queue === JOB_KIND.leaveMergeQueue)).toEqual([]);
  });

  test.each(ways)("$why: GitHub merged it a moment before", async (way) => {
    const { h, queue, item, host } = await handedOver(way);
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "leaving_queue" });
    queue.merge(item.pull, "queue-merge-sha");
    host.mode = "gone";
    expect(await h.pass(item.id)).toEqual({ kind: "merged" });
    expect((await getConfirmedRemoteMerge(h.db, item.id))?.mergeSha).toBe("queue-merge-sha");
    expect(h.state.riskAsked).toEqual([]);
    expect(await findOpenQuestion(h.db, `ses-${item.id}`)).toBeNull();
  });

  test("feedback that comes while Paws hands it over takes it out first", async () => {
    const { h, queue, item } = await open();
    const host = holding(h, queue);
    const held = h.state.wrapHost;
    h.state.wrapHost = (real) => {
      const wrapped = held(real);
      const enter: HostMergeQueue["enter"] = async (ready, call) => {
        const answer = await real.mergeQueue!.enter(ready, call);
        await ways.find(({ why }) => why === "a review asks for changes")!.change(h, item);
        return answer;
      };
      return { ...wrapped, mergeQueue: { ...wrapped.mergeQueue!, enter } };
    };
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "leaving_queue" });
    host.mode = "gone";
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "review" });
    expect(queue.isQueued(item.pull)).toBe(false);
  });

  test("one that a person put in is taken out the same way", async () => {
    const { h, queue, item } = await open();
    queue.move(item.pull, 1);
    expect(await h.pass(item.id)).toMatchObject(queued);
    expect(queue.enqueued).toEqual([]);
    const host = holding(h, queue);
    h.state.risk = () => "missing";
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "leaving_queue" });
    expect(h.state.riskAsked).toEqual([]);
    host.mode = "gone";
    expect(await h.pass(item.id)).toEqual({ kind: "asked" });
    expect(queue.isQueued(item.pull)).toBe(false);
  });

  test("a commit that Closeout hasn't seen isn't pushed while the old one is in there", async () => {
    const { h, queue, item } = await open();
    expect(await h.pass(item.id)).toMatchObject(queued);
    const host = holding(h, queue);
    const candidate = { itemId: item.id, sha: "d".repeat(40), branch: `paws/${item.id}` };
    const recordedAt = h.clock.now();
    await h.db.transaction((q) =>
      recordItemCandidateSteps(q, { ...candidate, recordedAt }, { start: false }),
    );
    const pushed = h.published.length;
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "leaving_queue" });
    expect(h.published).toHaveLength(pushed);
    expect(host.asked).toBe(1);
  });

  test("a newer commit isn't pushed before the old one is out", async () => {
    const { h, queue, item } = await open();
    expect(await h.pass(item.id)).toMatchObject(queued);
    const host = holding(h, queue);
    const work = (await getWorkItem(h.db, item.id))!;
    const now = h.clock.now();
    expect(await restart(h.db, work, { reason: "review", body: "Fix it", now })).not.toBeNull();
    const head = await h.requeue(item.id, "fixed\n");
    const pushed = h.published.length;
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "leaving_queue" });
    expect(h.published).toHaveLength(pushed);
    expect(queue.enqueued).toHaveLength(1);
    host.mode = "gone";
    expect(await h.pass(item.id)).toMatchObject(queued);
    expect(queue.enqueued.at(-1)).toEqual({ pullRequestId: `PR_${item.pull}`, head });
    expect(await h.pass(item.id)).toMatchObject(queued);
  });

  test("the merge job keeps asking, and nobody is asked", async () => {
    const { h, queue, item, host } = await handedOver(ways[2]!);
    host.mode = "no answer";
    const loop = new JobLoop(h.db, h.clock, { workerId: "other" });
    const given = { ...fresh(item), githubQueue: { queued: true, position: 1 } };
    await enqueueJob(h.db, { queue: JOB_KIND.merge, payload: given, now: h.clock.now() });
    const parked: string[] = [];
    loop.register(JOB_KIND.merge, async (job) => {
      const step = await h.pass(item.id, job.payload as Record<string, unknown>);
      if (step.kind === "wait")
        parked.push(await parkMerge(h.db, job, h.clock.now(), step, mergeWaitActions));
    });
    const pauses: number[] = [];
    const wait = async () => (await h.db.run((q) => mergeWaitsSteps(q, [item.id]))).get(item.id);
    while (pauses.length < 15) {
      expect(await loop.tick()).not.toBeNull();
      const { reason, line, lookAt } = (await wait())!;
      expect(reason).toBe("leaving_queue");
      expect(line).toContain("GitHub doesn't say whether the pull request left its merge queue");
      pauses.push(lookAt! - h.clock.now());
      h.clock.advance(pauses.at(-1)! + (pauses.length === 14 ? 2 * 24 * 60 * 60_000 : 0));
    }
    expect(pauses).toEqual([10, 20, 40, 80, 160, ...Array(10).fill(300)].map((s) => s * 1000));
    expect(new Set(parked)).toEqual(new Set(["parked"]));
    expect(await findOpenQuestion(h.db, `ses-${item.id}`)).toBeNull();
    expect(queue.isQueued(item.pull)).toBe(true);
    host.mode = "gone";
    expect(await loop.tick()).not.toBeNull();
    expect(h.state.riskAsked).toEqual([item.accepted]);
  });

  const leavers: [string, (h: MergeHarnessPg, item: HarnessItem) => Promise<unknown>][] = [
    [
      "a stop",
      (h, { id: itemId }) => {
        const requestedAt = h.clock.now();
        const stop = { type: "stop", source: "linear", itemId, requestedAt } as const;
        return applyWorkCommand(h.db, stop, requestedAt);
      },
    ],
    [
      "a fresh start",
      async (h, { id }) =>
        restart(h.db, (await getWorkItem(h.db, id))!, {
          ...{ reason: "review", body: "Again", now: h.clock.now() },
        }),
    ],
    [
      "another Closeout",
      (h, { id }) => applyWorkItemEvent(h.db, id, "reverify_requested", { now: h.clock.now() }),
    ],
    [
      "a question",
      (h, { id }) => applyWorkItemEvent(h.db, id, "blocking_question", { now: h.clock.now() }),
    ],
  ];
  const left = leavers.flatMap(([why, leave]) => [
    { why, leave, who: "Paws" },
    { why, leave, who: "a person" },
  ]);
  test.each(left)(
    "behind $why, Paws asks until what $who put in is out",
    async ({ leave, who }) => {
      const { h, queue, item } = await open();
      if (who === "a person") queue.move(item.pull, 1);
      expect(await h.pass(item.id)).toMatchObject(queued);
      expect(await h.pass(item.id)).toMatchObject(queued);
      expect(queue.enqueued).toHaveLength(who === "Paws" ? 1 : 0);
      expect(await mergeOf(h.db, item.id)).toMatchObject({
        ...{ state: "done", number: 1 },
        input: { head: item.accepted, number: item.pull, repository: "acme/app", queue: true },
      });
      const host = holding(h, queue);
      await leave(h, item);
      const jobs = async () =>
        (await listJobs(h.db)).filter((job) => job.queue === JOB_KIND.leaveMergeQueue);
      expect(await jobs()).toHaveLength(1);
      const modes: Mode[] = ["still in", "no answer", "an error"];
      for (let round = 0; round < 25; round++) {
        host.mode = modes[round % modes.length]!;
        /* Why: Each round is another control plane. */
        const loop = new JobLoop(h.db, h.clock, { workerId: `plane-${round}` });
        const now = () => h.clock.now();
        loop.register(JOB_KIND.leaveMergeQueue, leaveQueueHandler(h.db, h.hostOf(item.id), now));
        if (round === 24) host.mode = "gone";
        expect(await loop.tick()).not.toBeNull();
        expect(host.asked).toBe(round + 1);
        const [job] = await jobs();
        expect(job?.status).toBe(round === 24 ? "done" : "pending");
        if (round === 24) break;
        const pause = job!.runAt - now();
        expect(pause).toBe(Math.min(10_000 * 2 ** round, 5 * 60_000));
        expect(await loop.tick()).toBeNull();
        h.clock.advance(pause);
      }
      expect(queue.isQueued(item.pull)).toBe(false);
      expect((await mergeOf(h.db, item.id))?.result).toMatchObject({ left: true });
    },
  );

  test("a merge behind a stop ends the job", async () => {
    const { h, queue, item } = await open();
    expect(await h.pass(item.id)).toMatchObject(queued);
    await leavers[0]![1](h, item);
    queue.merge(item.pull, "queue-merge-sha");
    const loop = new JobLoop(h.db, h.clock, { workerId: "other" });
    const now = () => h.clock.now();
    loop.register(JOB_KIND.leaveMergeQueue, leaveQueueHandler(h.db, h.hostOf(item.id), now));
    expect(await loop.tick()).not.toBeNull();
    h.clock.advance(24 * 60 * 60_000);
    expect(await loop.tick()).toBeNull();
  });

  const drain = async (h: MergeHarnessPg, item: HarnessItem) => {
    const loop = new JobLoop(h.db, h.clock, { workerId: "other" });
    const now = () => h.clock.now();
    loop.register(JOB_KIND.leaveMergeQueue, leaveQueueHandler(h.db, h.hostOf(item.id), now));
    while (await loop.tick());
  };

  test("a stop during the look that finds it there takes it out", async () => {
    const { h, queue, item } = await open();
    queue.move(item.pull, 1);
    h.state.wrapHost = (host) => ({
      ...host,
      mergeQueue: {
        ...host.mergeQueue!,
        read: async (change, call) => {
          const answer = await host.mergeQueue!.read(change, call);
          if ((await getWorkItem(h.db, item.id))?.state === "merge_queue")
            await leavers[0]![1](h, item);
          return answer;
        },
      },
    });
    await h.pass(item.id);
    expect((await getWorkItem(h.db, item.id))?.state).not.toBe("merge_queue");
    h.state.wrapHost = (host) => host;
    await drain(h, item);
    expect(queue.isQueued(item.pull)).toBe(false);
  });

  test("a stop leaves other pull requests in there", async () => {
    const { h, queue, item } = await open();
    const other = await h.addItem("ENG-2");
    queue.move(other.pull, 1);
    queue.move(item.pull, 2);
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", githubQueue: { queued: true } });
    await leavers[0]![1](h, item);
    await drain(h, item);
    expect(queue.isQueued(item.pull)).toBe(false);
    expect(queue.isQueued(other.pull)).toBe(true);
  });

  const noQueue = (h: MergeHarnessPg) => {
    h.state.wrapHost = ({ mergeQueue: _, ...host }) => host;
  };

  test.each(["Paws", "a person"])(
    "a code host that has no merge queue any more doesn't say that what %s put in is out",
    async (who) => {
      const { h, queue, item } = await open();
      if (who === "a person") queue.move(item.pull, 1);
      expect(await h.pass(item.id)).toMatchObject(queued);
      noQueue(h);
      h.state.risk = () => "missing";
      expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "leaving_queue" });
      expect(h.state.riskAsked).toEqual([]);
      await leavers[0]![1](h, item);
      const leaving = async () =>
        (await listJobs(h.db)).find((job) => job.queue === JOB_KIND.leaveMergeQueue)!;
      for (let round = 0; round < 3; round++) {
        await drain(h, item);
        expect(await leaving()).toMatchObject({ status: "pending" });
        expect((await mergeOf(h.db, item.id))?.result).not.toHaveProperty("left");
        h.clock.advance((await leaving()).runAt - h.clock.now());
      }
      h.state.wrapHost = (host) => host;
      await drain(h, item);
      expect(queue.isQueued(item.pull)).toBe(false);
      expect(await leaving()).toMatchObject({ status: "done" });
    },
  );

  test.each(["Paws", "a person"])(
    "nothing merges what %s put in before the code host says that it is out",
    async (who) => {
      const { h, queue, item } = await open();
      if (who === "a person") queue.move(item.pull, 1);
      expect(await h.pass(item.id)).toMatchObject(queued);
      noQueue(h);
      queue.branches.delete("main");
      for (const given of [undefined, fresh(item)])
        expect(await h.pass(item.id, given)).toMatchObject({
          ...{ kind: "wait", githubQueue: { queued: true } },
          message: "Could not read the GitHub merge queue.",
        });
      const { result } = (await mergeOf(h.db, item.id))!;
      expect(result).toMatchObject({ merged: false, outcome: "queued" });
      expect(result).not.toHaveProperty("left");
      expect(h.github.merged).toEqual([]);
      h.state.wrapHost = (host) => host;
      const change = { work: item.id, repository: "acme/app", number: item.pull };
      await leaveHostQueue(h.db, h.hostOf(item.id), change);
      expect(await h.pass(item.id, fresh(item))).toEqual({ kind: "merged" });
      expect(h.github.merged).toHaveLength(1);
    },
  );

  /* Why: Nobody could see how the call ended until a person's stop ended the look. */
  async function givenUp() {
    const { h, queue, item } = await open();
    await died(h, item, "after the request, before the answer");
    const read = h.state.wrapHost;
    h.state.wrapHost = (host) => ({
      ...host,
      changes: { ...host.changes, read: async () => ({ state: "unavailable", message: "down" }) },
    });
    expect(await leavers[0]![1](h, item)).toMatchObject({ deferred: true });
    await loopOf(h, item);
    h.clock.advance(60_000);
    expect(await leavers[0]![1](h, item)).toMatchObject({ applied: true });
    expect(await mergeOf(h.db, item.id)).toMatchObject({ state: "unclear" });
    h.state.wrapHost = read;
    return { h, queue, item };
  }

  test("a stop that ends the look for a lost call takes it out later", async () => {
    const { h, queue, item } = await givenUp();
    expect(queue.isQueued(item.pull)).toBe(true);
    await drain(h, item);
    expect(queue.isQueued(item.pull)).toBe(false);
    expect((await mergeOf(h.db, item.id))?.result).toMatchObject({ left: true });
  });

  test("nothing merges behind a lost call before the code host says that it is out", async () => {
    const { h, queue, item } = await open();
    await died(h, item, "after the request, before the answer");
    const { id } = (await mergeOf(h.db, item.id))!;
    await h.db.transaction((q) => cancelExecutionSteps(q, id, "Gone.", h.clock.now()));
    expect(await h.pass(item.id)).toEqual({ kind: "asked" });
    await leavers[2]![1](h, item);
    await h.closeout(item.id);
    noQueue(h);
    queue.branches.delete("main");
    expect(await h.pass(item.id, fresh(item))).toMatchObject({ kind: "wait" });
    expect(h.github.merged).toEqual([]);
    h.state.wrapHost = (host) => host;
    queue.remove(item.pull, "MANUAL", "maintainer");
    expect(await h.pass(item.id, fresh(item))).toEqual({ kind: "merged" });
  });

  /* Why: The code host said that the pull request is in there, and the answer reaches Paws much later. */
  async function lateAnswer(h: MergeHarnessPg, item: HarnessItem) {
    const read = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.state.wrapHost = (host) => ({
      ...host,
      mergeQueue: {
        ...host.mergeQueue!,
        read: async (change, call) => {
          const answer = await host.mergeQueue!.read(change, call);
          read.resolve();
          await release.promise;
          return answer;
        },
      },
    });
    const late = h.pass(item.id);
    await read.promise;
    h.state.wrapHost = (host) => host;
    return () => (release.resolve(), late);
  }

  test("a late answer doesn't hide a merge whose control plane died, so a stop waits", async () => {
    const { h, queue, item } = await open();
    queue.move(item.pull, 1);
    const answer = await lateAnswer(h, item);
    queue.remove(item.pull, "MANUAL", "maintainer");
    queue.branches.delete("main");
    const gone = Promise.withResolvers<"stopped">();
    const once = (name: "run" | "transaction") => async (how: Parameters<Db["run"]>[0]) => {
      const came = await h.db[name](how);
      if (!(await mergeOf(h.db, item.id))?.result?.merged) return came;
      gone.resolve("stopped");
      return new Promise<never>(() => {});
    };
    const calls = { run: once("run"), transaction: once("transaction") };
    const plane = new Proxy(h.db, {
      get: (db, name) => Reflect.get(name in calls ? calls : db, name),
    });
    expect(await Promise.race([h.pass(item.id, undefined, plane), gone.promise])).toBe("stopped");
    const merge = await mergeOf(h.db, item.id);
    expect(await answer()).toMatchObject({ kind: "wait", reason: "merge_outcome" });
    expect(await mergeOf(h.db, item.id)).toEqual(merge);
    expect(await getConfirmedRemoteMerge(h.db, item.id)).toBeNull();
    expect(await leavers[0]![1](h, item)).toMatchObject({ applied: false, deferred: true });
    expect((await getWorkItem(h.db, item.id))?.state).toBe("merge_queue");
    expect(h.lines.filter(({ body }) => body.startsWith("Added "))).toEqual([]);
    expect(await h.pass(item.id)).toEqual({ kind: "merged" });
    expect(h.github.merged).toHaveLength(1);
  });

  test.each(["Paws", "a person"])(
    "a late answer doesn't bring back what %s put in and a stop took out",
    async (who) => {
      const { h, queue, item } = await open();
      if (who === "a person") queue.move(item.pull, 1);
      expect(await h.pass(item.id)).toMatchObject(queued);
      const answer = await lateAnswer(h, item);
      await leavers[0]![1](h, item);
      await drain(h, item);
      const merge = await mergeOf(h.db, item.id);
      expect(merge?.result).toMatchObject({ left: true });
      expect(await answer()).toEqual({ kind: "obsolete" });
      expect(await mergeOf(h.db, item.id)).toEqual(merge);
      const jobs = await listJobs(h.db);
      expect(
        jobs.flatMap((job) => (job.queue === JOB_KIND.leaveMergeQueue ? job.status : [])),
      ).toEqual(["done"]);
    },
  );

  test.each(leavers.slice(0, 3))(
    "a late first answer behind %s still takes it out",
    async (_, leave) => {
      const { h, queue, item } = await open();
      queue.move(item.pull, 1);
      const answer = await lateAnswer(h, item);
      await leave(h, item);
      await answer();
      await drain(h, item);
      expect(queue.isQueued(item.pull)).toBe(false);
    },
  );

  test("a late word that it is out doesn't ask the person again about the same lost call", async () => {
    const { h, queue, item } = await open();
    await died(h, item, "after the request, before the answer");
    const { id } = (await mergeOf(h.db, item.id))!;
    await h.db.transaction((q) => cancelExecutionSteps(q, id, "Gone.", h.clock.now()));
    const out = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.state.wrapHost = (host) => ({
      ...host,
      mergeQueue: {
        ...host.mergeQueue!,
        leave: async (change, call) => {
          const answer = await host.mergeQueue!.leave(change, call);
          out.resolve();
          await release.promise;
          return answer;
        },
      },
    });
    const change = { work: item.id, repository: "acme/app", number: item.pull };
    const late = leaveHostQueue(h.db, h.hostOf(item.id), change);
    await out.promise;
    h.state.wrapHost = (host) => host;
    expect(await h.pass(item.id)).toEqual({ kind: "asked" });
    release.resolve();
    expect(await late).toMatchObject({ state: "removed" });
    expect((await mergeOf(h.db, item.id))?.result).toMatchObject({ seen: true, left: true });
    await leavers[2]![1](h, item);
    await h.closeout(item.id);
    expect(await h.pass(item.id, fresh(item))).toMatchObject(queued);
    expect(queue.enqueued).toHaveLength(2);
  });

  test("one that a person puts in again after it left counts again", async () => {
    const { h, queue, item } = await open();
    expect(await h.pass(item.id)).toMatchObject(queued);
    await leavers[2]![1](h, item);
    await drain(h, item);
    await h.closeout(item.id);
    queue.move(item.pull, 1);
    expect(await h.pass(item.id)).toMatchObject(queued);
    expect((await mergeOf(h.db, item.id))?.result).toEqual({
      ...{ merged: false, outcome: "queued", looked: true },
    });
    await leavers[0]![1](h, item);
    await drain(h, item);
    expect(queue.isQueued(item.pull)).toBe(false);
  });

  test("a code host that never had a merge queue holds nothing up", async () => {
    const { h, item } = await open();
    noQueue(h);
    const change = { work: item.id, repository: "acme/app", number: item.pull };
    expect(await leaveHostQueue(h.db, h.hostOf(item.id), change)).toEqual({ state: "not_queued" });
    await leavers[0]![1](h, item);
    const jobs = await listJobs(h.db);
    expect(jobs.filter((job) => job.queue === JOB_KIND.leaveMergeQueue)).toEqual([]);
  });
});
