import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { IssueSourceRateLimit } from "../src/core";
import { bindWorkItemRepository, type Db } from "../src/db";
import { createPluginIssues, type Owner } from "../src/extensions";
import { createOwnExtensions } from "../src/extensions/own";
import type { InstalledExtension } from "../src/plugin-packages";
import { createFakeIssueProvider, type FakeIssueProvider } from "../src/plugins";
import plugin from "./fixtures/plugin-notes/src/index";
import { tempStore } from "./pglite";
import { insertWorkItemSteps, insertWorkStartSteps } from "./pglite-fixtures";

const START = Date.parse("2026-12-30T12:00:00.000Z");
const MINUTE = 60_000;
const OWNER: Owner = { workspaceId: "w", package: "@acme/paws-notes", plugin: "notes" };
const PLACE = { repository: "acme/app" };
const ISSUE = { key: "a", itemId: "work", title: "Fix the shelf", body: "It is crooked." };

let store: { db: Db; close(): Promise<void> };
let tracker: FakeIssueProvider;
let time: number;
let waits: number[];
let onWait: () => void;

beforeEach(async () => {
  store = await tempStore();
  tracker = createFakeIssueProvider({ instance: "fake" });
  tracker.addIssue({ externalId: "src-work", key: "FAKE-1", title: "Plan the shelf" });
  [time, waits, onWait] = [START, [], () => {}];
  await store.db.transaction(function* (q) {
    for (const id of ["w", "other"]) {
      yield* q.exec(q.orm.insert(q.t.workspace).values({ id, name: id, createdAt: 1 }));
      yield* q.exec(
        q.orm
          .insert(q.t.workspaceUser)
          .values({ id: `user-${id}`, linearUserId: id, name: id, email: `${id}@acme.test` }),
      );
    }
  });
  await work("work");
});
afterEach(() => store.close());

async function work(
  id: string,
  change: { workspaceId?: string; repo?: string; source?: null } = {},
) {
  const workspaceId = change.workspaceId ?? "w";
  await store.db.transaction(function* (q) {
    yield* insertWorkItemSteps(q, id);
    yield* insertWorkStartSteps(q, id, { workspaceId, userId: `user-${workspaceId}` });
    const issue = {
      issueProvider: "fake",
      issueInstance: "fake",
      issueExternalId: `src-${id}`,
      issueKey: "FAKE-1",
    };
    const none = {
      issueProvider: null,
      issueInstance: null,
      issueExternalId: null,
      issueKey: null,
    };
    yield* q.exec(
      q.orm
        .update(q.t.workItem)
        .set(change.source === null ? none : issue)
        .where(eq(q.t.workItem.id, id)),
    );
  });
  const repo = change.repo ?? "app";
  await bindWorkItemRepository(store.db, id, {
    ...{ owner: "acme", repo, remoteUrl: `https://github.com/acme/${repo}.git` },
  });
}

/* Why: Each call is another Paws process, so nothing is shared but the database. */
const issues = (provider: (instance: string) => FakeIssueProvider | undefined = () => tracker) =>
  createPluginIssues({
    store: store.db,
    provider,
    workUrl: (itemId) => `https://paws.example.test/issues/${itemId}`,
    now: () => time,
    async wait(ms) {
      waits.push(ms);
      time += ms;
      onWait();
    },
  });
const signal = new AbortController().signal;
const ask = (change: Partial<typeof ISSUE> = {}, create = issues()) =>
  create(OWNER, PLACE, { ...ISSUE, ...change }, signal);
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
  await work("web", { repo: "web" });
  tracker.addIssue({ externalId: "src-web", key: "FAKE-2", title: "Show the shelf" });
  await ask();
  expect(await ask({ body: "Something else." })).toMatchObject({ why: "conflict" });
  expect(await ask({ title: "Something else" })).toMatchObject({ why: "conflict" });
  expect(tracker.createdIssues.size).toBe(1);
  const other = { ...ISSUE, itemId: "web", body: "Something else." };
  expect(await issues()(OWNER, { repository: "acme/web" }, other, signal)).toMatchObject({
    kind: "created",
  });
});

test("two equal requests at the same time create one issue", async () => {
  const [sent, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  tracker.afterCreate = () => {
    sent.resolve();
    return answer.promise;
  };
  const create = issues();
  const first = ask({}, create);
  await sent.promise;
  const same = ask({}, create);
  const elsewhere = await ask({}, issues());
  expect(elsewhere).toMatchObject({ kind: "refused", why: "unavailable" });
  answer.resolve();
  expect(await first).toMatchObject({ kind: "created", key: "FAKE-NEW-1" });
  expect(await same).toMatchObject({ kind: "exists", key: "FAKE-NEW-1" });
  expect(tracker.createRequests).toHaveLength(1);

  tracker.afterCreate = null;
  const both = await Promise.all([ask({ key: "b" }, create), ask({ key: "b" }, create)]);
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
  expect(waits).toEqual([]);
});

test("an issue that shows up late is found on the second look", async () => {
  tracker.failures.set("create", [new Error("lost")]);
  onWait = () =>
    void tracker.createdIssues.set(tracker.createRequests[0]!.id, {
      ...{ kind: "created", key: "FAKE-9", url: "https://issues.example.test/FAKE-9" },
    });
  expect(await ask()).toMatchObject({ kind: "created", key: "FAKE-9" });
  expect(waits).toEqual([30_000]);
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
    time += 24 * 60 * MINUTE;
    expect(await ask({ key })).toEqual(answer);
    expect(tracker.createRequests).toHaveLength(3);
  }
  expect(tracker.createdIssues.size).toBe(0);
});

test("a Paws that stopped in the middle looks for the issue before anything else", async () => {
  tracker.afterCreate = () => new Promise(() => {});
  void ask();
  while (!tracker.createdIssues.size) await rows();
  expect(await ask()).toMatchObject({ kind: "refused", why: "unavailable" });
  time += 6 * MINUTE;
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

test("the 21st request of a day is refused, and a repeat of an earlier one is not", async () => {
  for (let n = 0; n < 20; n += 1) {
    expect(await ask({ key: `k${n}` })).toMatchObject({ kind: "created" });
    time += MINUTE;
  }
  expect(await ask({ key: "k20" })).toMatchObject({ kind: "refused", why: "daily_limit" });
  expect(await ask({ key: "k3" })).toMatchObject({ kind: "exists" });
  const other = { ...OWNER, plugin: "other-notes" };
  expect(await issues()(other, PLACE, ISSUE, signal)).toMatchObject({ kind: "created" });
  time = START + 24 * 60 * MINUTE;
  expect(await ask({ key: "k20" })).toMatchObject({ kind: "created" });
  expect(await ask({ key: "k21" })).toMatchObject({ kind: "refused", why: "daily_limit" });
});

test("a plugin names only work of its workspace and of this repository", async () => {
  await work("theirs", { workspaceId: "other" });
  await work("web", { repo: "web" });
  for (const itemId of ["theirs", "web", "nothing"])
    expect(await ask({ itemId })).toEqual({
      ...{ kind: "refused", why: "unavailable" },
      reason: "Paws knows no such work in this repository.",
    });
  const nowhere = await issues()(OWNER, { repository: null }, ISSUE, signal);
  expect(nowhere).toMatchObject({ why: "unavailable" });
  expect(tracker.createRequests).toEqual([]);
  expect(await rows()).toEqual([]);
});

test("without a tracker, or with one that can't create issues, the plugin gets a clear answer", async () => {
  await work("native", { source: null });
  expect(await ask({ itemId: "native" })).toMatchObject({ why: "no_tracker" });
  expect(
    await ask(
      {},
      issues(() => undefined),
    ),
  ).toMatchObject({ why: "no_tracker" });
  const old = { ...tracker, create: undefined };
  expect(
    await ask(
      {},
      issues(() => old),
    ),
  ).toMatchObject({ why: "unsupported" });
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
  const own = createOwnExtensions(store.db, "unused", () => [installed], issues());
  const call = { workspaceId: "w", place: PLACE, values: {}, signal };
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
