import { afterEach, describe, expect, test } from "bun:test";
import { JOB_KIND } from "../src/core";
import {
  applyWorkCommand,
  applyWorkItemEvent,
  bindWorkItemRepository,
  getConfirmedRemoteMerge,
  getWorkItem,
  JobLoop,
  listJobs,
} from "../src/db";
import { pullFactsFor } from "../src/dashboard/src/live/pull-facts";
import { sweepHandMerges } from "../src/loop/hand-merges";
import { leaveQueueHandler } from "../src/merge";
import type { HostMergeQueue } from "../src/plugins";
import { BEFORE_MERGE, WHOLE, withFlow } from "./flow-run";
import { createFakeMergeQueue, mergeHarnessPg, type MergeHarnessPg } from "./merge/advance-harness";
import { serverPostgres, tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

let harness: MergeHarnessPg | undefined;
afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

async function open(settings: { mainMoved?: "closeout" | "ci" } = {}, branches = ["main"]) {
  const base = process.env.PAWS_TEST_DATABASE_URL;
  const server = base ? await serverPostgres(base, 4) : null;
  const store = server ? { db: server.store, close: () => server.close() } : await tempStore();
  let head = async (): Promise<string> => "";
  const queue = createFakeMergeQueue({ headOf: () => head(), branches });
  const h = (harness = await mergeHarnessPg(store, {
    settings: { order: "queue", ...settings },
    queue,
  }));
  const item = await h.addItem("ENG-1");
  head = () => h.remoteHead(item.id);
  return {
    ...{ h, queue, item },
    state: async () => (await getWorkItem(h.db, item.id))?.state,
    merged: async () => (await getConfirmedRemoteMerge(h.db, item.id))?.mergeSha ?? null,
    stop: (source: "dashboard" | "linear") =>
      applyWorkCommand(h.db, {
        ...{ type: "stop", source, itemId: item.id },
        requestedAt: h.clock.now(),
      }),
    leave: async () => {
      const loop = new JobLoop(h.db, h.clock, { workerId: "other" });
      const now = () => h.clock.now();
      loop.register(JOB_KIND.leaveMergeQueue, leaveQueueHandler(h.db, h.hostOf(item.id), now));
      while (await loop.tick());
    },
  };
}

const queued = { kind: "wait", githubQueue: { queued: true } };
const SHA = "queue-merge-sha";

describe("main asks for more than Closeout checked", () => {
  const stricter = ({ state }: MergeHarnessPg) =>
    void (state.policyDigest = state.recheckDigest = "sha256:one-more-required-check");

  test.each([
    ["Paws' own lane", []],
    ["GitHub's merge queue", ["main"]],
  ])("the commit never goes into %s", async (_, branches) => {
    const { h, queue, item, state } = await open({ mainMoved: "ci" }, branches);
    stricter(h);
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect(await state()).toBe("verifying");
    expect(queue.enqueued).toEqual([]);
    expect(h.github.merged).toEqual([]);
  });

  test("a commit that is in GitHub's merge queue comes out again", async () => {
    const { h, queue, item, state } = await open({ mainMoved: "ci" });
    expect(await h.pass(item.id)).toMatchObject(queued);
    stricter(h);
    expect(await h.pass(item.id)).toEqual({ kind: "returned" });
    expect(queue.isQueued(item.pull)).toBe(false);
    expect(await state()).toBe("verifying");
  });
});

test("what GitHub's merge queue merged is saved with the commit it became", async () => {
  const { h, queue, item, merged } = await open();
  expect(await h.pass(item.id)).toMatchObject(queued);
  expect(await merged()).toBeNull();
  queue.merge(item.pull, SHA);
  expect(await h.pass(item.id)).toEqual({ kind: "merged" });
  expect(await merged()).toBe(SHA);
});

describe("GitHub merges although a person stops the work", () => {
  test.each([
    ["dashboard", "cancelled", SHA],
    /* Why: The sweep for hand merges finishes paused work, and it passes over work with a saved merge. */
    ["linear", "paused", null],
  ] as const)("the stop from %s comes during the look that says so", async (source, as, saved) => {
    const { h, queue, item, state, merged, stop, leave } = await open();
    expect(await h.pass(item.id)).toMatchObject(queued);
    let stopped = false;
    h.state.wrapHost = (host) => ({
      ...host,
      mergeQueue: {
        ...host.mergeQueue!,
        read: async (...given: Parameters<HostMergeQueue["read"]>) => {
          if (stopped) return host.mergeQueue!.read(...given);
          stopped = true;
          queue.merge(item.pull, SHA);
          const answer = await host.mergeQueue!.read(...given);
          expect(await stop(source)).toMatchObject({ applied: true });
          return answer;
        },
      },
    });
    await h.pass(item.id);
    expect(stopped).toBe(true);
    expect(await merged()).toBe(saved);
    await leave();
    expect(await state()).toBe(as);
    expect(await merged()).toBe(saved);
  });

  test("it merged before Paws took the pull request out, and the dashboard shows that", async () => {
    const { h, queue, item, state, merged, stop, leave } = await open();
    expect(await h.pass(item.id)).toMatchObject(queued);
    expect(await stop("dashboard")).toMatchObject({ applied: true });
    queue.merge(item.pull, SHA);
    await leave();
    expect(await merged()).toBe(SHA);
    expect(await state()).toBe("cancelled");
    const record = (await getWorkItem(h.db, item.id))!;
    const facts = await pullFactsFor(h.db, [record], undefined);
    expect(facts.get(item.id)).toMatchObject({ state: "merged", mergeSha: SHA });
  });

  /* Why: The sweep passes over work with a saved merge, so one that is saved too early would leave the work paused. */
  test("paused work is left to the sweep for hand merges, which finishes it", async () => {
    const { h, queue, item, state, merged, stop, leave } = await open();
    expect(await h.pass(item.id)).toMatchObject(queued);
    expect(await stop("linear")).toMatchObject({ applied: true });
    expect(await state()).toBe("paused");
    queue.merge(item.pull, SHA);
    await leave();
    expect(await merged()).toBeNull();
    const pull = { repositoryOwner: "acme", repositoryName: "app", pullNumber: item.pull };
    const entered = await sweepHandMerges({
      ...{ store: h.db, now: () => h.clock.now(), journal: () => {} },
      read: async () => ({ ...pull, pullUrl: null, mergeSha: SHA }),
      state: { after: null, journaled: new Map() },
    });
    expect(entered).toEqual([item.id]);
    expect(await merged()).toBe(SHA);
  });
});

describe("a person queues the pull request, and the work stops before Paws looks", () => {
  const bound = async () => {
    const world = await open();
    await bindWorkItemRepository(world.h.db, world.item.id, {
      ...{ owner: "acme", repo: "app", remoteUrl: "https://github.com/acme/app.git" },
    });
    const jobs = async () =>
      (await listJobs(world.h.db)).filter((job) => job.queue === JOB_KIND.leaveMergeQueue);
    return { ...world, jobs };
  };

  test.each([
    ["dashboard", "cancelled"],
    ["linear", "paused"],
  ] as const)("a stop from %s takes it out", async (source, as) => {
    const { queue, item, state, merged, stop, leave } = await bound();
    queue.move(item.pull, 1);
    expect(await stop(source)).toMatchObject({ applied: true });
    await leave();
    expect(queue.isQueued(item.pull)).toBe(false);
    expect(await state()).toBe(as);
    expect(await merged()).toBeNull();
  });

  test("so does a stop of work that Paws is still checking", async () => {
    const { h, queue, item, state, stop, leave } = await bound();
    await applyWorkItemEvent(h.db, item.id, "reverify_requested", { now: h.clock.now() });
    expect(await state()).toBe("verifying");
    await leave();
    queue.move(item.pull, 1);
    expect(await stop("dashboard")).toMatchObject({ applied: true });
    await leave();
    expect(queue.isQueued(item.pull)).toBe(false);
  });

  test("work that goes back to its checks takes it out too", async () => {
    const { h, queue, item, leave } = await bound();
    queue.move(item.pull, 1);
    await applyWorkItemEvent(h.db, item.id, "reverify_requested", { now: h.clock.now() });
    await leave();
    expect(queue.isQueued(item.pull)).toBe(false);
  });

  test("GitHub merged it first, and the stopped work shows that", async () => {
    const { h, queue, item, state, merged, stop, leave } = await bound();
    queue.merge(item.pull, SHA);
    expect(await stop("dashboard")).toMatchObject({ applied: true });
    await leave();
    expect(await merged()).toBe(SHA);
    expect(await state()).toBe("cancelled");
    expect((await getConfirmedRemoteMerge(h.db, item.id))?.pullUrl).toEndWith(`/pull/${item.pull}`);
  });

  test("one that isn't in the queue stays as it is, and Paws asks once", async () => {
    const { h, queue, item, stop, leave, jobs } = await bound();
    expect(await stop("dashboard")).toMatchObject({ applied: true });
    expect(await jobs()).toMatchObject([{ status: "pending" }]);
    await leave();
    expect((await jobs()).filter((job) => job.status === "pending")).toEqual([]);
    expect(queue.isQueued(item.pull)).toBe(false);
    expect(h.github.merged).toEqual([]);
  });

  test("work that merged, and work without a pull request, asks nothing", async () => {
    const { h, state, stop, jobs } = await bound();
    await h.db.run((q) => q.exec(q.orm.delete(q.t.itemPullRequest)));
    expect(await stop("linear")).toMatchObject({ applied: true });
    expect(await state()).toBe("paused");
    expect(await jobs()).toEqual([]);

    await harness?.cleanup();
    const second = await bound();
    expect(await second.h.pass(second.item.id)).toMatchObject(queued);
    second.queue.merge(second.item.pull, SHA);
    expect(await second.h.pass(second.item.id)).toEqual({ kind: "merged" });
    expect(await second.jobs()).toEqual([]);
  });
});

describe("a workflow that doesn't let the merge go on any more", () => {
  test.each([
    ["a question before the pull request and one before the merge", WHOLE, ["ok", "land"]],
    ["only a question before the merge", BEFORE_MERGE, ["land"]],
  ])("%s: the pull request leaves GitHub's merge queue", async (_, text, asks) => {
    const { h, queue, item } = await open();
    const flow = await withFlow(h, item.id, text);
    await flow.settle();
    for (const step of asks) {
      if (step === "land") await flow.publish(item.accepted);
      await flow.settle();
      await flow.answer(step, "go");
    }
    expect(await h.pass(item.id)).toMatchObject(queued);
    await seed(h.db, (q) =>
      q.orm.update(q.t.workflowRun).set({ closed: "stopped", state: "stopped" }),
    );
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "flow" });
    expect(queue.isQueued(item.pull)).toBe(false);
  });
});

describe("a merge job that doesn't know of GitHub's merge queue", () => {
  test.each([
    ["a failed check", "FAILED_CHECKS", "returned"],
    ["a person", "MANUAL", "asked"],
  ] as const)("hears that %s took the pull request out", async (_, reason, kind) => {
    const { h, queue, item } = await open();
    expect(await h.pass(item.id)).toMatchObject(queued);
    queue.remove(item.pull, reason, "maintainer");
    const fresh = { itemId: item.id, head: item.accepted, summary: "Closeout accepted." };
    expect((await h.pass(item.id, fresh)).kind).toBe(kind);
    expect(queue.enqueued).toHaveLength(1);
    const resumed = (await listJobs(h.db)).filter((job) => job.queue === JOB_KIND.resume);
    expect(resumed).toHaveLength(Number(kind === "returned"));
  });
});
