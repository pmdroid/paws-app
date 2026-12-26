import { afterEach, expect, test } from "bun:test";
import { wireSources } from "../../test/wire-sources";
import { FakeClock } from "../core";
import { createFakeIssueProvider, fakeIssueProviderDefinition } from "../plugins";
import { eq } from "drizzle-orm";
import {
  closeMergedSplitSteps,
  completeMergedItem,
  enqueueOutboxOnce,
  splitPartsSteps,
  sessionActivitySteps,
  applyWorkItemEventSteps,
  OutboxDispatcher,
  ISSUE_SOURCE_TARGET,
  ensureLinearSessionSteps,
  getWorkItemSteps,
  insertRunSteps,
  listItemBlockerNodesSteps,
  listOutboxSteps,
  listWorkGroupChildrenSteps,
  putWorkspaceUserSteps,
  recordConfirmedRemoteMerge,
  recordSplitFiledSteps,
  decideIssueSplitSteps,
  requireLinearTaskDelegationSteps,
  saveItemDependenciesSteps,
  syncWorkspaceMemberSteps,
  unfiledAutoSplitSteps,
  type Db,
} from "../db";
import { blockingIssuesSteps } from "../intake";
import { deliverLinearOutbox } from "./dispatch";
import { createFakeTracker, subIssueId } from "../linear";
import { DEFAULT_SPLIT_SETTINGS, type SplitSettings } from "../repository-config";
import { getQuestionSteps } from "../questions";
import {
  answerSplitSteps,
  fileAutoSplitSteps,
  splitApprove,
  splitLimit,
  splitToolsFor,
} from "./issue-split";
import { insertWorkItemSteps, withoutForeignKeys } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

const stores: { close(): Promise<void> }[] = [];
afterEach(() => Promise.all(stores.splice(0).map((store) => store.close())));

const part = (title: string) => ({
  title,
  problem: "Too big",
  evidence: "900 lines",
  change: ["decided: Change half of it"],
  hardCases: "n/a, because the halves are independent",
  acceptance: ["Tests pass"],
  leaveAlone: "The rest",
  sizeBudget: 500,
});

async function workspace(splits: Partial<SplitSettings> = {}) {
  const settings = { ...DEFAULT_SPLIT_SETTINGS, ...splits };
  const handle = await tempStore();
  stores.push(handle);
  const db: Db = handle.db;
  await withoutForeignKeys(db);
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "ws", createdAt: 0 }),
    );
    yield* putWorkspaceUserSteps(q, { id: "ann", linearUserId: "ann", name: "Ann", email: "a@x" });
    yield* syncWorkspaceMemberSteps(q, {
      ...{ workspaceId: "ws", userId: "ann", role: "member", active: true },
      ...{ teamIds: ["pas"], now: 1 },
    });
    yield* q.exec(
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/app",
        owner: "acme",
        repo: "app",
        remoteUrl: "https://github.com/acme/app.git",
        defaultBranch: "main",
        refreshedAt: 0,
      }),
    );
  });
  const tracker = createFakeTracker();
  const item = async (id: string) => {
    await db.run(function* (q) {
      yield* insertWorkItemSteps(q, id);
      yield* ensureLinearSessionSteps(q, {
        ...{ sessionId: `session-${id}`, organizationId: "org", appUserId: "app" },
        ...{ issueId: `issue-${id}`, creatorId: "ann", now: 0 },
      });
      yield* requireLinearTaskDelegationSteps(q, {
        ...{ itemId: id, issueId: `issue-${id}`, teamId: "pas", appUserId: "app" },
        humanActorId: "ann",
      });
    });
    const run = await db.run((q) => insertRunSteps(q, { itemId: id, now: 0 }));
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ state: "running", currentRunId: run.id, sessionKey: `session-${id}` })
          .where(eq(q.t.workItem.id, id)),
      ),
    );
    tracker.epics.set(`issue-${id}`, {
      ...{ linearIssueId: `issue-${id}`, identifier: id, title: id, description: "" },
      subIssues: [],
    });
    const record = (await db.run((q) => getWorkItemSteps(q, id)))!;
    const asked: string[] = [];
    const tools = await splitToolsFor({
      ...{ store: db, tracker, item: record, runId: run.id, repository: "acme/app", settings },
      now: () => 10,
      onProposed: (runId) => asked.push(runId),
    });
    const propose = (titles: string[]) =>
      tools!.call("propose_split", { sameFiles: true, subIssues: titles.map(part) });
    return { record, run, tools, asked, propose };
  };
  const native = async (id: string, plugin = false) => {
    await db.run(function* (q) {
      yield* insertWorkItemSteps(q, id);
      yield* q.exec(
        q.orm
          .update(q.t.workItem)
          .set({
            linearIssueId: null,
            ...(plugin
              ? {
                  issueInstance: "fake",
                  issueProvider: "fake",
                  issueExternalId: "parent",
                  issueKey: "FAKE-1",
                }
              : {}),
            linearIdentifier: null,
            sessionKey: null,
            ownerUserId: "ann",
            title: id,
          })
          .where(eq(q.t.workItem.id, id)),
      );
      yield* q.exec(
        q.orm.insert(q.t.workStart).values({
          itemId: id,
          workspaceId: "ws",
          idempotencyKey: `native:${id}`,
          mode: "code",
          repository: null,
          proposedBy: "ann",
          proposedAt: 0,
          startedBy: "ann",
          startedAt: 1,
        }),
      );
    });
    const run = await db.run((q) => insertRunSteps(q, { itemId: id, now: 0 }));
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ state: "running", currentRunId: run.id })
          .where(eq(q.t.workItem.id, id)),
      ),
    );
    const record = (await db.run((q) => getWorkItemSteps(q, id)))!;
    const asked: string[] = [];
    const tools = await splitToolsFor({
      ...{
        store: db,
        tracker: null,
        item: record,
        runId: run.id,
        repository: "acme/app",
        settings,
      },
      now: () => 10,
      onProposed: (runId) => asked.push(runId),
    });
    const propose = (titles: string[]) =>
      tools!.call("propose_split", { sameFiles: true, subIssues: titles.map(part) });
    return { record, run, tools, asked, propose };
  };
  return { db, tracker, item, native, settings };
}

const splitOf = (db: Db, itemId: string) =>
  db.run((q) =>
    q.all(q.orm.select().from(q.t.issueSplit).where(eq(q.t.issueSplit.itemId, itemId))),
  );

test("a proposal with more sub-issues than the maximum is refused", async () => {
  const { item } = await workspace();
  const a = await item("a");
  const refused = await a.propose(["One", "Two", "Three"]);
  expect(refused).toEqual({
    text: "A split names at most 2 sub-issues; this one names 3.",
    isError: true,
  });
  expect(a.asked).toEqual([]);
});

test("the first two splits ask, and the third starts in Paws without asking", async () => {
  const { db, item } = await workspace();
  for (const id of ["a", "b"]) {
    const it = await item(id);
    expect((await it.propose(["One", "Two"])).isError).toBeUndefined();
    expect(it.asked).toEqual([it.run.id]);
    const current = (await db.run((q) => getWorkItemSteps(q, id)))!;
    expect(current.state).toBe("awaiting_input");
    const [split] = await splitOf(db, id);
    expect(split!.status).toBe("asked");
    const question = (await db.run((q) => getQuestionSteps(q, split!.questionId!)))!;
    expect(question.kind).toBe("split");
    expect(question.options).toEqual([splitApprove(2), "Keep as one issue"]);
    await db.transaction((q) =>
      answerSplitSteps(q, { ...question, answer: splitApprove(2), answeredBy: "ann" }, 20),
    );
    expect((await db.run((q) => getWorkItemSteps(q, id)))!.state).toBe("completed");
  }
  const c = await item("c");
  expect((await c.propose(["One", "Two"])).text).toContain("starts the parts in Paws");
  const auto = (await db.run((q) => unfiledAutoSplitSteps(q, "c")))!;
  expect(auto.questionId).toBeNull();
  expect(auto.drafts.map((draft) => draft.blockedBy)).toEqual([[], [0]]);
  expect(await db.transaction((q) => fileAutoSplitSteps(q, "c", 30))).toBe(true);
  expect((await db.run((q) => getWorkItemSteps(q, "c")))!.state).toBe("completed");
  const filing = (await db.run((q) => listOutboxSteps(q, "session-c"))).filter(
    (row) => row.op === "linear.split",
  );
  expect(filing).toEqual([]);
  const children = await db.run((q) => listWorkGroupChildrenSteps(q, "c"));
  expect(children.map((child) => child.state)).toEqual(["queued", "queued"]);
  expect(
    (await db.run((q) => listOutboxSteps(q, "session-c"))).some((row) =>
      JSON.stringify(row.payload).includes("/dashboard/issues/"),
    ),
  ).toBe(true);
});

test("a rejected or edited proposal does not count toward the ramp", async () => {
  const { db, item } = await workspace({ approvalsBeforeAuto: 1 });
  for (const [id, answer] of [
    ["a", "Keep as one issue"],
    ["b", "Make the first one smaller"],
  ] as const) {
    const it = await item(id);
    await it.propose(["One"]);
    const [split] = await splitOf(db, id);
    const question = (await db.run((q) => getQuestionSteps(q, split!.questionId!)))!;
    await db.transaction((q) => answerSplitSteps(q, { ...question, answer }, 20));
    expect((await db.run((q) => getWorkItemSteps(q, id)))!.state).toBe("queued");
  }
  const c = await item("c");
  await c.propose(["One"]);
  expect((await splitOf(db, "c"))[0]!.status).toBe("asked");
});

test("a sub-issue cannot split, and its rounds question offers no Split", async () => {
  const { tracker, item, db, settings } = await workspace();
  tracker.epics.set("issue-parent", {
    ...{ linearIssueId: "issue-parent", identifier: "parent", title: "p", description: "" },
    subIssues: [],
  });
  const a = await item("a");
  tracker.briefParents.set("issue-a", "issue-parent");
  expect(await a.propose(["One"])).toEqual({
    text: "This issue is a sub-issue, and a sub-issue cannot be split.",
    isError: true,
  });
  expect(await splitLimit(db, tracker, a.record, settings)).toBe(0);
});

test("disabled means no split is offered", async () => {
  const { db, tracker, item, settings } = await workspace({ enabled: false });
  const a = await item("a");
  expect(a.tools).toBeUndefined();
  expect(await splitLimit(db, tracker, a.record, settings)).toBe(0);
});

test("a Linear split with an unresolved delegator does not inherit the sole workspace's approvals", async () => {
  const { db, item } = await workspace({ approvalsBeforeAuto: 1 });
  const previous = await item("previous");
  await db.run((q) =>
    q.exec(
      q.orm.insert(q.t.issueSplit).values({
        id: "approved-before",
        itemId: previous.record.id,
        workspaceId: "ws",
        parentIssueId: "issue-previous",
        parentIdentifier: "previous",
        repository: "acme/app",
        drafts: [],
        questionId: null,
        status: "approved",
        createdAt: 0,
      }),
    ),
  );
  const next = await item("next");
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workspaceMember)
        .set({ active: 0 })
        .where(eq(q.t.workspaceMember.userId, "ann")),
    ),
  );
  expect((await next.propose(["One"])).text).toContain("posted for approval");
  const split = (await splitOf(db, "next"))[0]!;
  expect(split.status).toBe("asked");
  expect(split.questionId).not.toBeNull();
  const question = (await db.run((q) => getQuestionSteps(q, split.questionId!)))!;
  await db.transaction((q) =>
    answerSplitSteps(q, { ...question, answer: "approve", answeredBy: "former" }, 20),
  );
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "next"))).toEqual([]);
  await db.transaction((q) =>
    syncWorkspaceMemberSteps(q, {
      workspaceId: "ws",
      userId: "ann",
      role: "member",
      active: true,
      teamIds: ["pas"],
      now: 30,
    }),
  );
  await db.transaction((q) =>
    answerSplitSteps(q, { ...question, answer: "approve", answeredBy: "former" }, 31),
  );
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "next"))).toEqual([]);
  expect(
    (await db.run((q) => listOutboxSteps(q, "session-next"))).some((row) =>
      JSON.stringify(row.payload).includes("No workspace member"),
    ),
  ).toBe(true);
});

for (const key of ["split", "split-filed"]) {
  test(`a restarted parent leaves its automatic split with the earlier ${key} operation`, async () => {
    const { db, item } = await workspace({ approvalsBeforeAuto: 0 });
    const parent = await item("restarted");
    await parent.propose(["One"]);
    const [split] = await splitOf(db, "restarted");
    await enqueueOutboxOnce(db, {
      target: "linear",
      op: key === "split" ? "linear.split" : "activity",
      orderingKey: "session-restarted",
      idempotencyKey: `${key}:${split!.id}`,
      payload: { splitId: split!.id, itemId: "restarted", sessionId: "session-restarted" },
      now: 20,
    });
    expect(await db.transaction((q) => fileAutoSplitSteps(q, "restarted", 30))).toBe(false);
    expect(await db.run((q) => listWorkGroupChildrenSteps(q, "restarted"))).toEqual([]);
  });
}

test("the parent is Done with links once every sub-issue merged", async () => {
  const { db, item } = await workspace({ approvalsBeforeAuto: 0 });
  const parent = await item("parent");
  await parent.propose(["One", "Two"]);
  const split = (await db.run((q) => unfiledAutoSplitSteps(q, "parent")))!;
  await db.transaction((q) =>
    applyWorkItemEventSteps(q, "parent", "answer_completed", { now: 30 }),
  );
  await db.transaction((q) =>
    recordSplitFiledSteps(
      q,
      split.id,
      [
        { id: "issue-one", identifier: "one", url: "https://linear.app/x/one" },
        { id: "issue-two", identifier: "two", url: null },
      ],
      40,
    ),
  );
  for (const [n, id] of ["one", "two"].entries()) {
    await item(id);
    await db.run((q) =>
      q.exec(
        q.orm.update(q.t.workItem).set({ state: "merge_queue" }).where(eq(q.t.workItem.id, id)),
      ),
    );
    await recordConfirmedRemoteMerge(db, {
      ...{ itemId: id, repositoryOwner: "acme", repositoryName: "app", pullNumber: n + 1 },
      ...{ pullUrl: null, mergeSha: "abc", confirmedAt: 50 },
    });
    const statuses = () =>
      db
        .run((q) => listOutboxSteps(q, "session-parent"))
        .then((rows) => rows.filter((row) => row.op === "status").map((row) => row.payload));
    expect(await statuses()).toEqual([]);
    await completeMergedItem(db, { itemId: id, now: 60 });
    if (n === 1)
      expect(await statuses()).toEqual([
        { itemId: "parent", linearIssueId: "issue-parent", stateType: "completed" },
      ]);
  }
  const done = (await db.run((q) => listOutboxSteps(q, "session-parent"))).find((row) =>
    row.idempotencyKey.startsWith("merged:split:"),
  );
  expect((done!.payload as { body: string }).body).toContain(
    "[one](<https://linear.app/x/one>), two",
  );
});

test("a queued split keeps an earlier issue and starts only the remaining part once", async () => {
  const { db, item, tracker } = await workspace();
  const parent = await item("before");
  expect((await parent.propose(["One", "Two"])).isError).toBeUndefined();
  const [split] = await splitOf(db, "before");
  const question = (await db.run((q) => getQuestionSteps(q, split!.questionId!)))!;
  await db.transaction((q) => decideIssueSplitSteps(q, split!.id, "approved", "ann"));
  const key = "split:" + split!.id;
  const earlier = subIssueId(key, 0);
  tracker.epics.set("issue-before", {
    ...tracker.epics.get("issue-before")!,
    subIssues: [{ linearIssueId: earlier, identifier: "OLD-1", title: "Existing" }],
  });
  await db.transaction((q) =>
    applyWorkItemEventSteps(q, "before", "answer_completed", { now: 20 }),
  );
  await enqueueOutboxOnce(db, {
    target: "linear",
    op: "linear.split",
    orderingKey: "session-before",
    idempotencyKey: key,
    payload: { splitId: split!.id, itemId: "before", sessionId: "session-before" },
    now: 20,
  });
  await db.transaction((q) =>
    answerSplitSteps(q, { ...question, answer: "approve", answeredBy: "ann" }, 21),
  );
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "before"))).toEqual([]);
  const row = (await db.run((q) => listOutboxSteps(q, "session-before"))).find(
    (r) => r.op === "linear.split",
  )!;
  for (let i = 0; i < 2; i++)
    await deliverLinearOutbox(row, tracker, async () => {}, undefined, db);
  const parts = await db.run((q) => splitPartsSteps(q, split!.id));
  expect(parts).toHaveLength(2);
  expect(parts[0]!.id).toBe(earlier);
  expect(await db.run((q) => listItemBlockerNodesSteps(q, { id: parts[1]!.id }))).toEqual([
    { kind: "linear", ref: earlier },
  ]);
  expect(tracker.subIssueRequests).toEqual([]);
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "before"))).toHaveLength(1);
});

test("native split retries safely", async () => {
  const { db, native } = await workspace();
  const parent = await native("native");
  expect((await parent.propose(["Add the sort key", "Sort the list"])).isError).toBeUndefined();
  expect(parent.asked).toEqual([parent.run.id]);
  const [split] = await splitOf(db, "native");
  const question = (await db.run((q) => getQuestionSteps(q, split!.questionId!)))!;
  const answer = () =>
    db.transaction((q) =>
      answerSplitSteps(q, { ...question, answer: splitApprove(2), answeredBy: "ann" }, 20),
    );
  await answer();
  await answer();
  const children = await db.run((q) => listWorkGroupChildrenSteps(q, "native"));
  expect(children).toHaveLength(2);
  const records = await Promise.all(
    children.map((child) => db.run((q) => getWorkItemSteps(q, child.id))),
  );
  expect(records.map((record) => record!.state)).toEqual(["queued", "queued"]);
  expect(
    records.every(
      (record) =>
        record!.linearIssueId === null && record!.sessionKey === null && record!.issue === null,
    ),
  ).toBe(true);
  expect(await db.run((q) => listItemBlockerNodesSteps(q, { id: children[1]!.id }))).toEqual([
    { kind: "item", ref: children[0]!.id },
  ]);
  const outbox = await db.run((q) => q.all(q.orm.select().from(q.t.outbox)));
  expect(outbox).toEqual([]);
  const items = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(3);
});

test("a native split refuses a title over 200 characters before asking", async () => {
  const { db, native } = await workspace();
  const parent = await native("native-long-title");
  const long = "A".repeat(101) + " " + "title".repeat(20);
  expect(long.length).toBeGreaterThan(200);
  expect(await parent.propose([long])).toEqual({
    text: "Keep the title under 200 characters.",
    isError: true,
  });
  expect(await splitOf(db, "native-long-title")).toEqual([]);
  expect(parent.asked).toEqual([]);
});

test("a native split approval refuses a repository that was disconnected", async () => {
  const { db, native } = await workspace();
  const parent = await native("native-disconnected");
  await parent.propose(["One"]);
  const [split] = await splitOf(db, "native-disconnected");
  await db.run((q) => q.exec(q.orm.delete(q.t.repositoryCatalog)));
  const question = (await db.run((q) => getQuestionSteps(q, split!.questionId!)))!;
  await expect(
    db.transaction((q) =>
      answerSplitSteps(q, { ...question, answer: splitApprove(1), answeredBy: "ann" }, 20),
    ),
  ).rejects.toThrow("acme/app is not a repository this workspace has connected.");
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "native-disconnected"))).toEqual([]);
  expect((await splitOf(db, "native-disconnected"))[0]!.status).toBe("asked");
});

test("splits do not treat an outside non-Linear issue as native work", async () => {
  const { db, native, settings } = await workspace();
  const parent = await native("other-source");
  const external = {
    ...parent.record,
    issue: { provider: "github", externalId: "99", key: "GH-99" },
  };
  expect(await splitLimit(db, null, external, settings)).toBe(0);
  expect(
    await splitToolsFor({
      store: db,
      tracker: null,
      item: external,
      runId: parent.run.id,
      repository: "acme/app",
      settings,
      now: () => 10,
      onProposed: () => {},
    }),
  ).toBeUndefined();
});

test("a native split rechecks the owner or admin before creating children", async () => {
  const { db, native } = await workspace();
  const parent = await native("native-owner");
  await parent.propose(["One"]);
  const [split] = await splitOf(db, "native-owner");
  await db.run(function* (q) {
    yield* putWorkspaceUserSteps(q, { id: "bob", linearUserId: "bob", name: "Bob", email: "b@x" });
    yield* syncWorkspaceMemberSteps(q, {
      workspaceId: "ws",
      userId: "bob",
      role: "member",
      active: true,
      teamIds: [],
      now: 1,
    });
  });
  const question = (await db.run((q) => getQuestionSteps(q, split!.questionId!)))!;
  await expect(
    db.transaction((q) =>
      answerSplitSteps(q, { ...question, answer: splitApprove(1), answeredBy: "paws:bob" }, 20),
    ),
  ).rejects.toThrow("Paws could not tell who may start this split's work.");
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "native-owner"))).toEqual([]);
  expect((await splitOf(db, "native-owner"))[0]!.status).toBe("asked");
});

test("a rejected native split creates no children and a stale acceptance does nothing", async () => {
  const { db, native } = await workspace();
  const parent = await native("native-reject");
  await parent.propose(["One", "Two"]);
  const [split] = await splitOf(db, "native-reject");
  const question = (await db.run((q) => getQuestionSteps(q, split!.questionId!)))!;
  await db.transaction((q) =>
    answerSplitSteps(q, { ...question, answer: "Keep as one issue", answeredBy: "ann" }, 20),
  );
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "native-reject"))).toEqual([]);
  expect((await db.run((q) => getWorkItemSteps(q, "native-reject")))!.state).toBe("queued");
  await db.transaction((q) =>
    answerSplitSteps(q, { ...question, answer: splitApprove(2), answeredBy: "ann" }, 30),
  );
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "native-reject"))).toEqual([]);
});

test("a native split parent closes only after every child merges", async () => {
  const { db, native } = await workspace();
  const parent = await native("native-parent");
  const dependent = await native("native-dependent");
  await db.transaction((q) =>
    saveItemDependenciesSteps(q, dependent.record.id, [{ kind: "item", ref: parent.record.id }]),
  );
  await parent.propose(["One", "Two"]);
  const [split] = await splitOf(db, "native-parent");
  const question = (await db.run((q) => getQuestionSteps(q, split!.questionId!)))!;
  await db.transaction((q) =>
    answerSplitSteps(q, { ...question, answer: splitApprove(2), answeredBy: "ann" }, 20),
  );
  const children = await db.run((q) => listWorkGroupChildrenSteps(q, "native-parent"));
  expect(children).toHaveLength(2);
  expect(await db.run((q) => blockingIssuesSteps(q, "native-dependent"))).toEqual([
    parent.record.key,
  ]);
  const closedAt = () =>
    db.run((q) =>
      q.one(
        q.orm
          .select({ closedAt: q.t.issueSplit.closedAt })
          .from(q.t.issueSplit)
          .where(eq(q.t.issueSplit.id, split!.id)),
      ),
    );
  for (const [index, child] of children.entries()) {
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ state: "merge_queue" })
          .where(eq(q.t.workItem.id, child.id)),
      ),
    );
    await recordConfirmedRemoteMerge(db, {
      ...{
        itemId: child.id,
        repositoryOwner: "acme",
        repositoryName: "app",
        pullNumber: index + 1,
      },
      ...{ pullUrl: null, mergeSha: "abc", confirmedAt: 50 },
    });
    await completeMergedItem(db, { itemId: child.id, now: 60 });
    if (index === 0) {
      expect((await closedAt())?.closedAt).toBeNull();
      expect(await db.run((q) => blockingIssuesSteps(q, "native-dependent"))).toEqual([
        parent.record.key,
      ]);
    }
  }
  expect((await closedAt())?.closedAt).toBe(60);
  expect(await db.run((q) => blockingIssuesSteps(q, "native-dependent"))).toEqual([]);
});

test.each(["retry", "unsupported", "closed", "cancelled", "completed"])(
  "plugin split holds the parent while parts are open: %s",
  async (mode) => {
    const { db, native, settings } = await workspace();
    const parent = await native("plugin-parent", true);
    expect(await splitLimit(db, null, parent.record, settings)).toBe(settings.maxSubIssues);
    const provider = createFakeIssueProvider({ instance: "fake" });
    provider.addIssue({ externalId: "parent", key: "FAKE-1", title: "Parent" });
    if (mode === "unsupported") delete provider.fileFollowUps;
    else {
      const file = provider.fileFollowUps!;
      let first = true;
      provider.fileFollowUps = async (request) => {
        const issues = await file(request);
        if (!first) return issues;
        first = false;
        return issues.slice(1);
      };
    }
    const wire = await wireSources(db, {
      issueProviders: [{ instance: "fake", definition: fakeIssueProviderDefinition, provider }],
    });
    const clock = new FakeClock(Date.now());
    const flush = async () => {
      const outbox = new OutboxDispatcher(db, clock, { claims: true, backoffBaseMs: 1 });
      outbox.setHandler(async () => {});
      outbox.setTargetHandler(ISSUE_SOURCE_TARGET, wire.deliverIssueUpdate);
      for (let i = 0; i < 6; i++) {
        clock.advance(60000);
        await outbox.tick();
        await outbox.idle();
      }
    };
    try {
      await parent.propose(["One", "Two"]);
      const [split] = await splitOf(db, parent.record.id);
      const question = (await db.run((q) => getQuestionSteps(q, split!.questionId!)))!;
      const approve = () =>
        db.transaction((q) =>
          answerSplitSteps(q, { ...question, answer: splitApprove(2), answeredBy: "ann" }, 20),
        );
      await approve();
      await approve();
      const children = await db.run((q) => listWorkGroupChildrenSteps(q, parent.record.id));
      expect(children).toHaveLength(2);
      const status = () => provider.statuses.filter((x) => x.externalId === "parent");
      await flush();
      expect(provider.filed.size).toBe(0);
      const replies = await db.run((q) =>
        sessionActivitySteps(q, { itemId: parent.record.id, sessionIds: [] }),
      );
      expect(replies.filter((r) => r.body.includes("/dashboard/issues/"))).toHaveLength(1);
      const linked = await Promise.all(
        children.map((child) => db.run((q) => getWorkItemSteps(q, child.id))),
      );
      expect(linked.map((row) => row?.issue)).toEqual([null, null]);
      expect(status()).toEqual([]);
      if (mode === "closed") {
        provider.record({ externalId: "parent", event: "issue_closed", outcome: "cancelled" });
        await wire.intake.pollOnce("fake");
        await wire.intake.drain();
      }
      for (const [index, child] of children.entries()) {
        expect(status()).toEqual([]);
        if (mode === "cancelled")
          await db.transaction((q) => applyWorkItemEventSteps(q, child.id, "cancel", { now: 100 }));
        else {
          await db.transaction(function* (q) {
            yield* applyWorkItemEventSteps(q, child.id, "dispatched", { now: 100 });
            if (mode === "completed")
              yield* applyWorkItemEventSteps(q, child.id, "answer_completed", { now: 110 });
            else {
              yield* applyWorkItemEventSteps(q, child.id, "turn_ended", { now: 110 });
              yield* applyWorkItemEventSteps(q, child.id, "closeout_accepted", { now: 120 });
            }
          });
          if (mode !== "completed") {
            await recordConfirmedRemoteMerge(db, {
              itemId: child.id,
              repositoryOwner: "acme",
              repositoryName: "app",
              pullNumber: index + 1,
              pullUrl: null,
              mergeSha: "abc",
              confirmedAt: 130,
            });
            expect((await completeMergedItem(db, { itemId: child.id, now: 140 }))?.state).toBe(
              "merged",
            );
          }
        }
        await flush();
      }
      const unmerged = mode === "cancelled" || mode === "completed";
      expect((await splitOf(db, parent.record.id))[0]?.closedAt).toBe(unmerged ? null : 140);
      expect(status().map((x) => x.status)).toEqual(mode === "closed" || unmerged ? [] : ["done"]);
    } finally {
      await wire.intake.stop();
    }
  },
);

async function queuedLegacyPart(existing: boolean | "second") {
  const f = await workspace({ approvalsBeforeAuto: 0 });
  const parent = await f.item("older");
  await parent.propose(existing === "second" ? ["Add tests", "One"] : ["One"]);
  const [split] = await splitOf(f.db, "older");
  const key = "split:" + split!.id;
  const earlier = subIssueId(key, existing === "second" ? 1 : 0);
  if (existing)
    f.tracker.epics.set("issue-older", {
      ...f.tracker.epics.get("issue-older")!,
      subIssues: [{ linearIssueId: earlier, identifier: "OLD-2", title: "One" }],
    });
  await f.db.transaction((q) =>
    applyWorkItemEventSteps(q, "older", "answer_completed", { now: 22 }),
  );
  await enqueueOutboxOnce(f.db, {
    target: "linear",
    op: "linear.split",
    orderingKey: "session-older",
    idempotencyKey: key,
    payload: { splitId: split!.id, itemId: "older", sessionId: "session-older" },
    now: 23,
  });
  const messages = () => f.db.run((q) => listOutboxSteps(q, "session-older"));
  const row = (await messages()).find((r) => r.op === "linear.split")!;
  const deliver = (context?: Parameters<typeof deliverLinearOutbox>[3]) =>
    deliverLinearOutbox(row, f.tracker, async () => {}, context, f.db);
  return { ...f, earlier, messages, deliver };
}

test.each(["before", "after", "other"])(
  "an imported Linear part merged %s queued recovery is scoped to its workspace",
  async (when) => {
    const { db, native, settings, earlier, deliver, messages } = await queuedLegacyPart(true);
    const { record } = await native("imported", true);
    await db.transaction(function* (q) {
      yield* q.exec(
        q.orm
          .update(q.t.workItem)
          .set({
            issueProvider: "linear",
            issueInstance: "linear",
            issueExternalId: earlier,
            issueKey: "OLD-2",
            teamId: "pas",
            state: "merge_queue",
          })
          .where(eq(q.t.workItem.id, record.id)),
      );
      if (when === "other")
        yield* q.exec(
          q.orm
            .update(q.t.workStart)
            .set({ workspaceId: "other" })
            .where(eq(q.t.workStart.itemId, record.id)),
        );
    });
    const merge = async () => {
      await recordConfirmedRemoteMerge(db, {
        itemId: record.id,
        repositoryOwner: "acme",
        repositoryName: "app",
        pullNumber: 11,
        pullUrl: null,
        mergeSha: "commit",
        confirmedAt: 30,
      });
      await completeMergedItem(db, { itemId: record.id, now: 31 });
    };
    if (when === "before") await merge();
    await deliver();
    const imported = await db.run((q) => getWorkItemSteps(q, record.id));
    if (when !== "other") expect(await splitLimit(db, null, imported!, settings)).toBe(0);
    if (when !== "before") await merge();
    await deliver();
    expect((await messages()).filter((row) => row.op === "status")).toHaveLength(
      when === "other" ? 0 : 1,
    );
  },
);

test("a refused split keeps the earlier part in place and cannot close on its merge alone", async () => {
  const { db, earlier, deliver, messages } = await queuedLegacyPart("second");
  await db.run((q) =>
    syncWorkspaceMemberSteps(q, {
      workspaceId: "ws",
      userId: "ann",
      role: "member",
      active: false,
      teamIds: [],
      now: 30,
    }),
  );
  await deliver();
  expect(await db.transaction((q) => closeMergedSplitSteps(q, earlier, 40))).toBeNull();
  await deliver();
  const [split] = await splitOf(db, "older");
  expect(split!.closedAt).toBeNull();
  expect(await db.run((q) => splitPartsSteps(q, split!.id))).toMatchObject([
    { id: earlier, position: 1, mergedAt: 40 },
  ]);
  const replies = (await messages()).filter((r) => r.idempotencyKey.startsWith("split-filed:"));
  expect(replies).toHaveLength(1);
  expect((replies[0]!.payload as { body: string }).body).toContain("Add tests");
});

test("redelivery after membership returns cannot undo a refused split", async () => {
  const { db, deliver, messages } = await queuedLegacyPart(false);
  const setMember = (active: boolean) =>
    db.run((q) =>
      syncWorkspaceMemberSteps(q, {
        workspaceId: "ws",
        userId: "ann",
        role: "member",
        active,
        teamIds: active ? ["pas"] : [],
        now: active ? 50 : 30,
      }),
    );
  await setMember(false);
  await deliver();
  expect(
    (await messages()).filter((r) => r.idempotencyKey.startsWith("split-filed:")),
  ).toHaveLength(1);
  await setMember(true);
  await deliver();
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "older"))).toHaveLength(0);
});

test("a superseded split cannot start work after the tracker read", async () => {
  const { db, deliver } = await queuedLegacyPart(false);
  let current = true;
  await expect(
    deliver({
      signal: new AbortController().signal,
      isCurrent: async () => true,
      *isCurrentSteps(q) {
        const result = current && (yield* getWorkItemSteps(q, "older"))?.state === "completed";
        current = false;
        return result;
      },
    }),
  ).rejects.toThrow("superseded");
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "older"))).toHaveLength(0);
});

test("a filed split cannot be replayed against a changed parent", async () => {
  const { db, deliver } = await queuedLegacyPart(true);
  await deliver();
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workItem)
        .set({ linearIssueId: "replacement" })
        .where(eq(q.t.workItem.id, "older")),
    ),
  );
  await expect(deliver()).rejects.toThrow("Split parent changed");
});
