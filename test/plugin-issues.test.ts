import { afterEach, beforeEach, expect, test } from "bun:test";
import { IssueSourceRateLimit } from "../src/core";
import type { Db } from "../src/db";
import { createOwnExtensions } from "../src/extensions/own";
import type { InstalledExtension } from "../src/plugin-packages";
import {
  createFakeIssueProvider,
  type FakeIssueProvider,
  type IssueProvider,
} from "../src/plugins";
import plugin from "./fixtures/plugin-notes/src/index";
import { tempStore } from "./pglite";
import {
  addWork,
  ISSUE,
  issueAsker,
  issueClock,
  OWNER,
  PLACE,
  seedWork,
} from "./plugin-issue-fixture";

const START = Date.parse("2026-12-30T12:00:00.000Z");
const MINUTE = 60_000;

let store: { db: Db; close(): Promise<void> };
let tracker: FakeIssueProvider;
let clock: ReturnType<typeof issueClock>;
let ask: ReturnType<typeof issueAsker>;

const asker = (provider: () => IssueProvider | undefined = () => tracker) =>
  issueAsker(store.db, clock, provider);
beforeEach(async () => {
  store = await tempStore();
  tracker = createFakeIssueProvider({ instance: "fake" });
  tracker.addIssue({ externalId: "src-work", key: "FAKE-1", title: "Plan the shelf" });
  clock = issueClock(START);
  ask = asker();
  await seedWork(store.db);
});
afterEach(() => store.close());

const rows = () => store.db.run((q) => q.all(q.orm.select().from(q.t.pluginIssue)));
const items = () =>
  store.db.run((q) => q.all(q.orm.select({ id: q.t.workItem.id }).from(q.t.workItem)));

test("a plugin gets a new issue next to the original one, and it starts no work", async () => {
  const answer = await ask();
  expect(answer).toEqual({
    ...{ kind: "created", key: "FAKE-NEW-1", url: "https://issues.example.test/FAKE-NEW-1" },
  });
  expect(tracker.createRequests).toEqual([
    {
      id: expect.any(String),
      sourceId: "src-work",
      title: ISSUE.title,
      body: ISSUE.body,
      workUrl: "https://paws.example.test/issues/work",
    },
  ]);
  expect(await rows()).toMatchObject([
    { state: "created", itemId: "work", provider: "fake", lockedUntil: null },
  ]);
  expect(await items()).toEqual([{ id: "work" }]);

  // Why: A saved answer needs no tracker, so a repeat asks nothing.
  expect(await ask()).toEqual({ ...answer, kind: "exists" } as typeof answer);
  expect(tracker.createRequests).toHaveLength(1);
});

test("the same key with another text is refused, and another repository has keys of its own", async () => {
  await addWork(store.db, "web", { repo: "web" });
  tracker.addIssue({ externalId: "src-web", key: "FAKE-2", title: "Show the shelf" });
  await ask();
  expect(await ask({ body: "Something else." })).toMatchObject({ why: "conflict" });
  expect(await ask({ title: "Something else" })).toMatchObject({ why: "conflict" });
  expect(tracker.createdIssues.size).toBe(1);
  const other = { itemId: "web", body: "Something else." };
  const web = { repository: "acme/web" };
  expect(await ask(other, OWNER, web)).toMatchObject({ kind: "created" });
});

test("two equal requests at the same time create one issue", async () => {
  const [sent, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  tracker.afterCreate = () => {
    sent.resolve();
    return answer.promise;
  };
  const first = ask();
  await sent.promise;
  const same = ask();
  const elsewhere = await asker()();
  expect(elsewhere).toMatchObject({ kind: "refused", why: "unavailable" });
  answer.resolve();
  expect(await first).toMatchObject({ kind: "created", key: "FAKE-NEW-1" });
  expect(await same).toMatchObject({ kind: "exists", key: "FAKE-NEW-1" });
  expect(tracker.createRequests).toHaveLength(1);

  tracker.afterCreate = null;
  const both = await Promise.all([ask({ key: "b" }), ask({ key: "b" })]);
  expect(both.map(({ kind }) => kind).sort()).toEqual(["created", "exists"]);
  expect(tracker.createdIssues.size).toBe(2);
});

test("a lost answer leads to the issue that the tracker already made", async () => {
  tracker.afterCreate = () => {
    throw new Error("The connection broke.");
  };
  expect(await ask()).toMatchObject({ kind: "created", key: "FAKE-NEW-1" });
  const [first, check] = tracker.createRequests;
  expect(check).toEqual({ ...first!, checkSince: START - 60 * MINUTE });
  expect(tracker.createdIssues.size).toBe(1);
  expect(clock.waits).toEqual([]);
});

test("an issue that shows up late is found on the second look", async () => {
  tracker.failures.set("create", [new Error("lost")]);
  clock.onWait = () =>
    void tracker.createdIssues.set(tracker.createRequests[0]!.id, {
      ...{ kind: "created", externalId: "9", key: "FAKE-9" },
      url: "https://issues.example.test/FAKE-9",
    });
  expect(await ask()).toMatchObject({ kind: "created", key: "FAKE-9" });
  expect(clock.waits).toEqual([30_000]);
});

test("when Paws can't find the issue, the answer stays uncertain and nothing is sent again", async () => {
  for (const [key, failures] of [
    ["lookup-fails", 3],
    ["not-found", 1],
  ] as const) {
    tracker.createRequests.length = 0;
    tracker.failures.set("create", Array(failures).fill(new Error("lost")));
    const answer = await ask({ key });
    expect(answer).toMatchObject({ kind: "uncertain" });
    expect(tracker.createRequests.map((request) => request.checkSince !== undefined)).toEqual([
      ...[false, true, true],
    ]);
    clock.at += 24 * 60 * MINUTE;
    expect(await ask({ key })).toEqual(answer);
    expect(tracker.createRequests).toHaveLength(3);
  }
  expect(tracker.createdIssues.size).toBe(0);
});

test("a Paws that stopped in the middle looks for the issue before anything else", async () => {
  tracker.afterCreate = () => new Promise(() => {});
  void ask();
  while (!tracker.createdIssues.size) await rows();
  ask = asker();
  expect(await ask()).toMatchObject({ kind: "refused", why: "unavailable" });
  clock.at += 6 * MINUTE;
  expect(await ask()).toMatchObject({ kind: "created", key: "FAKE-NEW-1" });
  expect(tracker.createRequests.map((request) => request.checkSince)).toEqual([
    ...[undefined, START - 60 * MINUTE],
  ]);
});

test("a tracker that refuses keeps the request, and the next ask sends it again", async () => {
  const limit = new IssueSourceRateLimit(1_000);
  tracker.failures.set("create", [limit]);
  expect(await ask()).toMatchObject({ kind: "refused", why: "unavailable" });
  tracker.issues.clear();
  expect(await ask()).toEqual({
    ...{ kind: "refused", why: "unavailable", reason: "The original issue is gone." },
  });
  tracker.addIssue({ externalId: "src-work", key: "FAKE-1", title: "Plan the shelf" });
  expect(await ask()).toMatchObject({ kind: "created" });
  expect(new Set(tracker.createRequests.map(({ id }) => id)).size).toBe(1);
  expect(tracker.createRequests.every((request) => request.checkSince === undefined)).toBe(true);

  // Invariant: A limit on the check after a lost answer must not lead to a second try.
  tracker.failures.set("create", [new Error("lost"), limit]);
  expect(await ask({ key: "b" })).toMatchObject({ kind: "refused", why: "unavailable" });
  expect(await ask({ key: "b" })).toMatchObject({ kind: "uncertain" });
  expect(tracker.createdIssues.size).toBe(1);
});

test("a request that the tracker refused can go out with a newer text, and doesn't use up the day", async () => {
  const limit = new IssueSourceRateLimit(1_000);
  for (let n = 0; n < 20; n += 1) {
    tracker.failures.set("create", [limit]);
    expect(await ask({ key: `k${n}` })).toMatchObject({ why: "unavailable" });
  }
  tracker.failures.clear();
  expect(await ask({ key: "k0", title: "Newer" })).toMatchObject({ kind: "created" });
  expect(tracker.createRequests.at(-1)).toMatchObject({ title: "Newer" });
  expect(await ask({ key: "k0" })).toMatchObject({ why: "conflict" });
  // Invariant: Sending refused ones again must not pass the limit either.
  for (let n = 20; n < 39; n += 1)
    expect(await ask({ key: `k${n}` })).toMatchObject({ kind: "created" });
  expect(await ask({ key: "k1" })).toMatchObject({ kind: "refused", why: "daily_limit" });
});

test("the 21st request of a day is refused, and a repeat of an earlier one is not", async () => {
  for (let n = 0; n < 20; n += 1) {
    expect(await ask({ key: `k${n}` })).toMatchObject({ kind: "created" });
    clock.at += MINUTE;
  }
  expect(await ask({ key: "k20" })).toMatchObject({ kind: "refused", why: "daily_limit" });
  expect(await ask({ key: "k3" })).toMatchObject({ kind: "exists" });
  const other = { ...OWNER, plugin: "other-notes" };
  expect(await ask({}, other)).toMatchObject({ kind: "created" });
  clock.at = START + 24 * 60 * MINUTE;
  expect(await ask({ key: "k20" })).toMatchObject({ kind: "created" });
  expect(await ask({ key: "k21" })).toMatchObject({ kind: "refused", why: "daily_limit" });
});

test("a plugin names only work of its workspace and of this repository", async () => {
  await addWork(store.db, "theirs", { workspaceId: "other" });
  await addWork(store.db, "web", { repo: "web" });
  for (const itemId of ["theirs", "web", "nothing"])
    expect(await ask({ itemId })).toEqual({
      ...{ kind: "refused", why: "unavailable" },
      reason: "Paws knows no such work in this repository.",
    });
  expect(await ask({}, OWNER, { repository: null })).toMatchObject({ why: "unavailable" });
  expect(tracker.createRequests).toEqual([]);
  expect(await rows()).toEqual([]);
});

test("without a tracker, or with one that can't create issues, the plugin gets a clear answer", async () => {
  await addWork(store.db, "native", { externalId: null });
  expect(await ask({ itemId: "native" })).toMatchObject({ why: "no_tracker" });
  expect(await asker(() => undefined)()).toMatchObject({ why: "no_tracker" });
  const old = { ...tracker, create: undefined };
  expect(await asker(() => old)()).toMatchObject({ why: "unsupported" });
  tracker.connected = { connected: false, reason: "The token expired." };
  expect(await ask()).toMatchObject({ why: "unavailable" });
  expect(await rows()).toEqual([]);
});

test("a long text is cut, and a request without a title or key is refused", async () => {
  await ask({ title: ` ${"t".repeat(300)}\n`, body: "b".repeat(20_001) });
  const { title, body } = tracker.createRequests[0]!;
  expect([title.length, title.at(-1), body.length, body.at(-1)]).toEqual([200, "…", 20_000, "…"]);
  for (const change of [{ title: " " }, { key: "" }, { key: "k".repeat(201) }])
    expect(await ask(change)).toMatchObject({ kind: "refused", why: "unavailable" });
  expect(tracker.createRequests).toHaveLength(1);
});

test("secrets that the plugin read never reach the tracker", async () => {
  const installed = {
    package: OWNER.package,
    extension: plugin(),
  } as unknown as InstalledExtension;
  const own = createOwnExtensions(store.db, "unused", () => [installed], ask.create);
  const call = { workspaceId: "w", place: PLACE, values: {}, signal: new AbortController().signal };
  const paws = own.pawsOf(
    {
      ...installed,
      extension: {
        ...installed.extension,
        definition: { ...installed.extension.definition, needs: ["issues"] },
      },
    },
    call,
    ["hunter2-long-secret"],
  );
  const said = { title: "Use hunter2-long-secret", body: "Sign in with hunter2-long-secret." };
  expect(await paws.issues.create({ ...ISSUE, ...said })).toMatchObject({ kind: "created" });
  expect(JSON.stringify(tracker.createRequests)).not.toContain("hunter2");
});
