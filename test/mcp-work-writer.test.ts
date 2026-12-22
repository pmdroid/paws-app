import { afterEach, expect, test } from "bun:test";
import {
  createMcpGrantSteps,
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
} from "../src/mcp";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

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
        id: `grant-${userId}`,
        workspaceId: "workspace",
        userId,
        clientId: "client",
        label: "Probe",
        scopes: ["paws:runtime:read", "paws:work:write"],
        repositories: null,
        expiresAt: 10_000_000,
        now: 1,
      }),
    );
  return db;
}

const work = {
  title: "Fix the widget count",
  brief: "The count is off by one.",
  repository: "acme/widgets",
  mode: "code" as const,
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
      state: "planning",
      project: null,
      blockers: [],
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
        .from(q.t.workspaceAccessAudit),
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
