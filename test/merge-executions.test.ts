import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_LEASE_MS, JOB_KIND } from "../src/core";
import {
  applyWorkCommand,
  applyWorkItemEventSteps,
  getConfirmedRemoteMerge,
  getWorkItem,
  getWorkItemSteps,
  JobLoop,
  listJobs,
  listOutbox,
  listWorkItemEventRows,
  mergeCallInFlightSteps,
  mergeExecutionSteps,
  type Db,
} from "../src/db";
import { registerExecutions } from "../src/executions";
import { deliveryKinds } from "../src/loop";
import type { CodeHost } from "../src/plugins";
import {
  mergeHarnessPg,
  pendingCi,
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

async function open(): Promise<MergeHarnessPg> {
  const base = process.env.PAWS_TEST_DATABASE_URL;
  const server = base ? await serverPostgres(base, 4) : null;
  const store = server ? { db: server.store, close: () => server.close() } : await tempStore();
  return (harness = await mergeHarnessPg(store, { settings: { order: "queue" } }));
}

const mergeOf = (db: Db, id: string) => db.run((q) => mergeExecutionSteps(q, id));

/* Why: Counts what really reaches the code host, and lets a test step in around it. */
function watch(h: MergeHarnessPg, around: (send: () => Promise<unknown>) => Promise<unknown>) {
  const sent: string[] = [];
  h.state.wrapHost = (host) => ({
    ...host,
    merge: ((input: Parameters<CodeHost["merge"]>[0], call) =>
      around(() => {
        sent.push(input.ready.head);
        return host.merge(input, call);
      })) as CodeHost["merge"],
  });
  return sent;
}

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

async function died(
  h: MergeHarnessPg,
  item: HarnessItem,
  when: Death,
  since = OVER_MS,
): Promise<string[]> {
  const plane = dying(h.db, Infinity);
  const gone = Promise.withResolvers<"stopped">();
  const forEver = () => {
    gone.resolve("stopped");
    return new Promise<never>(() => {});
  };
  const sent = watch(h, async (send) => {
    plane.stopNow();
    if (when === "before the request") return forEver();
    const answer = await send();
    return when === "after the answer, before saving" ? answer : forEver();
  });
  const pass = plane.orStopped(h.pass(item.id, undefined, plane.db));
  expect(await Promise.race([pass, gone.promise])).toBe("stopped");
  expect(await mergeOf(h.db, item.id)).toMatchObject({
    ...{ state: "working", starts: 1 },
    input: { head: item.accepted, number: item.pull, repository: "acme/app" },
  });
  h.clock.advance(since);
  h.state.wrapHost = (host) => host;
  if (sent.length) h.state.handMerged.set(item.pull, `fake-merge-${item.accepted}`);
  return sent;
}

async function loopOf(
  h: MergeHarnessPg,
  item: HarnessItem,
  hostOf: Parameters<typeof deliveryKinds>[0]["hostOf"] = h.hostOf(item.id),
) {
  const loop = new JobLoop(h.db, h.clock, { workerId: "other" });
  const now = () => h.clock.now();
  const kinds = deliveryKinds({ store: h.db, hostOf, now });
  await registerExecutions(h.db, loop, h.clock, kinds, new AbortController().signal);
  return async () => {
    while (await loop.tick());
  };
}

const questions = (h: MergeHarnessPg) =>
  h.db.run((q) => q.all(q.orm.select({ body: q.t.question.body }).from(q.t.question)));

describe("a control plane that dies around the merge call", () => {
  test.each(deaths)(
    "%s: the merge lane sees what came of it and never sends it twice",
    async (when) => {
      const h = await open();
      const item = await h.addItem("ENG-1");
      const sent = await died(h, item, when);
      expect(sent).toHaveLength(when === "before the request" ? 0 : 1);
      if (when === "before the request") {
        expect(await h.pass(item.id)).toEqual({ kind: "returned" });
        expect(await mergeOf(h.db, item.id)).toMatchObject({
          ...{ state: "done", number: 1 },
          result: { merged: false, outcome: "not_merged", looked: true },
        });
        await h.closeout(item.id);
        expect(await h.pass(item.id)).toEqual({ kind: "merged" });
        expect(await mergeOf(h.db, item.id)).toMatchObject({
          ...{ state: "done", number: 2 },
          result: { merged: true, commit: `fake-merge-${item.accepted}` },
        });
      } else {
        expect(await h.pass(item.id)).toEqual({ kind: "merged" });
        expect(await h.pass(item.id)).toEqual({ kind: "obsolete" });
        expect(await mergeOf(h.db, item.id)).toMatchObject({
          ...{ state: "done", number: 1 },
          result: { merged: true, commit: `fake-merge-${item.accepted}`, looked: true },
        });
      }
      expect(h.github.merged).toHaveLength(1);
      expect(await getConfirmedRemoteMerge(h.db, item.id)).toMatchObject({
        mergeSha: `fake-merge-${item.accepted}`,
      });
    },
  );

  test.each(deaths)(
    "%s: the job loop of another one looks too, and the lane reads that",
    async (when) => {
      const h = await open();
      const item = await h.addItem("ENG-1");
      await died(h, item, when);
      await (
        await loopOf(h, item)
      )();
      const merged = when !== "before the request";
      expect(await mergeOf(h.db, item.id)).toMatchObject({
        ...{ state: "done", starts: 2 },
        result: { merged, looked: true },
      });
      const reads = h.state.pullReads.get(item.pull);
      expect(await h.pass(item.id)).toEqual({ kind: merged ? "merged" : "returned" });
      expect(h.state.pullReads.get(item.pull)).toBe(reads);
      expect(h.github.merged).toHaveLength(Number(merged));
    },
  );
});

describe("a merge call that may still land", () => {
  test("nobody says that it didn't merge before the call is over", async () => {
    const h = await open();
    const item = await h.addItem("ENG-1");
    await died(h, item, "before the request", DEFAULT_LEASE_MS + 1);
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "merge_outcome" });
    await (
      await loopOf(h, item)
    )();
    expect(await mergeOf(h.db, item.id)).toMatchObject({ state: "waiting", number: 1 });
    expect(await h.db.run((q) => mergeCallInFlightSteps(q, item.id))).toBe(true);
    h.state.handMerged.set(item.pull, "landed-late");
    expect(await h.pass(item.id)).toEqual({ kind: "merged" });
    expect(await getConfirmedRemoteMerge(h.db, item.id)).toMatchObject({ mergeSha: "landed-late" });
    expect(h.github.merged).toEqual([]);
  });

  test.each(["dashboard", "linear"] as const)(
    "a person can stop the work while nobody can read the code host (%s)",
    async (source) => {
      const h = await open();
      const item = await h.addItem("ENG-1");
      await died(h, item, "after the request, before the answer");
      const look = await loopOf(h, item, () => null);
      const stop = () =>
        applyWorkCommand(h.db, {
          ...{ type: "stop", source, itemId: item.id },
          requestedAt: h.clock.now(),
        });
      expect((await stop()).deferred).toBe(true);
      await look();
      expect((await stop()).deferred).toBe(true);
      h.clock.advance(60_000);
      await look();
      expect(await stop()).toMatchObject({ applied: true });
      const reason = `Paws can't see whether pull request #${item.pull} merged. Look at it on the code host.`;
      expect(await mergeOf(h.db, item.id)).toMatchObject({ state: "unclear", reason });
      expect((await getWorkItem(h.db, item.id))?.state).toBe(
        source === "dashboard" ? "cancelled" : "paused",
      );
      expect(await listWorkItemEventRows(h.db, item.id)).toContainEqual(
        expect.objectContaining({ event: source === "dashboard" ? "cancel" : "pause", reason }),
      );
      expect(JSON.stringify(await listOutbox(h.db))).toContain(reason);
      h.clock.advance(60_000);
      await look();
      expect(h.github.merged).toHaveLength(1);
      expect(await mergeOf(h.db, item.id)).toMatchObject({ state: "unclear", number: 1 });
    },
  );

  test("the first one sends nothing more after another one took over", async () => {
    const h = await open();
    const item = await h.addItem("ENG-1");
    let calls = 0;
    h.state.wrapHost = (host) => ({
      ...host,
      merge: async () => {
        calls += 1;
        h.clock.advance(OVER_MS);
        await (
          await loopOf(h, item)
        )();
        return { outcome: "unknown", message: "no answer" };
      },
    });
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "merge_outcome" });
    expect(calls).toBe(1);
    expect(await mergeOf(h.db, item.id)).toMatchObject({
      result: { merged: false, outcome: "not_merged", looked: true },
    });
  });

  test.each([false, true])(
    "a rate limit says nothing about the lost call before it, so a stop waits (it landed: %p)",
    async (landed) => {
      const h = await open();
      const item = await h.addItem("ENG-1");
      let calls = 0;
      h.state.wrapHost = (host) => ({
        ...host,
        merge: async () => {
          calls += 1;
          if (calls === 1) return { outcome: "unknown", message: "socket hang up" };
          if (landed) h.state.handMerged.set(item.pull, "landed-late");
          const retryAt = h.clock.now() + 600_000;
          return { outcome: "unknown", message: "API rate limit exceeded", retryAt };
        },
      });
      await expect(h.pass(item.id)).rejects.toThrow("API rate limit exceeded");
      expect(calls).toBe(2);
      const command = { type: "stop", source: "dashboard", itemId: item.id } as const;
      const stopped = await applyWorkCommand(h.db, { ...command, requestedAt: h.clock.now() });
      expect(stopped).toMatchObject({ applied: false, deferred: true });
      expect((await getWorkItem(h.db, item.id))?.state).toBe("merge_queue");
      expect((await mergeOf(h.db, item.id))?.state).toBe("waiting");
    },
  );

  test("each call ends with the signal that it got", async () => {
    const h = await open();
    const item = await h.addItem("ENG-1");
    const signals: AbortSignal[] = [];
    h.state.wrapHost = (host) => ({
      ...host,
      merge: async (input, call) => {
        signals.push(call!.signal!);
        return host.merge(input, call);
      },
    });
    expect(await h.pass(item.id)).toEqual({ kind: "merged" });
    expect(signals.map(({ aborted }) => aborted)).toEqual([false]);
  });
});

describe("the merge execution", () => {
  test("two control planes at once send one merge", async () => {
    const h = await open();
    const item = await h.addItem("ENG-1");
    const gate = Promise.withResolvers<void>();
    const sent = watch(h, async (send) => {
      await gate.promise;
      return send();
    });
    const first = h.pass(item.id);
    await waitFor(async () => (await mergeOf(h.db, item.id))?.state === "working");
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "merge_outcome" });
    await (
      await loopOf(h, item)
    )();
    expect(await mergeOf(h.db, item.id)).toMatchObject({ state: "working", starts: 1 });
    gate.resolve();
    expect(await first).toEqual({ kind: "merged" });
    expect(sent).toEqual([item.accepted]);
    expect(h.github.merged).toHaveLength(1);
  });

  test("two control planes that take over a lost merge look once and send nothing", async () => {
    const h = await open();
    const item = await h.addItem("ENG-1");
    await died(h, item, "before the request");
    const sent = watch(h, (send) => send());
    const came = await Promise.all([h.pass(item.id), h.pass(item.id)]);
    expect(came.map(({ kind }) => kind)).toContain("returned");
    expect(sent).toEqual([]);
    expect((await listJobs(h.db)).filter(({ queue }) => queue === JOB_KIND.reverify).length).toBe(
      came.filter(({ kind }) => kind === "returned").length,
    );
  });

  test("a merge by hand while Paws waits ends it with that commit", async () => {
    const h = await open();
    const item = await h.addItem("ENG-1");
    await died(h, item, "before the request");
    h.state.handMerged.set(item.pull, "by-hand");
    await (
      await loopOf(h, item)
    )();
    expect(await mergeOf(h.db, item.id)).toMatchObject({
      ...{ state: "done" },
      result: { merged: true, commit: "by-hand", looked: true },
    });
    expect(await h.pass(item.id)).toEqual({ kind: "merged" });
    expect(await getConfirmedRemoteMerge(h.db, item.id)).toMatchObject({ mergeSha: "by-hand" });
    expect(h.github.merged).toEqual([]);
  });

  test("another commit after a lost merge asks a person once and sends nothing", async () => {
    const h = await open();
    const item = await h.addItem("ENG-1");
    await died(h, item, "before the request");
    const sent = watch(h, (send) => send());
    h.state.pullHead = () => "d".repeat(40);
    expect(await h.pass(item.id)).toEqual({ kind: "asked" });
    expect(await mergeOf(h.db, item.id)).toMatchObject({
      ...{ state: "unclear", number: 1 },
      reason: `Pull request #${item.pull} has another commit now, and it isn't merged.`,
    });
    expect((await getWorkItem(h.db, item.id))?.state).toBe("awaiting_input");
    expect(await questions(h)).toHaveLength(1);
    await h.pass(item.id);
    expect(await questions(h)).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  test("work that a person stops right before any save of the pass is never merged", async () => {
    const passes = async (stopAt: number) => {
      await harness?.cleanup();
      const h = await open();
      const item = await h.addItem("ENG-1");
      const sent = watch(h, (send) => send());
      let saves = 0;
      let stopped = false;
      const transaction: Db["transaction"] = async (how) => {
        if (++saves === stopAt)
          stopped = await h.db.transaction(function* (q) {
            yield* getWorkItemSteps(q, item.id, true);
            if (yield* mergeCallInFlightSteps(q, item.id)) return false;
            yield* applyWorkItemEventSteps(q, item.id, "cancel");
            return true;
          });
        return h.db.transaction(how);
      };
      const store = new Proxy(h.db, {
        get: (db, name) => (name === "transaction" ? transaction : Reflect.get(db, name)),
      });
      await h.pass(item.id, undefined, store);
      return { stopped, sent: sent.length, saves };
    };
    const { saves } = await passes(0);
    const came = [];
    for (let at = 1; at <= saves; at++) came.push(await passes(at));
    expect(came.filter(({ stopped }) => stopped)).not.toEqual([]);
    expect(came.filter(({ stopped, sent }) => stopped === sent > 0)).toEqual([]);
  });

  test("a head that moves between the acceptance and the merge is never merged", async () => {
    const h = await open();
    const item = await h.addItem("ENG-1");
    const sent = watch(h, (send) => send());
    h.state.pullHead = () => "d".repeat(40);
    expect((await h.pass(item.id)).kind).not.toBe("merged");
    expect(sent).toEqual([]);
    expect(await mergeOf(h.db, item.id)).toBeNull();
    expect(h.github.merged).toEqual([]);
  });

  test("an approval of an older commit doesn't merge the newer one", async () => {
    const h = await open();
    const item = await h.addItem("ENG-1");
    const sent = watch(h, (send) => send());
    h.state.risk = (head) => (head === item.accepted ? "approved" : "missing");
    h.state.ci = pendingCi;
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "ci" });
    h.state.ci = () => undefined;
    await h.db.transaction((q) => applyWorkItemEventSteps(q, item.id, "reverify_requested"));
    await writeFile(path.join(item.worktree, "ENG-1.txt"), "a fix\n");
    await h.git(item.worktree, "commit", "-qam", "a fix");
    await h.git(item.worktree, "push", "-qf", "origin", "HEAD:paws/ENG-1");
    const newer = await h.closeout(item.id);
    expect(newer).not.toBe(item.accepted);
    expect(await h.pass(item.id)).toEqual({ kind: "asked" });
    expect(h.state.riskAsked).toEqual([newer]);
    expect(await mergeOf(h.db, item.id)).toBeNull();
    h.state.risk = (head) => (head === newer ? "approved" : "missing");
    expect(await h.pass(item.id)).toEqual({ kind: "merged" });
    expect(sent).toEqual([newer]);
    expect(await mergeOf(h.db, item.id)).toMatchObject({ input: { head: newer } });
  });

  test("rules that change between the risk and the merge call stop the merge", async () => {
    const h = await open();
    const item = await h.addItem("ENG-1");
    const sent = watch(h, (send) => send());
    h.state.sameRiskRules = () => {
      h.state.risk = () => "missing";
      return false;
    };
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "policy", reread: true });
    expect(await mergeOf(h.db, item.id)).toBeNull();
    expect(await h.pass(item.id)).toEqual({ kind: "asked" });
    expect(h.state.riskAsked).toEqual([item.accepted]);
    expect(sent).toEqual([]);
  });

  test("a closed pull request isn't merged, and a reopened one only with the accepted commit", async () => {
    const h = await open();
    const item = await h.addItem("ENG-1");
    const sent = watch(h, (send) => send());
    h.state.closedByHand.add(item.pull);
    expect(await h.pass(item.id)).toMatchObject({ kind: "failed", reason: "merge" });
    h.state.closedByHand.clear();
    h.state.pullHead = () => "d".repeat(40);
    expect(await h.pass(item.id)).toMatchObject({ kind: "wait", reason: "ci" });
    expect(sent).toEqual([]);
    h.state.pullHead = (head) => head;
    expect(await h.pass(item.id)).toEqual({ kind: "merged" });
    expect(sent).toEqual([item.accepted]);
  });
});
