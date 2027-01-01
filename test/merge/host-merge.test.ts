import { describe, expect, test } from "bun:test";
import { mergeOnHost, readLaneFacts } from "../../src/merge/host";
import { mergeThroughHostQueue } from "../../src/merge/host-queue";
import { HostReadError, MergeCallError, type MergeLane } from "../../src/merge/result";
import {
  createFakeCodeHost,
  type ChangeState,
  type ChangeStateResult,
  type CodeHost,
  type HostMergeQueue,
  type MergeChange,
  type MergeChangeResult,
} from "../../src/plugins";
import { BASE, changeState, HEAD, hostCheck, known, stubHost, unread } from "./change-state";

const NEW = "c".repeat(40);
const START = Date.UTC(2026, 0, 2);
const merged = { outcome: "merged", commit: NEW } as const;
const lost = { outcome: "unknown", message: "The answer was lost." } as const;
const requiresQueue = known({ upToDate: false, queue: true, requiredChecks: [] });

function laneOn(
  host: CodeHost,
  change = { repository: "acme/app", number: 7 },
  heads = async () => ({ base: BASE, head: HEAD, containsMain: true }),
) {
  const slept: number[] = [];
  let now = START;
  const never = async () => {
    throw new Error("This merge does no Git work.");
  };
  const lane: MergeLane = {
    host,
    change,
    branch: "paws/ENG-7",
    git: { dirty: async () => false, heads, shared: never, rebase: never, adopt: never },
    signal: new AbortController().signal,
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
    },
    isCancelled: async () => false,
  };
  return { lane, slept };
}

/* Why: The last answer stays, so each test lists only the answers that change. */
function scripted(input: {
  states?: (Partial<ChangeState> | Exclude<ChangeStateResult, { outcome: "ready" }>)[];
  merges?: MergeChangeResult[];
  change?: Awaited<ReturnType<CodeHost["changes"]["read"]>>;
  queue?: HostMergeQueue;
}) {
  const next = <T>(list: T[]) => (list.length > 1 ? list.shift()! : list[0]!);
  const states = [...(input.states ?? [{}])];
  const merges = [...(input.merges ?? [merged])];
  const sent: MergeChange[] = [];
  const host = stubHost({
    state: async () => {
      const state = next(states);
      return "outcome" in state ? state : { outcome: "ready", state: changeState(state) };
    },
    merge: async (change) => {
      sent.push(change);
      return next(merges);
    },
    changes: {
      read: async () => input.change ?? { state: "ready", value: changeState().change },
    } as unknown as CodeHost["changes"],
    ...(input.queue ? { mergeQueue: input.queue } : {}),
  });
  const { lane, slept } = laneOn(host);
  const markers: string[] = [];
  const merge = () =>
    mergeOnHost(
      lane,
      { head: HEAD, base: BASE },
      { title: "ENG-7", message: "", summary: "Done." },
      { beforeMergeCall: async (head) => (markers.push(head), new AbortController().signal) },
    );
  return { lane, slept, sent, markers, merge };
}

const moved = (base: string): Partial<ChangeState> => {
  const { change } = changeState();
  return { change: { ...change, base: { ...change.base, commit: base } } };
};

describe("a merge through a code host", () => {
  test("sends one merge for the exact head and base", async () => {
    const { merge, sent, markers } = scripted({});
    expect(await merge()).toMatchObject({ merged: true, sha: NEW, head: HEAD });
    expect(sent.map(({ ready }) => ready)).toMatchObject([
      { way: "merge", head: HEAD, base: BASE },
    ]);
    expect(markers).toEqual([HEAD]);
  });

  const STOPS: Record<string, Partial<ChangeState> | ChangeStateResult> = {
    "a moved head": { outcome: "head_moved", head: NEW },
    "a moved base": moved(NEW),
    "a missing review": { review: known("required") },
    "an open thread": {
      openThreads: known([{ id: "1", url: "https://code.example/1", comments: known([]) }]),
    },
    "a state that can't be read": lost,
    "unknown checks": { checks: unread },
    "unknown workflow runs": { missingRuns: unread },
    "unknown base checks": { baseChecks: unread },
    "unknown threads": { openThreads: unread },
    "unknown rules": { rules: unread },
    "an unknown review": { review: unread },
    "an unknown distance to its base": { behindBase: unread },
    "an unknown conflict state": { merges: unread },
    "a running check": { checks: known([hostCheck("test", "running")]) },
  };
  for (const [name, state] of Object.entries(STOPS)) {
    test(`${name} stops a direct merge before the call`, async () => {
      const { merge, sent, markers } = scripted({ states: [state as Partial<ChangeState>] });
      expect(await merge()).toMatchObject({ merged: false });
      expect(sent).toEqual([]);
      expect(markers).toEqual([]);
    });

    test(`${name} stops the retry after a lost answer`, async () => {
      const { merge, sent } = scripted({
        states: [{}, state as Partial<ChangeState>],
        merges: [lost, merged],
      });
      expect(await merge()).toMatchObject({ merged: false });
      expect(sent).toHaveLength(1);
    });

    if (name !== "a moved base")
      test(`${name} stops a queue entry`, async () => {
        const entered: unknown[] = [];
        const { lane } = scripted({
          states: [{ rules: requiresQueue, ...(state as Partial<ChangeState>) }],
          queue: {
            read: async () => known({ state: "none" }),
            enter: async ({ ready }: { ready: unknown }) => {
              entered.push(ready);
              return { outcome: "queued", position: 1 };
            },
          } as unknown as HostMergeQueue,
        });
        const result = await mergeThroughHostQueue(lane, HEAD, {
          queued: false,
          beforeEnqueue: async () => new AbortController().signal,
        });
        expect(result.outcome).not.toBe("queued");
        expect(entered).toEqual([]);
      });
  }

  test("a part that can be read again after ten seconds doesn't stop the merge", async () => {
    for (const part of [{ checks: unread }, { behindBase: unread }]) {
      const { merge, slept } = scripted({ states: [part, {}] });
      expect(await merge()).toMatchObject({ merged: true });
      expect(slept).toEqual([10_000]);
    }
  });

  test("a merge whose answer was lost isn't sent again once the change is merged", async () => {
    const { change } = changeState();
    const done = { ...change, state: "merged", mergeCommit: NEW } as const;
    const { merge, sent } = scripted({
      states: [{}, { change: done }],
      merges: [lost, merged],
      change: { state: "ready", value: done },
    });
    expect(await merge()).toMatchObject({ merged: false, outcome: "unknown" });
    expect(sent).toHaveLength(1);
  });

  test("a decision for an older base isn't used for the next call", async () => {
    const { merge, sent } = scripted({
      states: [{}, moved(NEW)],
      merges: [{ outcome: "base_moved", base: BASE }, merged],
    });
    expect(await merge()).toMatchObject({ outcome: "sha_moved", base: NEW });
    expect(sent).toHaveLength(1);
  });

  test("a base that the state doesn't show yet sends the merge back, not to a conflict", async () => {
    const { merge, sent } = scripted({ merges: [{ outcome: "base_moved", base: NEW }] });
    expect(await merge()).toMatchObject({ outcome: "sha_moved", base: NEW });
    expect(sent).toHaveLength(1);
  });

  test("a host that keeps refusing the same base gets thirty seconds before each new call", async () => {
    const { merge, sent, slept } = scripted({ merges: [{ outcome: "base_moved", base: BASE }] });
    expect(await merge()).toMatchObject({ outcome: "conflict" });
    expect(sent).toHaveLength(4);
    expect(slept).toEqual([30_000, 30_000, 30_000]);
  });

  test("a change closed meanwhile is reported as closed, also when its base moved", async () => {
    const change = { ...moved(NEW).change!, state: "closed" } as const;
    const { merge, sent } = scripted({ states: [{ change }] });
    expect(await merge()).toMatchObject({ message: "pull request is no longer open" });
    expect(sent).toEqual([]);
  });
});

describe("a host that asks Paws to wait", () => {
  test("a merge refused by a rate limit ends with the time until the host takes it", async () => {
    /* Why: The host can still do a merge whose answer got lost, whatever it says to the next one. */
    for (const { merges, NoMerge } of [
      { merges: [], NoMerge: MergeCallError },
      { merges: [lost], NoMerge: HostReadError },
    ]) {
      const retryAt = START + 600_000;
      const { merge, sent, slept } = scripted({ merges: [...merges, { ...lost, retryAt }] });
      const error = await merge().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(NoMerge);
      const waited = slept.reduce((sum, ms) => sum + ms, 0);
      expect(error).toMatchObject({ retryAfterMs: 600_000 - waited });
      expect(sent).toHaveLength(merges.length + 1);
    }
  });

  test("a rate limit while reading waits for its reset, without asking again before", async () => {
    const retryAt = START + 600_000;
    for (const state of [{ checks: { ...unread, retryAt } }, { ...lost, retryAt }]) {
      const { lane, slept, sent, merge } = scripted({ states: [state] });
      for (const call of [merge, () => readLaneFacts(lane)]) {
        const error = await call().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(HostReadError);
        expect(error).toMatchObject({ retryAfterMs: 600_000 });
      }
      expect(slept).toEqual([]);
      expect(sent).toEqual([]);
    }
  });

  test("a host that doesn't answer at all isn't a failed merge", async () => {
    const { lane } = scripted({
      states: [lost],
      change: { state: "unavailable", message: "The host is down." },
    });
    const error = await readLaneFacts(lane).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HostReadError);
    expect(error).toMatchObject({ retryAfterMs: undefined });
  });

  test("a part that only the new host reads waits a minute, and merges nothing", async () => {
    const parts: Partial<ChangeState>[] = [{ behindBase: unread }, { rules: unread }];
    for (const state of parts) {
      const { merge, sent, markers } = scripted({ states: [state] });
      const result = await merge();
      expect(result).toMatchObject({ merged: false, readiness: { outcome: "pending" } });
      expect(result.readiness?.recheckAt).toBeGreaterThan(START);
      expect([sent, markers]).toEqual([[], []]);
    }
  });

  test("checks that can't be read stay a failed read, also when the rules can't be read", async () => {
    const { lane } = scripted({
      states: [{ checks: unread, missingRuns: unread, rules: unread }],
    });
    expect(await readLaneFacts(lane)).toMatchObject({ readiness: { outcome: "blocked" } });
  });

  test("a failed read after the host refused the merge leaves no merge in flight", async () => {
    const { merge, markers } = scripted({
      states: [{}, { ...lost, retryAt: START + 600_000 }],
      merges: [{ outcome: "base_moved", base: BASE }],
    });
    const error = await merge().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MergeCallError);
    expect(error).toMatchObject({ retryAfterMs: 570_000 });
    expect(markers).toEqual([HEAD]);
  });

  test("a failed read after a lost answer still counts as a merge in flight", async () => {
    const { merge } = scripted({
      states: [{}, { ...lost, retryAt: START + 600_000 }],
      merges: [lost],
    });
    const error = await merge().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HostReadError);
  });

  test("a stopped merge that the host refused by a rate limit isn't in flight", async () => {
    const { lane, merge, sent } = scripted({ merges: [{ ...lost, retryAt: START + 600_000 }] });
    lane.isCancelled = async () => sent.length > 0;
    expect(await merge().catch((caught: unknown) => caught)).toBeInstanceOf(MergeCallError);
  });

  test("a change that the host refuses to show stays a failure for a person", async () => {
    const { lane } = scripted({
      states: [lost],
      change: { state: "refused", message: "The change isn't there." },
    });
    expect(await readLaneFacts(lane)).toMatchObject({ readiness: { outcome: "blocked" } });
  });
});

describe("a merge on the fake host", () => {
  async function onFake(options: Parameters<typeof createFakeCodeHost>[0] = {}) {
    const fake = createFakeCodeHost({
      checks: [{ name: "build", state: "success" }],
      ...options,
    });
    const { remote, plugin, context, connection, repository } = fake;
    const host = plugin.host(context, connection);
    const at = (branch: string) => remote.branches.get(branch)!;
    const opened = await host.changes.open({
      repository,
      branch: "paws/contract",
      base: "main",
      expectedHead: at("paws/contract"),
      title: "Change",
      body: "",
    });
    if (opened.outcome !== "opened") throw new Error("The fake host opened no change.");
    const { ref } = opened.change;
    const expected = { head: at("paws/contract"), base: at("main") };
    const { lane } = laneOn(host, ref, async () => ({ ...expected, containsMain: true }));
    const merge = () =>
      mergeOnHost(
        lane,
        expected,
        { title: "Change", message: "", summary: "" },
        { beforeMergeCall: async () => new AbortController().signal },
      );
    return { ...fake, merge, state: () => remote.changes[0]!.state };
  }

  test("a host without a merge queue merges directly when its rules allow it", async () => {
    const { merge, state } = await onFake({
      rules: { upToDate: false, queue: false, requiredChecks: ["build"] },
    });
    expect(await merge()).toMatchObject({ merged: true });
    expect(state()).toBe("merged");
  });

  const SPOILED: Record<string, (fake: Awaited<ReturnType<typeof onFake>>) => unknown> = {
    "a moved head": (fake) => fake.pushSomethingElse({ repository: fake.repository, number: 1 }),
    "a moved base": ({ remote }) => remote.branches.set("main", NEW),
    "checks that can't be read": ({ remote }) => (remote.fault = "checks"),
    "a page of checks left out": ({ remote }) => (remote.fault = "page"),
    "rules that can't be read": ({ remote }) => (remote.fault = "rules"),
    "an empty entry beside a passed build": ({ remote }) =>
      (remote.checks = [{ name: "build", state: "success" }, null]),
    "a check without a name": ({ remote }) =>
      (remote.checks = [
        { name: "build", state: "success" },
        { name: null, state: "success" },
      ]),
    "a check in a state Paws doesn't know": ({ remote }) =>
      (remote.checks = [{ name: "build", state: "paused" }]),
    "a required check that never reported": ({ remote }) =>
      (remote.rules = { ...remote.rules, requiredChecks: ["lint"] }),
    "a required queue": ({ remote }) => (remote.rules = { ...remote.rules, queue: true }),
  };
  for (const [name, spoil] of Object.entries(SPOILED))
    test(`${name} merges nothing`, async () => {
      const fake = await onFake();
      await spoil(fake);
      expect(await fake.merge()).toMatchObject({ merged: false });
      expect(fake.state()).toBe("open");
    });
});
