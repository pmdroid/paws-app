import { afterEach, expect, test } from "bun:test";
import { wireSources } from "../../test/wire-sources";
import { FakeClock } from "../core";
import { createFakeIssueProvider, fakeIssueProviderDefinition } from "../plugins";
import { eq } from "drizzle-orm";
import {
  completeMergedItem,
  enqueueOutboxOnce,
  sessionActivitySteps,
  applyWorkItemEventSteps,
  OutboxDispatcher,
  ISSUE_SOURCE_TARGET,
  getWorkItemSteps,
  insertRunSteps,
  listItemBlockerNodesSteps,
  listWorkGroupChildrenSteps,
  putWorkspaceUserSteps,
  recordConfirmedRemoteMerge,
  saveItemDependenciesSteps,
  syncWorkspaceMemberSteps,
  unfiledAutoSplitSteps,
  type Db,
} from "../db";
import { blockingIssuesSteps } from "../intake";
import { DEFAULT_SPLIT_SETTINGS, type SplitSettings } from "../repository-config";
import { getQuestionSteps, pawsAnswererId } from "../questions";
import {
  answerSplitSteps,
  fileAutoSplitSteps,
  splitApprove,
  splitLimit,
  splitToolsFor,
} from "./issue-split";
import { insertWorkItemSteps, withoutForeignKeys } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { postedTexts } from "../../test/start-work";

const stores: { close(): Promise<void> }[] = [];
afterEach(() => Promise.all(stores.splice(0).map((store) => store.close())));

const ann = pawsAnswererId("ann");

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
  const item = async (id: string, plugin = false) => {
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
          idempotencyKey: `start:${id}`,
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
  return { db, item, settings };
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
      answerSplitSteps(q, { ...question, answer: splitApprove(2), answeredBy: ann }, 20),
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
  const children = await db.run((q) => listWorkGroupChildrenSteps(q, "c"));
  expect(children.map((child) => child.state)).toEqual(["queued", "queued"]);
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

test("a part of a split cannot split, and its rounds question offers no Split", async () => {
  const { item, db, settings } = await workspace({ approvalsBeforeAuto: 0 });
  const parent = await item("parent");
  await parent.propose(["One"]);
  expect(await db.transaction((q) => fileAutoSplitSteps(q, "parent", 30))).toBe(true);
  const [child] = await db.run((q) => listWorkGroupChildrenSteps(q, "parent"));
  const run = await db.run((q) => insertRunSteps(q, { itemId: child!.id, now: 40 }));
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workItem)
        .set({ state: "running", currentRunId: run.id })
        .where(eq(q.t.workItem.id, child!.id)),
    ),
  );
  const record = (await db.run((q) => getWorkItemSteps(q, child!.id)))!;
  const tools = await splitToolsFor({
    ...{ store: db, item: record, runId: run.id, repository: "acme/app", settings },
    now: () => 50,
    onProposed: () => {},
  });
  expect(
    await tools!.call("propose_split", { sameFiles: true, subIssues: [part("Smaller")] }),
  ).toEqual({
    text: "This issue is a sub-issue, and a sub-issue cannot be split.",
    isError: true,
  });
  expect(await splitLimit(db, record, settings)).toBe(0);
});

test("disabled means no split is offered", async () => {
  const { db, item, settings } = await workspace({ enabled: false });
  const a = await item("a");
  expect(a.tools).toBeUndefined();
  expect(await splitLimit(db, a.record, settings)).toBe(0);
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
      orderingKey: parent.record.sessionId,
      idempotencyKey: `${key}:${split!.id}`,
      payload: { splitId: split!.id, itemId: "restarted", sessionId: parent.record.sessionId },
      now: 20,
    });
    expect(await db.transaction((q) => fileAutoSplitSteps(q, "restarted", 30))).toBe(false);
    expect(await db.run((q) => listWorkGroupChildrenSteps(q, "restarted"))).toEqual([]);
  });
}

test("an approved split starts its parts once, also when the answer is applied twice", async () => {
  const { db, item } = await workspace();
  const parent = await item("split-parent");
  expect((await parent.propose(["Add the sort key", "Sort the list"])).isError).toBeUndefined();
  expect(parent.asked).toEqual([parent.run.id]);
  const [split] = await splitOf(db, "split-parent");
  const question = (await db.run((q) => getQuestionSteps(q, split!.questionId!)))!;
  const answer = () =>
    db.transaction((q) =>
      answerSplitSteps(q, { ...question, answer: splitApprove(2), answeredBy: ann }, 20),
    );
  await answer();
  await answer();
  const children = await db.run((q) => listWorkGroupChildrenSteps(q, "split-parent"));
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

test("a split refuses a title over 200 characters before asking", async () => {
  const { db, item } = await workspace();
  const parent = await item("long-title");
  const long = "A".repeat(101) + " " + "title".repeat(20);
  expect(long.length).toBeGreaterThan(200);
  expect(await parent.propose([long])).toEqual({
    text: "Keep the title under 200 characters.",
    isError: true,
  });
  expect(await splitOf(db, "long-title")).toEqual([]);
  expect(parent.asked).toEqual([]);
});

test("a split approval refuses a repository that was disconnected", async () => {
  const { db, item } = await workspace();
  const parent = await item("disconnected");
  await parent.propose(["One"]);
  const [split] = await splitOf(db, "disconnected");
  await db.run((q) => q.exec(q.orm.delete(q.t.repositoryCatalog)));
  const question = (await db.run((q) => getQuestionSteps(q, split!.questionId!)))!;
  await expect(
    db.transaction((q) =>
      answerSplitSteps(q, { ...question, answer: splitApprove(1), answeredBy: ann }, 20),
    ),
  ).rejects.toThrow("acme/app is not a repository this workspace has connected.");
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "disconnected"))).toEqual([]);
  expect((await splitOf(db, "disconnected"))[0]!.status).toBe("asked");
});

test("splits are not offered for an outside issue no installed tracker holds", async () => {
  const { db, item, settings } = await workspace();
  const parent = await item("other-source");
  const external = {
    ...parent.record,
    issue: { provider: "github", externalId: "99", key: "GH-99" },
  };
  expect(await splitLimit(db, external, settings)).toBe(0);
  expect(
    await splitToolsFor({
      store: db,
      item: external,
      runId: parent.run.id,
      repository: "acme/app",
      settings,
      now: () => 10,
      onProposed: () => {},
    }),
  ).toBeUndefined();
});

test("a split rechecks the owner or admin before creating children", async () => {
  const { db, item } = await workspace();
  const parent = await item("owner");
  await parent.propose(["One"]);
  const [split] = await splitOf(db, "owner");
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
      answerSplitSteps(
        q,
        { ...question, answer: splitApprove(1), answeredBy: pawsAnswererId("bob") },
        20,
      ),
    ),
  ).rejects.toThrow("Paws could not tell who may start this split's work.");
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "owner"))).toEqual([]);
  expect((await splitOf(db, "owner"))[0]!.status).toBe("asked");
});

test("a rejected split creates no children and a stale acceptance does nothing", async () => {
  const { db, item } = await workspace();
  const parent = await item("reject");
  await parent.propose(["One", "Two"]);
  const [split] = await splitOf(db, "reject");
  const question = (await db.run((q) => getQuestionSteps(q, split!.questionId!)))!;
  await db.transaction((q) =>
    answerSplitSteps(q, { ...question, answer: "Keep as one issue", answeredBy: ann }, 20),
  );
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "reject"))).toEqual([]);
  expect((await db.run((q) => getWorkItemSteps(q, "reject")))!.state).toBe("queued");
  await db.transaction((q) =>
    answerSplitSteps(q, { ...question, answer: splitApprove(2), answeredBy: ann }, 30),
  );
  expect(await db.run((q) => listWorkGroupChildrenSteps(q, "reject"))).toEqual([]);
});

test("a split parent closes with links only after every part merges", async () => {
  const { db, item } = await workspace();
  const parent = await item("closing-parent");
  const dependent = await item("dependent");
  await db.transaction((q) =>
    saveItemDependenciesSteps(q, dependent.record.id, [{ kind: "item", ref: parent.record.id }]),
  );
  await parent.propose(["One", "Two"]);
  const [split] = await splitOf(db, "closing-parent");
  const question = (await db.run((q) => getQuestionSteps(q, split!.questionId!)))!;
  await db.transaction((q) =>
    answerSplitSteps(q, { ...question, answer: splitApprove(2), answeredBy: ann }, 20),
  );
  const children = await db.run((q) => listWorkGroupChildrenSteps(q, "closing-parent"));
  expect(children).toHaveLength(2);
  expect(await db.run((q) => blockingIssuesSteps(q, "dependent"))).toEqual([parent.record.key]);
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
      expect(await db.run((q) => blockingIssuesSteps(q, "dependent"))).toEqual([parent.record.key]);
    }
  }
  expect((await closedAt())?.closedAt).toBe(60);
  const [done] = (await postedTexts(db, "response")).filter(
    ({ itemId }) => itemId === parent.record.id,
  );
  expect(done!.body).toStartWith(`Every sub-issue of ${parent.record.key} merged: `);
  for (const { id } of children) {
    const { key } = (await db.run((q) => getWorkItemSteps(q, id)))!;
    expect(done!.body).toContain(`[${key}](<`);
  }
  expect(await db.run((q) => blockingIssuesSteps(q, "dependent"))).toEqual([]);
});

test.each(["retry", "unsupported", "closed", "cancelled", "completed"])(
  "plugin split holds the parent while parts are open: %s",
  async (mode) => {
    const { db, item, settings } = await workspace();
    const parent = await item("plugin-parent", true);
    expect(await splitLimit(db, parent.record, settings)).toBe(settings.maxSubIssues);
    const provider = createFakeIssueProvider({ instance: "fake" });
    provider.addIssue({ externalId: "parent", key: "FAKE-1", title: "Parent" });
    let calls = 0;
    if (mode !== "unsupported")
      Object.assign(provider, {
        async fileFollowUps() {
          calls++;
          return [];
        },
      });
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
          answerSplitSteps(q, { ...question, answer: splitApprove(2), answeredBy: ann }, 20),
        );
      await approve();
      await approve();
      const children = await db.run((q) => listWorkGroupChildrenSteps(q, parent.record.id));
      expect(children).toHaveLength(2);
      const status = () => provider.statuses.filter((x) => x.externalId === "parent");
      await flush();
      expect(calls).toBe(0);
      expect([...provider.issues.keys()]).toEqual(["parent"]);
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
