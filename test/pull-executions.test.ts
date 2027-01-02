import { placeAllWork } from "./place-work";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { DEFAULT_LEASE_MS, FakeClock } from "../src/core";
import {
  insertQueuedItem,
  JobLoop,
  pullExecutionSteps,
  recordItemCandidateSteps,
  recordItemPullRequestSteps,
  type Db,
} from "../src/db";
import { registerExecutions } from "../src/executions";
import type { MergePublication } from "../src/merge/advance";
import { RepositoryUnavailableError } from "../src/git";
import { deliveryKinds } from "../src/loop";
import type { PublishChangeInput } from "../src/loop/publish-change";
import { lastPullCall, openedByPaws, publishOnce } from "../src/loop/pull-execution";
import { waitForReady } from "../src/loop/pull-request-ready";
import { CommitMoved, FlowHolds } from "../src/merge/flow-wait";
import { createFakeCodeHost, type Change, type CodeHost } from "../src/plugins";
import { BEFORE_MERGE, WHOLE, withFlow } from "./flow-run";
import { joinFakeWorkspaceSteps } from "./fake-workspace";
import { serverPostgres, tempStore } from "./pglite";
import { dying } from "./stopping-store";
import { waitFor } from "./wait-for";

const BRANCH = "paws/ENG-1";
const HEAD = "f".repeat(40);
const NEXT = "e".repeat(40);
const ITEM = "item";
const ends: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const end of ends.splice(0)) await end();
});

type Write = "open" | "edit";
type Around = (send: () => Promise<unknown>) => Promise<unknown>;

async function world() {
  const base = process.env.PAWS_TEST_DATABASE_URL;
  const server = base ? await serverPostgres(base, 4) : null;
  const opened = server ? { db: server.store, close: () => server.close() } : await tempStore();
  ends.push(() => opened.close());
  const { db } = opened;
  const clock = new FakeClock(1_000_000);
  await insertQueuedItem(db, { id: ITEM, now: clock.now(), sessionKey: "session" });
  await db.transaction((q) => joinFakeWorkspaceSteps(q, ITEM, true));
  const { plugin, context, connection, remote, repository } = createFakeCodeHost();
  const real = plugin.host(context, connection);
  const sent: string[] = [];
  const state = {
    around: null as { write: Write; how: Around } | null,
    bot: null as CodeHost["bot"] | null,
  };
  const through = (write: Write) =>
    ((...args: unknown[]) => {
      const send = () => {
        sent.push(write);
        return (real.changes[write] as (...given: unknown[]) => Promise<unknown>)(...args);
      };
      return state.around?.write === write ? state.around.how(send) : send();
    }) as never;
  const host: CodeHost = {
    ...real,
    bot: (...args) => (state.bot ?? real.bot)(...args),
    changes: { ...real.changes, open: through("open"), edit: through("edit") },
  };
  const hostOf = () => host;
  const accepts = (acceptedHead: string | null) =>
    placeAllWork(db, "merge_queue", { acceptedHead });
  /* Invariant: Closeout let the commit pass before, unless it is an early draft for its CI. */
  const publish = async (more: Partial<PublishChangeInput> = {}, store: Db = db) => {
    const head = more.head ?? HEAD;
    if (!more.early) await accepts(head);
    return publishOnce({ store, clock, hostOf }, BRANCH, {
      ...{ host, repository, itemId: ITEM, issue: "ENG-1", title: "Add widgets" },
      ...{ evidence: "Closeout: accepted", head, changed: null },
      expected: remote.branches.get(BRANCH) ?? null,
      push: async () => {
        remote.branches.set(BRANCH, head);
        return { branch: BRANCH, head };
      },
      ...more,
    });
  };
  return {
    ...{ db, clock, host, repository, remote, sent, state, publish, accepts },
    call: () => db.run((q) => pullExecutionSteps(q, ITEM)),
    last: () => lastPullCall({ store: db, clock, hostOf }, ITEM),
    opened: (number: number) => openedByPaws({ store: db, clock, hostOf }, ITEM, BRANCH, number),
    async openAs(change: Partial<Change>) {
      const head = remote.branches.get(BRANCH)!;
      const text = { title: "", body: "" };
      await real.changes.open({
        repository,
        branch: BRANCH,
        base: "main",
        expectedHead: head,
        ...text,
      });
      Object.assign(remote.changes[0]!, change);
    },
    async loop() {
      const loop = new JobLoop(db, clock, { workerId: "other" });
      const kinds = deliveryKinds({ store: db, hostOf, now: () => clock.now() });
      await registerExecutions(db, loop, clock, kinds, new AbortController().signal);
      while (await loop.tick());
    },
  };
}
type World = Awaited<ReturnType<typeof world>>;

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
  w: World,
  write: Write,
  when: Death,
  more: Partial<PublishChangeInput> = {},
  since = OVER_MS,
) {
  const plane = dying(w.db, Infinity);
  const gone = Promise.withResolvers<"stopped">();
  const forEver = () => {
    gone.resolve("stopped");
    return new Promise<never>(() => {});
  };
  const how: Around = async (send) => {
    plane.stopNow();
    if (when === "before the request") return forEver();
    const answer = await send();
    return when === "after the answer, before saving" ? answer : forEver();
  };
  w.state.around = { write, how };
  const pass = plane.orStopped(w.publish(more, plane.db));
  expect(await Promise.race([pass, gone.promise])).toBe("stopped");
  expect(await w.call()).toMatchObject({ state: "working", starts: 1 });
  w.state.around = null;
  w.clock.advance(since);
}

describe("a control plane that dies around the pull request", () => {
  test.each(deaths)("%s of the opening: there is one pull request in the end", async (when) => {
    const w = await world();
    await died(w, "open", when);
    const opened = when !== "before the request";
    expect(w.remote.changes).toHaveLength(Number(opened));
    expect(await w.publish()).toMatchObject({ outcome: "published", pull: { number: 1 } });
    expect(w.remote.changes).toHaveLength(1);
    expect(w.remote.changes[0]).toMatchObject({ title: "Add widgets", state: "open" });
    expect(await w.call()).toMatchObject({
      ...{ state: "done", number: 2 },
      result: { outcome: "published", number: 1 },
    });
  });

  test.each(deaths)("%s of the opening: the job loop looks and opens nothing", async (when) => {
    const w = await world();
    await died(w, "open", when);
    const before = [...w.sent];
    await w.loop();
    expect(w.sent).toEqual(before);
    expect(await w.call()).toMatchObject({
      ...{ state: "done", number: 1, starts: 2 },
      result:
        when === "before the request"
          ? { outcome: "not_opened" }
          : { outcome: "published", number: 1 },
    });
  });

  test.each(deaths)(
    "%s of an update: the text and the commit are right in the end",
    async (when) => {
      const w = await world();
      await w.publish();
      const more = { title: "Better title", head: NEXT, recordedPull: 1 };
      await died(w, "edit", when, more);
      expect(await w.publish(more)).toMatchObject({ outcome: "published", pull: { number: 1 } });
      expect(w.remote.changes).toHaveLength(1);
      expect(w.remote.changes[0]).toMatchObject({ title: "Better title" });
      expect(w.remote.branches.get(BRANCH)).toBe(NEXT);
      expect((await w.call())?.state).toBe("done");
      expect(w.sent.filter((write) => write === "open")).toHaveLength(1);
    },
  );
});

describe("a pull request call that may still land", () => {
  test.each<Write>(["open", "edit"])("nobody goes on before the lost %s is over", async (write) => {
    const w = await world();
    const more = write === "edit" ? { title: "Better title", recordedPull: 1 } : {};
    if (write === "edit") {
      await w.publish();
      Object.assign(w.remote.changes[0]!, { createdAt: 1 });
    }
    await died(w, write, "before the request", more, DEFAULT_LEASE_MS + 1);
    const before = [...w.sent];
    await expect(w.publish(more)).rejects.toBeInstanceOf(RepositoryUnavailableError);
    await w.loop();
    expect(w.sent).toEqual(before);
    expect((await w.call())?.state).toBe("waiting");
    w.clock.advance(OVER_MS);
    expect(await w.publish(more)).toMatchObject({ outcome: "published", pull: { number: 1 } });
    expect(w.remote.changes).toHaveLength(1);
  });

  test("one that Paws opened is known at once", async () => {
    const w = await world();
    await died(w, "open", "after the request, before the answer", {}, DEFAULT_LEASE_MS + 1);
    expect(await w.last()).toMatchObject({ state: "done", result: { number: 1 } });
  });
});

describe("a pull request of somebody else after a crash", () => {
  const theirs = { author: { login: "sam", bot: false }, title: "Theirs" };
  test.each(["at another commit", "at the same commit"])(
    "one that they opened later %s isn't Paws' own",
    async (at) => {
      const w = await world();
      await died(w, "open", "before the request");
      if (at === "at another commit") w.remote.branches.set(BRANCH, NEXT);
      await w.openAs(theirs);
      expect(w.remote.changes[0]!.createdAt).toBeGreaterThan(w.clock.now());
      expect(await w.last()).toMatchObject({ state: "done", result: { outcome: "not_opened" } });
      expect(await w.opened(1)).toBe(false);
    },
  );

  test.each([
    ["its bot", {}],
    ["a person", { member: { login: "sam", token: "token" } }],
  ])(
    "one whose author the code host doesn't name isn't Paws' own, which opens them as %s",
    async (_, more) => {
      const w = await world();
      await died(w, "open", "before the request", more);
      await w.openAs({ author: null, title: "Theirs" });
      expect(await w.last()).toMatchObject({ state: "done", result: { outcome: "not_opened" } });
      expect(await w.opened(1)).toBe(false);
    },
  );

  test("one that Paws opened as the person who linked an account is its own", async () => {
    const w = await world();
    const member = { login: "Sam", token: "token" };
    await died(w, "open", "after the request, before the answer", { member });
    expect(w.remote.changes[0]!.author).toMatchObject({ login: "Sam" });
    expect(await w.opened(1)).toBe(true);
  });

  test("an older one of Paws at another commit isn't the one that was asked for", async () => {
    const w = await world();
    w.remote.branches.set(BRANCH, NEXT);
    await w.openAs({ state: "closed", createdAt: w.clock.now() - 1 });
    const { login } = w.remote.changes[0]!.author!;
    expect(await w.host.bot(w.repository)).toMatchObject({ value: { login } });
    await died(w, "open", "before the request");
    expect(await w.last()).toMatchObject({ state: "done", result: { outcome: "not_opened" } });
    expect(await w.opened(1)).toBe(false);
  });

  test("nobody guesses while the host doesn't say who Paws is", async () => {
    const w = await world();
    await died(w, "open", "after the request, before the answer");
    w.state.bot = async () => ({ state: "unavailable", message: "down" });
    await expect(w.last()).rejects.toBeInstanceOf(RepositoryUnavailableError);
    expect((await w.call())?.state).toBe("waiting");
  });
});

describe("the pull request execution", () => {
  test("two control planes at once open one, and the second one waits", async () => {
    const w = await world();
    const gate = Promise.withResolvers<void>();
    const how: Around = async (send) => {
      await gate.promise;
      return send();
    };
    w.state.around = { write: "open", how };
    const first = w.publish();
    await waitFor(async () => (await w.call())?.state === "working");
    await expect(w.publish()).rejects.toBeInstanceOf(RepositoryUnavailableError);
    await w.loop();
    expect(await w.call()).toMatchObject({ state: "working", starts: 1 });
    gate.resolve();
    expect(await first).toMatchObject({ outcome: "published" });
    expect(w.sent).toEqual(["open"]);
  });

  test.each(["an answer", "an error"])(
    "%s that comes after another control plane went on changes nothing",
    async (late) => {
      const w = await world();
      const out = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const how: Around = async (send) => {
        const answer = await send();
        out.resolve();
        await gate.promise;
        if (late === "an error") throw new RepositoryUnavailableError("The connection broke.");
        return answer;
      };
      w.state.around = { write: "open", how };
      const first = w.publish().catch((error: unknown) => error);
      await out.promise;
      w.state.around = null;
      w.clock.advance(OVER_MS);
      expect(await w.last()).toMatchObject({ state: "done", number: 1, starts: 2 });
      const more = { title: "Better title", head: NEXT, recordedPull: 1 };
      expect(await w.publish(more)).toMatchObject({ outcome: "published", pull: { number: 1 } });
      const executions = () =>
        w.db.run((q) => {
          const { execution: e } = q.t;
          const calls = q.orm.select().from(e).where(eq(e.kind, "pull-request"));
          return q.all(calls.orderBy(e.number));
        });
      const before = await executions();
      expect(before).toMatchObject([{ state: "done" }, { state: "done", input: { head: NEXT } }]);
      gate.resolve();
      await first;
      expect(await executions()).toEqual(before);
      expect(w.sent).toEqual(["open", "edit"]);
      expect(w.remote.changes).toMatchObject([{ title: "Better title" }]);
    },
  );

  test("a pass that changes nothing starts none", async () => {
    const w = await world();
    await w.publish();
    await w.publish({ recordedPull: 1 });
    expect(await w.call()).toMatchObject({ state: "done", number: 1 });
    expect(w.sent).toEqual(["open"]);
  });

  test("a pass that finds the text of the last one keeps it, but a new commit gets the new text", async () => {
    const w = await world();
    await w.publish();
    const kept = { title: "Add widgets", body: "the short report" };
    w.remote.changes[0] = { ...w.remote.changes[0]!, ...kept };
    await w.publish({ recordedPull: 1, kept });
    expect(w.sent).toEqual(["open"]);
    await w.publish({ head: NEXT, recordedPull: 1, kept });
    expect(w.sent).toEqual(["open", "edit"]);
  });

  test("the finished one is known after an early draft, also when nothing is left to change", async () => {
    const w = await world();
    await w.publish({ early: true });
    expect((await w.call())!.input.early).toBe(true);
    await w.publish({ recordedPull: 1 });
    await w.publish({ head: NEXT, early: true, recordedPull: 1 });
    expect((await w.call())!.input).toMatchObject({ head: NEXT, early: true });
    await w.publish({ head: NEXT, recordedPull: 1 });
    const call = (await w.call())!;
    expect(call).toMatchObject({ state: "done", result: { outcome: "published" } });
    expect(call.input.head).toBe(NEXT);
    expect(call.input.early).toBeUndefined();
    await w.publish({ head: NEXT, recordedPull: 1 });
    await w.publish({ head: NEXT, early: true, recordedPull: 1 });
    expect((await w.call())!.id).toBe(call.id);
  });

  test("a commit that its workflow holds isn't pushed, but an early draft for its CI is", async () => {
    const w = await world();
    await withFlow(w, ITEM, WHOLE);
    await expect(w.publish()).rejects.toThrow(FlowHolds);
    expect(w.remote.branches.has(BRANCH)).toBe(false);
    expect([w.sent, await w.call()]).toEqual([[], null]);
    expect(await w.publish({ early: true })).toMatchObject({ outcome: "published" });
    expect(w.sent).toEqual(["open"]);
    expect(w.remote.changes[0]).toMatchObject({ draft: true });
    await expect(w.publish()).rejects.toThrow(FlowHolds);
    expect(w.remote.changes[0]).toMatchObject({ draft: true });
  });

  test.each([
    ["accepted another commit", NEXT],
    ["took its yes back", null],
  ])("a commit is pushed but gets no pull request once Closeout %s", async (_, accepted) => {
    const w = await world();
    const push = async () => {
      w.remote.branches.set(BRANCH, HEAD);
      await w.accepts(accepted);
      return { branch: BRANCH, head: HEAD };
    };
    await expect(w.publish({ push })).rejects.toThrow(CommitMoved);
    expect(w.sent).toEqual([]);
    expect(w.remote.changes).toEqual([]);
  });

  test("a draft gets ready only with the commit that Closeout accepts and its workflow lets go on", async () => {
    const w = await world();
    const ready = () =>
      waitForReady(
        w.db,
        ITEM,
        { ...{ host: w.host, change: { repository: w.repository, number: 1 } }, ...lane },
        w.clock.now(),
        null,
        async () => ({ readyForReview: { mode: "checks_passed" } }) as never,
        async () => null,
        async () => null,
      );
    const lane = { head: HEAD, signal: new AbortController().signal } as MergePublication;
    await w.publish();
    await w.db.transaction((q) =>
      recordItemPullRequestSteps(q, {
        ...{ itemId: ITEM, pullNumber: 1, pullUrl: "", draft: 1, openedAt: w.clock.now() },
        published: { head: HEAD, line: "" },
      }),
    );
    const draft = () => w.remote.changes[0]!.draft;
    await w.accepts(NEXT);
    await expect(ready()).rejects.toThrow(CommitMoved);
    await w.accepts(HEAD);
    const flow = await withFlow(w, ITEM, WHOLE);
    await flow.settle();
    await expect(ready()).rejects.toThrow(FlowHolds);
    expect(draft()).toBe(true);
    await flow.answer("ok", "go");
    expect(await ready()).toBeNull();
    expect(draft()).toBe(false);
  });

  test("a draft that conflicts with main goes back to its agent instead of waiting for CI", async () => {
    const w = await world();
    let returns = true;
    let asked = 0;
    const ready = () =>
      waitForReady(
        w.db,
        ITEM,
        {
          ...{ host: w.host, change: { repository: w.repository, number: 1 } },
          ...{ head: HEAD, signal: new AbortController().signal },
        } as MergePublication,
        w.clock.now(),
        null,
        async () =>
          ({
            readyForReview: { mode: "green_and_quiet" },
            ...{ ignoreCommentBots: [], reviewApps: [] },
          }) as never,
        async () => null,
        async () => {
          asked++;
          return returns ? { kind: "returned" } : null;
        },
      );
    await w.publish();
    await w.db.transaction((q) =>
      recordItemPullRequestSteps(q, {
        ...{ itemId: ITEM, pullNumber: 1, pullUrl: "", draft: 1, openedAt: w.clock.now() },
        published: { head: HEAD, line: "" },
      }),
    );
    expect(await ready()).toMatchObject({
      line: "Waiting for green CI before requesting review.",
    });
    expect(asked).toBe(0);
    w.remote.conflict = true;
    expect(await ready()).toEqual({ kind: "returned" });
    expect(asked).toBe(1);
    returns = false;
    expect(await ready()).toMatchObject({
      kind: "wait",
      line: "The pull request conflicts with main, so its CI does not start.",
    });
    expect(w.remote.changes[0]!.draft).toBe(true);
  });

  test("a commit that the merge lane pushed is asked about, though nothing is left to publish", async () => {
    const w = await world();
    const accept = async (sha: string) => {
      await w.accepts(sha);
      const candidate = { itemId: ITEM, sha, branch: BRANCH, recordedAt: w.clock.now() };
      await w.db.run((q) => recordItemCandidateSteps(q, candidate, { start: false }));
      const recordedPull = (await w.call())?.result?.number;
      const published = await w.publish({ head: sha, ...(recordedPull ? { recordedPull } : {}) });
      if (published.outcome !== "published") throw new Error(published.outcome);
      const { number: pullNumber, url: pullUrl } = published.pull;
      await w.db.transaction((q) =>
        recordItemPullRequestSteps(q, {
          ...{ itemId: ITEM, pullNumber, pullUrl, openedAt: w.clock.now() },
          published: { head: sha, line: "" },
        }),
      );
    };
    const flow = await withFlow(w, ITEM, BEFORE_MERGE);
    await accept(HEAD);
    expect(await flow.states()).toMatchObject({ pr: "done", land: "asking" });
    await flow.answer("land", "go");
    w.remote.branches.set(BRANCH, NEXT);
    await accept(NEXT);
    expect((await w.call())!.input.head).toBe(NEXT);
    expect(await flow.states()).toMatchObject({ pr: "done", land: "asking", merge: "open" });
  });

  test("a lost answer stays open until the host shows the pull request", async () => {
    const w = await world();
    const how: Around = async (send) => {
      await send();
      throw new RepositoryUnavailableError("no answer");
    };
    w.state.around = { write: "open", how };
    await expect(w.publish()).rejects.toThrow("no answer");
    expect(await w.call()).toMatchObject({ state: "waiting", reason: "no answer" });
    w.state.around = null;
    expect(await w.last()).toMatchObject({
      ...{ state: "done" },
      result: { outcome: "published", number: 1 },
    });
    expect(w.sent).toEqual(["open"]);
  });

  test("somebody else's pull request on the branch stays theirs on the next try", async () => {
    const w = await world();
    const how: Around = async (send) => {
      await send();
      Object.assign(w.remote.changes[0]!, { title: "Theirs" });
      return send();
    };
    w.state.around = { write: "open", how };
    expect(await w.publish({ ownPulls: [] })).toMatchObject({ outcome: "foreign", number: 1 });
    expect(w.remote.changes[0]).toMatchObject({ title: "Theirs" });
    expect(await w.opened(1)).toBe(false);
  });

  test("the one that Paws opened is its own before anything else saved the number", async () => {
    const w = await world();
    await w.publish();
    expect(await w.opened(1)).toBe(true);
    expect(await w.opened(2)).toBe(false);
  });
});
