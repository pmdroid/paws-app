import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../src/core";
import { DAY, reminders, subscribeToReminders, sweepLiveness } from "./input-reminders";
import { dismissWork, reviseWork } from "../src/work-start";
import { afterEach, expect, test } from "bun:test";
import {
  createMcpGrantSteps,
  openPglite,
  postgresDb,
  listWaitsSteps,
  listOutbox,
  sessionActivitySteps,
  webhookEnvelopeForOrigin,
  type WebhookDelivery,
  getWorkItemSteps,
  itemOwnerUserIdSteps,
  mcpStartRequestSteps,
  needsInputSteps,
  pendingMcpStartRequestsSteps,
  revokeMcpGrantSteps,
  type Db,
} from "../src/db";
import {
  createLiveRuntimeReader,
  createLiveWorkWriter,
  decideMcpStart,
  type RuntimeReadScope,
} from "../src/outside-requests";
import { workspaceWebhookDeliverer } from "../src/workspace-webhooks";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { MCP_ADDRESS } from "./signed-in-plugins";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

const ORIGIN = "https://paws.example.test";
const readable = async () => true;

function scope(userId: string, extra: Partial<RuntimeReadScope> = {}): RuntimeReadScope {
  return {
    workspaceId: "workspace",
    userId,
    grantId: `grant-${userId}`,
    clientId: "client",
    repositories: ["acme/widgets"],
    sessions: null,
    write: true,
    startRepositories: [],
    ...extra,
  };
}

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  openStores.push(close);
  return seedStore(db);
}

async function seedStore(db: Db) {
  const member = (userId: string, role: string) => ({
    workspaceId: "workspace",
    userId,
    role,
    source: "invite",
    active: 1,
    checkedAt: 1,
  });
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values([
        { id: "ada", githubId: 1, name: "Ada", email: "ada@example.test" },
        { id: "bo", githubId: 2, name: "Bo", email: "bo@example.test" },
        { id: "ob", githubId: 3, name: "Ob", email: "ob@example.test" },
      ]),
    (q) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values([member("ada", "admin"), member("bo", "member"), member("ob", "observer")]),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 1,
      }),
    (q) =>
      q.orm.insert(q.t.mcpClient).values({
        workspaceId: "workspace",
        clientId: "client",
        kind: "registered",
        name: "Probe",
        redirectUris: ["http://127.0.0.1/callback"],
        createdAt: 1,
      }),
  );
  for (const userId of ["ada", "bo", "ob"])
    await db.transaction((q) =>
      createMcpGrantSteps(q, {
        address: MCP_ADDRESS,
        id: `grant-${userId}`,
        workspaceId: "workspace",
        userId,
        clientId: "client",
        label: "Probe",
        scopes: ["paws:runtime:read", "paws:work:write"],
        repositories: null,
        expiresAt: 10 * DAY,
        now: 1,
      }),
    );
  return db;
}

const work = {
  title: "Fix the widget count",
  brief: "The count is off by one.",
  repository: "acme/widgets",
  idempotencyKey: "client-key-1",
};

test("add_work saves a proposed item once per key and never starts it", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN, now: () => 100 });
  const first = await writer.addWork(scope("bo"), { ...work, labels: ["bug"] });
  const again = await writer.addWork(scope("bo"), { ...work, labels: ["bug"] });
  if ("refused" in first || "refused" in again) throw new Error("refused");
  expect(first).toMatchObject({ state: "proposed", created: true, repository: "acme/widgets" });
  expect(first.id).toMatch(/^PAWS-\d+$/);
  expect(first.url).toBe(`${ORIGIN}/dashboard/issues/${first.id}`);
  expect(first.notStored).toEqual(["labels"]);
  expect(again).toMatchObject({ id: first.id, created: false, replayed: true });
  const other = await writer.addWork(scope("ada"), work);
  if ("refused" in other) throw new Error("refused");
  expect(other.id).not.toBe(first.id);
});

test("the work shows to the MCP reader with no Linear app", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN, now: () => 100 });
  const added = await writer.addWork(scope("bo"), work);
  if ("refused" in added) throw new Error("refused");
  const reader = createLiveRuntimeReader({ store, linearClientId: () => null });
  const listed = await reader.listWork(scope("bo"));
  expect(listed.items).toEqual([
    {
      workItemId: expect.any(String),
      id: added.id,
      title: work.title,
      ...{ state: "waiting", reason: "start", step: null },
      project: null,
      blockers: [],
      status: expect.objectContaining({ means: "not_started" }),
    },
  ]);
  expect(await reader.listWork(scope("bo", { repositories: ["acme/other"] }))).toMatchObject({
    items: [],
  });
  expect((await reader.getWork(scope("bo"), added.id.toLowerCase()))?.issue.id).toBe(added.id);
});

test("started work shows once, with its question, with and without a Linear app", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN, readRepository: readable });
  const advance = scope("bo", { startRepositories: ["acme/widgets"] });
  const added = await writer.addWork(advance, work);
  if ("refused" in added) throw new Error("refused");
  await writer.startWork(advance, { id: added.id, idempotencyKey: "s1" });
  const started = await store.run((q) =>
    q.one(q.orm.select({ itemId: q.t.workStart.itemId }).from(q.t.workStart).limit(1)),
  );
  await seed(store, (q) =>
    q.orm.insert(q.t.question).values({
      id: "q1",
      itemId: started!.itemId,
      sessionId: "none",
      body: "Which way?",
      options: ["Left", "Right"],
      status: "open",
      createdAt: 2,
    }),
  );
  for (const clientId of [null, "linear-app"]) {
    const reader = createLiveRuntimeReader({ store, linearClientId: () => clientId, env: {} });
    const listed = await reader.listWork(scope("bo"));
    expect(listed.items.map((item) => item.id)).toEqual([added.id]);
    expect((await reader.getWork(scope("bo"), added.id))?.issue.timeline).toBeDefined();
    const { questions } = await reader.listQuestions(scope("bo"));
    expect(questions.map((question) => question.id)).toEqual(["q1"]);
  }
});

test("an observer and a repository outside the grant are refused", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN });
  expect(await writer.addWork(scope("ob"), work)).toMatchObject({ refused: true });
  expect(await writer.addWork(scope("bo"), { ...work, repository: "acme/secret" })).toMatchObject({
    refused: true,
  });
});

test("each add_work call leaves one audit record with ids and a fixed code only", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN, now: () => 100 });
  const added = await writer.addWork(scope("bo"), work);
  if ("refused" in added) throw new Error("refused");
  await writer.addWork(scope("bo"), { ...work, repository: "acme/secret", idempotencyKey: "k2" });
  await writer.addWork(scope("bo"), { ...work, idempotencyKey: "has space" });
  const rows = await store.run((q) =>
    q.all(
      q.orm
        .select({
          action: q.t.workspaceAccessAudit.action,
          subject: q.t.workspaceAccessAudit.subject,
        })
        .from(q.t.workspaceAccessAudit)
        .orderBy(q.t.workspaceAccessAudit.id),
    ),
  );
  const writes = rows
    .filter((row) => row.action.startsWith("mcp.write."))
    .map((row) => ({ action: row.action, subject: JSON.parse(row.subject ?? "null") }));
  const itemId = (await store.run((q) => q.all(q.orm.select().from(q.t.workItem))))[0]!.id;
  expect(writes).toEqual([
    {
      action: "mcp.write.accepted",
      subject: { connection: "grant-bo", tool: "add_work", item: itemId, error: null },
    },
    {
      action: "mcp.write.refused",
      subject: { connection: "grant-bo", tool: "add_work", item: null, error: "not_found" },
    },
    {
      action: "mcp.write.refused",
      subject: { connection: "grant-bo", tool: "add_work", item: null, error: "invalid_input" },
    },
  ]);
  expect(JSON.stringify(rows)).not.toContain(work.brief);
});

test("start_work asks a person once, and approving starts it with the asker as owner", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN, now: () => 100 });
  const added = await writer.addWork(scope("bo"), work);
  if ("refused" in added) throw new Error("refused");
  const asked = await writer.startWork(scope("bo"), { id: added.id, idempotencyKey: "s1" });
  const retried = await writer.startWork(scope("bo"), { id: added.id, idempotencyKey: "s1" });
  expect(asked).toMatchObject({ status: "requested", state: "proposed" });
  expect(asked.approvalUrl).toBe(added.url);
  expect(retried.status).toBe("requested");
  const pending = await store.run((q) => pendingMcpStartRequestsSteps(q, "workspace", "bo"));
  expect(pending).toHaveLength(1);
  const itemId = pending[0]!.itemId;

  expect(
    await decideMcpStart(store, {
      workspaceId: "workspace",
      deciderId: "ob",
      itemId,
      decision: "approve",
      readRepository: readable,
    }),
  ).toMatchObject({ ok: false, status: 403 });
  const decided = await decideMcpStart(store, {
    workspaceId: "workspace",
    deciderId: "ada",
    itemId,
    decision: "approve",
    readRepository: readable,
  });
  expect(decided).toMatchObject({ ok: true, item: { state: "queued" } });
  const owner = await store.run((q) => itemOwnerUserIdSteps(q, itemId));
  expect(owner).toBe("bo");
  expect((await store.run((q) => mcpStartRequestSteps(q, itemId)))?.resolution).toBe("approved");
  expect(await writer.startWork(scope("bo"), { id: added.id, idempotencyKey: "s1" })).toMatchObject(
    { status: "applied" },
  );
});

test("a refused start starts nothing", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN });
  const added = await writer.addWork(scope("bo"), work);
  if ("refused" in added) throw new Error("refused");
  await writer.startWork(scope("bo"), { id: added.id, idempotencyKey: "s1" });
  const [request] = await store.run((q) => pendingMcpStartRequestsSteps(q, "workspace", "bo"));
  const decided = await decideMcpStart(store, {
    workspaceId: "workspace",
    deciderId: "bo",
    itemId: request!.itemId,
    decision: "refuse",
    readRepository: readable,
  });
  expect(decided).toMatchObject({ ok: true, item: { state: "proposed" } });
  expect((await store.run((q) => getWorkItemSteps(q, request!.itemId)))?.state).toBe("proposed");
});

test("a repository approved in advance starts at once and opens no request", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN, readRepository: readable });
  const advance = scope("bo", { startRepositories: ["acme/widgets"] });
  const added = await writer.addWork(advance, work);
  if ("refused" in added) throw new Error("refused");
  expect(await writer.startWork(advance, { id: added.id, idempotencyKey: "s1" })).toMatchObject({
    status: "queued",
    state: "queued",
  });
  expect(await store.run((q) => pendingMcpStartRequestsSteps(q, "workspace", "bo"))).toEqual([]);
});

test("revoking the connection ends its pending start", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN });
  const added = await writer.addWork(scope("bo"), work);
  if ("refused" in added) throw new Error("refused");
  await writer.startWork(scope("bo"), { id: added.id, idempotencyKey: "s1" });
  const [request] = await store.run((q) => pendingMcpStartRequestsSteps(q, "workspace", "bo"));
  await store.transaction((q) =>
    revokeMcpGrantSteps(q, {
      workspaceId: "workspace",
      userId: "bo",
      grantId: "grant-bo",
      now: 200,
      reason: "member",
    }),
  );
  expect((await store.run((q) => mcpStartRequestSteps(q, request!.itemId)))?.resolution).toBe(
    "revoked",
  );
});

const needsInput = (store: Db, userId: string) =>
  store.run((q) => needsInputSteps(q, { workspaceId: "workspace", userId, sessionIds: [] }));

async function outboundCount(store: Db) {
  const rows = await store.run((q) => q.all(q.orm.select().from(q.t.outbox)));
  return rows.length;
}

test("a start that waits shows once in the asker's Needs your input list until it is decided", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN, now: () => 100 });
  const added = await writer.addWork(scope("bo"), work);
  if ("refused" in added) throw new Error("refused");
  expect(await needsInput(store, "bo")).toEqual([]);
  const outboxBefore = await outboundCount(store);
  await writer.startWork(scope("bo"), { id: added.id, idempotencyKey: "s1" });
  await writer.startWork(scope("bo"), { id: added.id, idempotencyKey: "s1" });
  const listed = await needsInput(store, "bo");
  expect(listed).toEqual([
    {
      questionId: null,
      itemId: expect.any(String),
      itemKey: added.id,
      title: work.title,
      kind: "start",
      reason: null,
      askedAt: 100,
    },
  ]);
  expect(await needsInput(store, "ada")).toEqual([]);
  expect(await outboundCount(store)).toBe(outboxBefore);
  await decideMcpStart(store, {
    workspaceId: "workspace",
    deciderId: "ada",
    itemId: listed[0]!.itemId,
    decision: "approve",
    readRepository: async () => true,
  });
  expect(await needsInput(store, "bo")).toEqual([]);
});

test("refusing, revoking or approving in advance leaves no start in the list", async () => {
  const store = await openStore();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN });
  const refused = await writer.addWork(scope("bo"), work);
  const revoked = await writer.addWork(scope("bo"), { ...work, idempotencyKey: "client-key-2" });
  if ("refused" in refused || "refused" in revoked) throw new Error("refused");
  await writer.startWork(scope("bo"), { id: refused.id, idempotencyKey: "s1" });
  const [first] = await needsInput(store, "bo");
  await decideMcpStart(store, {
    workspaceId: "workspace",
    deciderId: "bo",
    itemId: first!.itemId,
    decision: "refuse",
    readRepository: async () => true,
  });
  expect(await needsInput(store, "bo")).toEqual([]);

  await writer.startWork(scope("bo"), { id: revoked.id, idempotencyKey: "s2" });
  expect(await needsInput(store, "bo")).toHaveLength(1);
  await store.transaction((q) =>
    revokeMcpGrantSteps(q, {
      workspaceId: "workspace",
      userId: "bo",
      grantId: "grant-bo",
      now: 200,
      reason: "member",
    }),
  );
  expect(await needsInput(store, "bo")).toEqual([]);

  const advance = scope("ada", { startRepositories: ["acme/widgets"] });
  const early = await writer.addWork(advance, work);
  if ("refused" in early) throw new Error("refused");
  await writer.startWork(advance, { id: early.id, idempotencyKey: "s3" });
  expect(await needsInput(store, "ada")).toEqual([]);
});

const actor = { workspaceId: "workspace", userId: "bo" };

async function requested(db: Db, clock: FakeClock) {
  const writer = createLiveWorkWriter({ store: db, origin: () => ORIGIN, now: () => clock.now() });
  const added = await writer.addWork(scope("bo"), work);
  if ("refused" in added) throw new Error("refused");
  const ask = (idempotencyKey: string) =>
    writer.startWork(scope("bo"), { id: added.id, idempotencyKey });
  await ask("first");
  const [request] = await needsInput(db, "bo");
  await subscribeToReminders(db, actor.workspaceId);
  return { itemId: request!.itemId, ask };
}

test("an open MCP request gets one note and one webhook after a day, even across a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paws-reminder-"));
  let pg = await openPglite(dir);
  try {
    const db = await seedStore(postgresDb(pg));
    const clock = new FakeClock(100);
    const { itemId, ask } = await requested(db, clock);
    clock.advance(DAY - 1);
    await ask("first");
    await sweepLiveness(db, clock.now());
    expect(await reminders(db)).toEqual({ notes: [], events: [] });
    clock.advance(1);
    await Promise.all([sweepLiveness(db, clock.now()), sweepLiveness(db, clock.now())]);
    const path = `/dashboard/issues/${itemId}`;
    const sent = await reminders(db);
    expect(sent).toEqual({
      notes: [expect.objectContaining({ itemId, body: expect.stringContaining(path) })],
      events: [expect.objectContaining({ item_id: itemId, answer_url: path })],
    });
    await pg.$client.close();
    pg = await openPglite(dir);
    const restarted = postgresDb(pg);
    clock.advance(6 * DAY);
    await sweepLiveness(restarted, clock.now());
    expect(await reminders(restarted)).toEqual(sent);
    expect(await needsInput(restarted, "bo")).toMatchObject([{ itemId, askedAt: 100 }]);
    const activity = await restarted.run((q) =>
      sessionActivitySteps(q, { itemId, sessionIds: [] }),
    );
    expect(activity.filter((entry) => entry.body.includes(path))).toHaveLength(1);
    const row = (await listOutbox(restarted)).find((entry) => entry.op === "needs_input.reminder")!;
    expect(
      webhookEnvelopeForOrigin((row.payload as WebhookDelivery).event, ORIGIN).data,
    ).toMatchObject({
      answer_url: ORIGIN + path,
      requested_at: 100,
    });
    expect(
      (
        await decideMcpStart(restarted, {
          workspaceId: actor.workspaceId,
          deciderId: "bo",
          itemId,
          decision: "refuse",
          readRepository: readable,
          now: clock.now(),
        })
      ).ok,
    ).toBe(true);
    const deliver = workspaceWebhookDeliverer({
      store: restarted,
      secretsDir: dir,
      transport: { resolve: async () => [] },
      origin: ORIGIN,
    });
    await expect(
      deliver(row, { signal: new AbortController().signal, isCurrent: async () => true }),
    ).rejects.toThrow("no longer current");
  } finally {
    await pg.$client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

test.each(["approve", "refuse", "dismiss", "change", "revoke"] as const)(
  "no reminder after %s before a start deadline",
  async (action) => {
    const db = await openStore();
    const clock = new FakeClock(100);
    const { itemId, ask } = await requested(db, clock);
    clock.advance(DAY - 1);
    const now = clock.now();
    if (action === "revoke")
      await db.transaction((q) =>
        revokeMcpGrantSteps(q, { ...actor, grantId: "grant-bo", now, reason: "member" }),
      );
    else if (action === "dismiss")
      expect((await dismissWork(db, { actor, itemId, now })).ok).toBe(true);
    else if (action === "change")
      expect((await reviseWork(db, { actor, itemId, title: "Revised", now })).ok).toBe(true);
    else
      expect(
        (
          await decideMcpStart(db, {
            workspaceId: actor.workspaceId,
            deciderId: "bo",
            itemId,
            decision: action,
            readRepository: readable,
            now,
          })
        ).ok,
      ).toBe(true);
    expect(await db.run((q) => listWaitsSteps(q, [itemId]))).toEqual([]);
    if (action === "change") expect(await ask("again")).toMatchObject({ status: "requested" });
    clock.advance(1);
    await sweepLiveness(db, clock.now());
    expect(await reminders(db)).toEqual({ notes: [], events: [] });
    if (action === "change") {
      clock.advance(DAY - 1);
      await sweepLiveness(db, clock.now());
      expect((await reminders(db)).events).toHaveLength(1);
    }
  },
);
