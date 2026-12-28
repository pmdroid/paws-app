import { afterEach, beforeEach, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { githubIssuesDefinition, jiraIssueSourceDefinition } from "./plugin-sources";
import { FakeClock } from "../src/core";
import {
  enqueueOutboxOnceSteps,
  getWorkItem,
  linkFollowUpIssueSteps,
  sessionActivitySteps,
  ISSUE_SOURCE_TARGET,
  OutboxDispatcher,
  workStartSteps,
  type Db,
} from "../src/db";
import { saveFollowUpsSteps, type FollowUpKind } from "../src/follow-ups";
import { createFakeTracker, createLinearIssueProvider } from "../packages/plugin-linear/src/linear";
import {
  createFakeIssueProvider,
  fakeIssueProviderDefinition,
  type FakeIssueProvider,
} from "../src/plugins";
import { keepLeftForLaterSteps } from "../src/loop";
import { dismissWork, startWork } from "../src/work-start";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { wireSources } from "./wire-sources";

const ADA = { workspaceId: "workspace", userId: "ada" };
const DRAFTS = [
  { title: "Add the key", description: "Store it.", acceptanceCriteria: ["Stored"], blockedBy: [] },
  { title: "Sort", description: "Sort by it.", acceptanceCriteria: ["Sorted"], blockedBy: [0] },
];

let store: { db: Db; close(): Promise<void> };
let provider: FakeIssueProvider;
let wired: Awaited<ReturnType<typeof wireSources>>;
let outbox: OutboxDispatcher;
let clock: FakeClock;

beforeEach(async () => {
  store = await tempStore();
  await seed(
    store.db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "ada", linearUserId: "linear-ada", name: "Ada", email: "ada@example.test" }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        ...{ workspaceId: "workspace", userId: "ada", role: "admin", source: "manual" },
        ...{ active: 1, checkedAt: 1 },
      }),
  );
  provider = createFakeIssueProvider({ instance: "fake" });
  provider.users.set("actor", { id: "actor", name: "Ada", email: "ada@example.test" });
  wired = await wireSources(store.db, {
    issueProviders: [{ instance: "fake", definition: fakeIssueProviderDefinition, provider }],
  });
  clock = new FakeClock(Date.now() + 1_000);
  outbox = new OutboxDispatcher(store.db, clock, { claims: true, backoffBaseMs: 1 });
  outbox.setHandler(async () => {});
  outbox.setTargetHandler(ISSUE_SOURCE_TARGET, wired.deliverIssueUpdate);
});

afterEach(async () => {
  await wired.intake.stop();
  await store.close();
});

const items = () =>
  store.db.run((q) =>
    q.all(
      q.orm
        .select({ id: q.t.workItem.id, issue: q.t.workItem.issueKey, state: q.t.workItem.state })
        .from(q.t.workItem)
        .orderBy(asc(q.t.workItem.createdAt), asc(q.t.workItem.id)),
    ),
  );

async function delegate(externalId: string) {
  provider.record({ externalId, event: "start_requested", actorId: "actor" });
  await wired.intake.pollOnce("fake");
  await wired.intake.drain();
}

async function deliver() {
  for (let pass = 0; pass < 6; pass += 1) {
    clock.advance(60 * 60_000);
    await outbox.tick();
    await outbox.idle();
  }
}

async function followUps(kind: FollowUpKind = "plan") {
  provider.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Plan the sort" });
  await delegate("iss-1");
  const origin = (await items())[0]!.id;
  const savedAt = Date.now();
  const save = () =>
    store.db.transaction((q) =>
      saveFollowUpsSteps(q, {
        ...{ originItemId: origin, kind, key: `${kind}:1`, drafts: DRAFTS, now: savedAt },
      }),
    );
  const saved = await save();
  if (!saved.ok) throw new Error(saved.refusal.message);
  return {
    origin,
    ids: saved.items.map((item) => item.id),
    keys: saved.items.map((i) => i.identifier),
    save,
  };
}

for (const definition of [jiraIssueSourceDefinition, githubIssuesDefinition]) {
  for (const active of [true, false]) {
    test(`${definition.name} keeps remaining work in the session with active member ${active}`, async () => {
      await wired.intake.stop();
      const instance = definition.name;
      provider = createFakeIssueProvider({ instance });
      provider.users.set("actor", { id: "actor", name: "Ada", email: "ada@example.test" });
      wired = await wireSources(store.db, { issueProviders: [{ instance, definition, provider }] });
      outbox.setTargetHandler(ISSUE_SOURCE_TARGET, wired.deliverIssueUpdate);
      provider.addIssue({ externalId: "iss", key: "X-1", title: "Work" });
      provider.record({ externalId: "iss", event: "start_requested", actorId: "actor" });
      await wired.intake.pollOnce(instance);
      await wired.intake.drain();
      const origin = (await getWorkItem(store.db, (await items())[0]!.id))!;
      expect(origin.sessionKey).toBeNull();
      if (!active)
        await seed(store.db, (q) => q.orm.update(q.t.workspaceMember).set({ active: 0 }));
      for (let i = 0; i < 2; i++)
        await store.db.transaction((q) => keepLeftForLaterSteps(Date.now)(q, origin, DRAFTS));
      await deliver();
      const responses = await store.db.run((q) =>
        sessionActivitySteps(q, { itemId: origin.id, sessionIds: [] }),
      );
      const replies = responses.filter((r) => r.sourceKey.startsWith("reply:remaining:"));
      expect(replies).toHaveLength(1);
      expect(replies[0]!.body).toContain(active ? "/dashboard/issues/" : "Store it.");
      expect(await items()).toHaveLength(active ? 3 : 1);
      expect(provider.issues.size).toBe(1);
    });
  }
}

test("a plan keeps its steps and keys in Paws, once", async () => {
  const { ids, keys, save } = await followUps();
  await save();
  await deliver();
  expect(provider.issues.size).toBe(1);
  const works = await Promise.all(ids.map((id) => getWorkItem(store.db, id)));
  expect(works.map((work) => work?.title)).toEqual(DRAFTS.map((d) => d.title));
  expect(works.map((work) => work?.key)).toEqual(keys);
  expect(works.map((work) => work?.issue)).toEqual([null, null]);
  expect(works.map((work) => work?.state)).toEqual(["proposed", "proposed"]);
});

test("a source gets no new issues for work left after a merge", async () => {
  const { ids, save } = await followUps("left_for_later");
  await save();
  await deliver();
  expect(provider.issues.size).toBe(1);
  for (const id of ids) expect((await getWorkItem(store.db, id))?.issue).toBeNull();
});

test("a finding stays in Paws and never sends a draft to its source", async () => {
  const { ids } = await followUps("finding");
  await deliver();
  expect(provider.issues.size).toBe(1);
  for (const id of ids) expect((await getWorkItem(store.db, id))?.issue).toBeNull();
});

async function previouslyFiled(ids: string[]) {
  for (const [i, id] of ids.entries()) {
    const issue = {
      provider: "fake-issues",
      externalId: "filed-" + (i + 1),
      key: "FILED-" + (i + 1),
    };
    provider.addIssue({ ...issue, title: "Add the key" });
    await store.db.transaction((q) => linkFollowUpIssueSteps(q, id, "fake", issue));
  }
}

test("delegating a filed issue starts the work Paws already keeps for it", async () => {
  const { ids } = await followUps("finding");
  await previouslyFiled(ids);
  await delegate("filed-1");
  expect((await items()).length).toBe(3);
  expect((await getWorkItem(store.db, ids[0]!))?.state).toBe("queued");
  expect(await store.db.run((q) => workStartSteps(q, ids[0]!))).toMatchObject({ startedBy: "ada" });
});

test("an issue delegated before Paws links it keeps its own work", async () => {
  const { ids } = await followUps("finding");
  provider.addIssue({ externalId: "filed-1", key: "FILED-1", title: "Add the key" });
  await delegate("filed-1");
  await previouslyFiled(ids);
  expect((await getWorkItem(store.db, ids[0]!))?.issue).toBeNull();
  expect((await getWorkItem(store.db, ids[1]!))?.issue?.key).toBe("FILED-2");
});

test("closing a filed issue closes the work that waits in Paws", async () => {
  const { ids } = await followUps("finding");
  await previouslyFiled(ids);
  provider.record({ externalId: "filed-1", event: "issue_closed", outcome: "cancelled" });
  await wired.intake.pollOnce("fake");
  await wired.intake.drain();
  expect((await getWorkItem(store.db, ids[0]!))?.state).toBe("cancelled");
  expect((await getWorkItem(store.db, ids[1]!))?.state).toBe("proposed");
});

test("nothing is filed once a person has decided on every follow-up", async () => {
  const { ids } = await followUps("left_for_later");
  await dismissWork(store.db, { actor: ADA, itemId: ids[0]!, now: clock.now() });
  const started = await startWork(store.db, { actor: ADA, itemId: ids[1]!, now: clock.now() });
  expect(started.ok).toBe(true);
  await deliver();
  expect(provider.issues.size).toBe(1);
});

test("a source that can't file issues leaves the follow-ups in Paws", async () => {
  expect("fileFollowUps" in provider).toBe(false);
  const { ids } = await followUps();
  await deliver();
  expect((await getWorkItem(store.db, ids[0]!))?.issue).toBeNull();
  const waiting = await store.db.run((q) =>
    q.all(q.orm.select().from(q.t.outbox).where(eq(q.t.outbox.op, "follow_ups"))),
  );
  expect(waiting).toEqual([]);
});

test("Linear exposes no method for filing plan steps or findings", async () => {
  const linear = createLinearIssueProvider({
    tracker: createFakeTracker(),
    webhookSecret: async () => null,
    connection: async () => ({ connected: true }),
  });
  expect("fileFollowUps" in linear).toBe(false);
});

test("an older plugin loads but queued findings never call its filing method", async () => {
  let calls = 0;
  await wired.intake.stop();
  const legacy = Object.assign(provider, {
    async fileFollowUps() {
      calls++;
      return [];
    },
  });
  wired = await wireSources(store.db, {
    issueProviders: [
      { instance: "fake", definition: fakeIssueProviderDefinition, provider: legacy },
    ],
  });
  outbox.setTargetHandler(ISSUE_SOURCE_TARGET, wired.deliverIssueUpdate);
  const { ids, origin } = await followUps("finding");
  await store.db.transaction((q) =>
    enqueueOutboxOnceSteps(q, {
      target: ISSUE_SOURCE_TARGET,
      op: "follow_ups",
      orderingKey: origin,
      idempotencyKey: "old-finding",
      payload: {
        itemId: origin,
        instance: "fake",
        externalId: "iss-1",
        update: {
          kind: "follow_ups",
          key: "finding:1",
          from: "finding",
          repository: null,
          drafts: DRAFTS,
          itemIds: ids,
        },
      },
    }),
  );
  await deliver();
  expect(calls).toBe(0);
  expect(
    await store.db.run((q) =>
      q.one(
        q.orm
          .select({ status: q.t.outbox.status })
          .from(q.t.outbox)
          .where(eq(q.t.outbox.idempotencyKey, "old-finding")),
      ),
    ),
  ).toEqual({ status: "sent" });
  for (const id of ids)
    expect(await getWorkItem(store.db, id)).toMatchObject({ state: "proposed", issue: null });
});
