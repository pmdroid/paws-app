import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_LEASE_MS, JOB_KIND } from "../src/core";
import {
  applyWorkCommand,
  getWorkItem,
  JobLoop,
  mergeCallInFlight,
  mergeExecutionSteps,
  restart,
  type Db,
} from "../src/db";
import { registerExecutions } from "../src/executions";
import { deliveryKinds } from "../src/loop";
import { leaveQueueHandler } from "../src/merge";
import type { HostMergeQueue } from "../src/plugins";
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
