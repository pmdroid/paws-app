import { afterEach, describe, expect, test } from "bun:test";
import { JOB_KIND } from "../src/core";
import {
  claimNextJob,
  enqueueJob,
  getWorkItem,
  listJobs,
  listMergeQueues,
  mergeWaitsSteps,
  pendingPullCiFailures,
} from "../src/db";
import { flowStays, parkMerge } from "../src/merge";
import { BEFORE_MERGE, BEFORE_PULL, WHOLE, withFlow } from "./flow-run";
import {
  CLOSEOUT_DIGEST,
  CLOSEOUT_RECHECK_DIGEST,
  createFakeMergeQueue,
  failingTest,
  mergeHarnessPg,
} from "./merge/advance-harness";
import { addedThroughMcp } from "./mcp-origin";
import { serverPostgres, tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const ends: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0)) await end();
});

type Options = Parameters<typeof mergeHarnessPg>[1] & { connections?: number };
async function open({ connections = 1, ...options }: Options = {}) {
  const base = process.env.PAWS_TEST_DATABASE_URL;
  const server = base && connections > 1 ? await serverPostgres(base, connections) : null;
  const h = await mergeHarnessPg(
    server ? { db: server.store, close: () => server.close() } : await tempStore(),
    options,
  );
  ends.push(() => h.cleanup());
  return h;
}

test("no pull request before the yes, and then the merge of exactly this commit", async () => {
  const h = await open();
  const item = await h.addItem("ENG-1");
  const flow = await withFlow(h, "ENG-1", BEFORE_PULL);
  expect(await h.pass("ENG-1")).toMatchObject({
    ...{ kind: "wait", reason: "flow", head: item.accepted, queued: true },
    flow: { at: "pull", head: item.accepted },
  });
  expect(h.published).toEqual([]);
  expect(await flow.states()).toMatchObject({ closeout: "done", ok: "asking", pr: "open" });
  expect(await h.pass("ENG-1")).toMatchObject({
    reason: "flow",
    message: expect.stringContaining("Waiting for a person to decide"),
  });
  expect(h.published).toEqual([]);
  expect(await flow.answer("ok", "go")).toEqual({ kind: "saved" });
  await flow.publish(item.accepted);
  await flow.settle();
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([item.accepted]);
});

test("a pull request that waits for a person doesn't hold up the others", async () => {
  const h = await open({ settings: { order: "queue" } });
  const first = await h.addItem("ENG-1");
  const second = await h.addItem("ENG-2");
  const flow = await withFlow(h, "ENG-1", BEFORE_MERGE);
  await flow.publish(first.accepted);
  expect(await flow.states()).toMatchObject({ pr: "done", land: "asking", merge: "open" });
  expect(await h.pass("ENG-1")).toMatchObject({ reason: "flow", flow: { at: "merge" } });
  expect(await listMergeQueues(h.db)).toEqual([]);
  expect(await h.pass("ENG-2")).toEqual({ kind: "merged" });
  expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([second.accepted]);
  expect((await getWorkItem(h.db, "ENG-1"))!.state).toBe("merge_queue");
});

describe("while a person thinks about an open pull request", () => {
  async function thinks() {
    const h = await open();
    const { accepted } = await h.addItem("ENG-1");
    const flow = await withFlow(h, "ENG-1", BEFORE_MERGE);
    await flow.publish(accepted);
    expect(await flow.states()).toMatchObject({ land: "asking" });
    return { h, accepted, flow };
  }

  test("a red CI goes to the agent", async () => {
    const { h, accepted } = await thinks();
    h.state.ci = () => failingTest();
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "flow" });
    expect(await pendingPullCiFailures(h.db, "ENG-1")).toMatchObject([{ head: accepted }]);
  });

  test("a conflict goes to the agent and closes the question", async () => {
    const { h, flow } = await thinks();
    h.state.mergeState = "dirty";
    expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
    expect(await flow.states()).toMatchObject({ land: "open", merge: "open" });
    expect(h.github.merged).toEqual([]);
  });
});

test("a rebase that Closeout has to look at asks again", async () => {
  const h = await open({ settings: { mainMoved: "closeout" } });
  const item = await h.addItem("ENG-1");
  const flow = await withFlow(h, "ENG-1", BEFORE_MERGE);
  await flow.publish(item.accepted);
  await flow.settle();
  await flow.answer("land", "go");
  await h.moveMain("side.txt", "side\n");
  expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
  const rebased = await h.closeout("ENG-1");
  expect(rebased).not.toBe(item.accepted);
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "flow" });
  await flow.settle();
  await flow.publish(rebased);
  expect(await flow.states()).toMatchObject({ pr: "done", land: "asking" });
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "flow" });
  expect(h.github.merged).toEqual([]);
  await flow.answer("land", "go");
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([rebased]);
});

test("main that moves while a person thinks rebases nothing, and their yes covers Paws' own rebase", async () => {
  const h = await open({ settings: { mainMoved: "ci" } });
  const item = await h.addItem("ENG-1");
  const flow = await withFlow(h, "ENG-1", BEFORE_MERGE);
  await flow.publish(item.accepted);
  await flow.settle();
  await h.moveMain("side.txt", "side\n");
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "flow" });
  expect(await h.remoteHead("ENG-1")).toBe(item.accepted);
  await flow.answer("land", "go");
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
  const rebased = await h.remoteHead("ENG-1");
  expect(rebased).not.toBe(item.accepted);
  expect(await flow.states()).toMatchObject({ pr: "done", land: "done", merge: "running" });
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([rebased]);
});

const STORED = { settings: { mainMoved: "ci" }, mirror: true, storedCandidates: true } as const;

describe("a rebase of work that came from outside asks for exactly the new commit, and then it merges", () => {
  test.each([
    ["before the pull request", BEFORE_PULL, ["ok"]],
    ["before the merge", BEFORE_MERGE, ["land"]],
    ["at both places", WHOLE, ["ok", "land"]],
  ])("%s", async (_, text, asks) => {
    const h = await open(STORED);
    const item = await h.addItem("ENG-1");
    await addedThroughMcp(h.db);
    const flow = await withFlow(h, "ENG-1", text);
    const yes = async (head: string) => {
      await flow.settle();
      await flow.publish(head);
      for (const step of asks) {
        expect(await flow.states()).toMatchObject({ [step]: "asking", merge: "open" });
        expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "flow" });
        await flow.answer(step, "go");
      }
    };
    await yes(item.accepted);
    await h.moveMain("side.txt", "side\n");
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
    const rebased = await h.remoteHead("ENG-1");
    expect(rebased).not.toBe(item.accepted);
    expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "flow", head: rebased });
    await yes(rebased);
    expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
    expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([rebased]);
  });
});

test("a rebase that a crash left without its record goes to Closeout, and doesn't wait for a yes for ever", async () => {
  const h = await open(STORED);
  const item = await h.addItem("ENG-1");
  const flow = await withFlow(h, "ENG-1", BEFORE_MERGE);
  await flow.publish(item.accepted);
  await flow.settle();
  await flow.answer("land", "go");
  await h.moveMain("side.txt", "side\n");
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
  await seed(h.db, (q) => q.orm.delete(q.t.mergeCarriedAccept));
  expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
  expect((await getWorkItem(h.db, "ENG-1"))!.state).toBe("verifying");
  const rebased = await h.closeout("ENG-1");
  await flow.settle();
  await flow.publish(rebased);
  expect(await flow.states()).toMatchObject({ pr: "done", land: "asking" });
  expect(h.github.merged).toEqual([]);
});

test("a yes stays when Closeout looks again at Paws' own rebase of the same change", async () => {
  const h = await open(STORED);
  const item = await h.addItem("ENG-1");
  const flow = await withFlow(h, "ENG-1", WHOLE);
  await flow.publish(item.accepted);
  await flow.settle();
  await flow.answer("ok", "go");
  await flow.answer("land", "go");
  await h.moveMain("side.txt", "side\n");
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "ci" });
  h.state.recheckDigest = h.state.policyDigest = "sha256:stricter";
  expect(await h.pass("ENG-1")).toEqual({ kind: "returned" });
  expect(await flow.states()).toMatchObject({ closeout: "running", ok: "done", merge: "open" });
  const rebased = await h.closeout("ENG-1");
  h.state.policyDigest = CLOSEOUT_DIGEST;
  h.state.recheckDigest = CLOSEOUT_RECHECK_DIGEST;
  await flow.publish(rebased);
  expect(await flow.states()).toMatchObject({ ok: "done", land: "done", merge: "running" });
  expect(await h.pass("ENG-1")).toEqual({ kind: "merged" });
  expect(h.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([rebased]);
});

test("GitHub's own queue gets the pull request only after the yes", async () => {
  let head = async () => "";
  const queue = createFakeMergeQueue({ headOf: () => head() });
  const h = await open({ settings: { order: "queue" }, queue });
  const item = await h.addItem("ENG-1");
  head = () => h.remoteHead("ENG-1");
  const flow = await withFlow(h, "ENG-1", BEFORE_MERGE);
  await flow.publish(item.accepted);
  await flow.settle();
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "flow" });
  expect(queue.enqueued).toEqual([]);
  await flow.answer("land", "go");
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", githubQueue: { queued: true } });
  expect(queue.enqueued).toHaveLength(1);
});

test("a commit that changes right before the merge call isn't merged", async () => {
  const h = await open();
  const item = await h.addItem("ENG-1");
  const flow = await withFlow(h, "ENG-1", BEFORE_MERGE);
  await flow.publish(item.accepted);
  await flow.settle();
  await flow.answer("land", "go");
  h.state.sameRiskRules = () => true;
  h.state.mergeResultPolicy = async () => {
    await seed(h.db, (q) => q.orm.update(q.t.workItem).set({ acceptedHead: "f".repeat(40) }));
    await flow.settle();
    return undefined;
  };
  expect(await h.pass("ENG-1")).toMatchObject({ kind: "wait", reason: "flow" });
  expect(h.github.merged).toEqual([]);
});

test("an answer that comes before the job waits wakes it at once, and the wait says what it is", async () => {
  const h = await open();
  const item = await h.addItem("ENG-1");
  const flow = await withFlow(h, "ENG-1", BEFORE_PULL);
  await flow.settle();
  const step = await h.pass("ENG-1");
  if (step.kind !== "wait") throw new Error(step.kind);
  const park = async () => {
    const payload = { itemId: "ENG-1" };
    await enqueueJob(h.db, { queue: JOB_KIND.merge, payload, now: h.clock.now() });
    const job = (await claimNextJob(h.db, { queues: [JOB_KIND.merge], now: h.clock.now() }))!;
    return {
      async wait() {
        expect(await parkMerge(h.db, job, h.clock.now(), step)).toBe("parked");
        const { runAt } = (await listJobs(h.db)).find(({ id }) => id === job.id)!;
        return runAt - h.clock.now();
      },
    };
  };
  expect(await (await park()).wait()).toBe(15 * 60_000);
  const waits = await h.db.run((q) => mergeWaitsSteps(q, ["ENG-1"]));
  expect(waits.get("ENG-1")).toMatchObject({ reason: "flow", line: step.message });
  const late = await park();
  await flow.answer("ok", "go");
  expect(await late.wait()).toBe(0);
  expect(step.head).toBe(item.accepted);
});

test("two control planes: a yes and a new commit at once never open or merge the old commit", async () => {
  const h = await open({ connections: 6 });
  const item = await h.addItem("ENG-1");
  const flow = await withFlow(h, "ENG-1", BEFORE_PULL);
  await flow.settle();
  const next = "e".repeat(40);
  const begin = (head: string) =>
    h.db
      .transaction((q) => flowStays("ENG-1", { at: "pull", head })(q))
      .then(
        () => "goes",
        () => "holds",
      );
  await Promise.all([
    flow.answer("ok", "go"),
    seed(h.db, (q) => q.orm.update(q.t.workItem).set({ acceptedHead: next })).then(flow.settle),
    begin(next),
    begin(item.accepted),
  ]);
  await flow.settle();
  expect(await begin(next)).toBe("holds");
  expect(await begin(item.accepted)).toBe("holds");
  expect(await flow.states()).toMatchObject({ ok: "asking", pr: "open" });
});
