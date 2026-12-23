import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  createMcpGrantSteps,
  getWorkItemSteps,
  mcpStartRequestSteps,
  pendingMcpStartRequestsSteps,
  workspaceMemberSteps,
  workspaceSessionIds,
  type Db,
} from "../src/db";
import { setWorkRelationsSteps } from "../src/intake";
import {
  createLiveWorkWriter,
  decideMcpStart,
  GITHUB_UNCONFIRMED,
  type ReadRepositoryAccess,
  type RuntimeReadScope,
} from "../src/mcp";
import { handleWorkRequest, WORK_PROPOSALS_PATH } from "../src/work-start";
import type { WorkspacePrincipal } from "../src/workspace";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

const ORIGIN = "https://paws.example.test";
const REPO = "acme/widgets";

function scope(userId: string, extra: Partial<RuntimeReadScope> = {}): RuntimeReadScope {
  return {
    workspaceId: "workspace",
    userId,
    grantId: `grant-${userId}`,
    clientId: "client",
    repositories: [REPO],
    sessions: null,
    write: true,
    startRepositories: [],
    ...extra,
  };
}

/** A fake live GitHub read that records each repository it was asked about. */
function github(answer: () => Promise<boolean>) {
  const calls: string[] = [];
  const read: ReadRepositoryAccess = async (repository) => {
    calls.push(repository);
    return answer();
  };
  return { calls, read };
}

const readable = () => github(async () => true);
const unreachable = () =>
  github(async () => {
    throw new Error("GitHub timed out");
  });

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
      ]),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values([member("ada", "admin"), member("bo", "member")]),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: REPO,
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
  for (const userId of ["ada", "bo"])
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
  repository: REPO,
  mode: "code" as const,
  idempotencyKey: "client-key-1",
};

/** Bo's client adds work and asks to start it; the start waits for a person. */
async function pendingStart(store: Db) {
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN, now: () => 100 });
  const added = await writer.addWork(scope("bo"), work);
  if ("refused" in added) throw new Error(added.message);
  const asked = await writer.startWork(scope("bo"), { id: added.id, idempotencyKey: "s1" });
  expect(asked.status).toBe("requested");
  const [request] = await store.run((q) => pendingMcpStartRequestsSteps(q, "workspace", "bo"));
  return { key: added.id, itemId: request!.itemId };
}

type Audit = { userId: string | null; action: string; subject: Record<string, unknown> };

async function audits(store: Db): Promise<Audit[]> {
  const rows = await store.run((q) =>
    q.all(
      q.orm
        .select({
          userId: q.t.workspaceAccessAudit.userId,
          action: q.t.workspaceAccessAudit.action,
          subject: q.t.workspaceAccessAudit.subject,
        })
        .from(q.t.workspaceAccessAudit)
        .orderBy(q.t.workspaceAccessAudit.id),
    ),
  );
  return rows
    .filter((row) => row.action.startsWith("mcp.start."))
    .map((row) => ({ ...row, subject: JSON.parse(row.subject) as Record<string, unknown> }));
}

const state = async (store: Db, itemId: string) =>
  (await store.run((q) => getWorkItemSteps(q, itemId)))?.state;
const resolution = async (store: Db, itemId: string) =>
  (await store.run((q) => mcpStartRequestSteps(q, itemId)))?.resolution;

const decide = (store: Db, itemId: string, read: ReadRepositoryAccess, deciderId = "ada") =>
  decideMcpStart(store, {
    workspaceId: "workspace",
    deciderId,
    itemId,
    decision: "approve",
    readRepository: read,
    now: 200,
  });

test("an approval GitHub confirms starts the work once, with one allowed audit record", async () => {
  const store = await openStore();
  const { itemId } = await pendingStart(store);
  const gh = readable();
  expect(await decide(store, itemId, gh.read)).toMatchObject({
    ok: true,
    item: { state: "queued" },
  });
  expect(gh.calls).toEqual([REPO]);
  expect(await resolution(store, itemId)).toBe("approved");
  expect(await decide(store, itemId, gh.read)).toMatchObject({ ok: false, status: 409 });
  expect(await audits(store)).toEqual([
    {
      userId: "ada",
      action: "mcp.start.allowed",
      subject: { way: "dashboard", connection: "grant-bo", item: itemId, reason: null },
    },
  ]);
});

test("a GitHub read that fails refuses with the fixed message and changes nothing", async () => {
  const store = await openStore();
  const { itemId } = await pendingStart(store);
  const decided = await decide(store, itemId, unreachable().read);
  expect(decided).toEqual({ ok: false, status: 503, message: GITHUB_UNCONFIRMED });
  expect(await state(store, itemId)).toBe("proposed");
  expect(await resolution(store, itemId)).toBeNull();
  for (const userId of ["ada", "bo"]) {
    const member = await store.run((q) => workspaceMemberSteps(q, "workspace", userId));
    expect(member).toMatchObject({ active: true, revokedAt: null });
  }
  expect(await audits(store)).toEqual([
    {
      userId: "ada",
      action: "mcp.start.denied",
      subject: {
        way: "dashboard",
        connection: "grant-bo",
        item: itemId,
        reason: "github_unconfirmed",
      },
    },
  ]);
});

test("a repository no longer connected is refused before GitHub is read, with nothing written", async () => {
  const store = await openStore();
  const { itemId } = await pendingStart(store);
  await store.run((q) =>
    q.exec(q.orm.delete(q.t.repositoryCatalog).where(eq(q.t.repositoryCatalog.repository, REPO))),
  );
  const gh = readable();
  expect(await decide(store, itemId, gh.read)).toMatchObject({ ok: false, status: 409 });
  expect(gh.calls).toEqual([]);
  expect(await state(store, itemId)).toBe("proposed");
  expect(await resolution(store, itemId)).toBeNull();
  expect((await audits(store)).map((row) => [row.action, row.subject.reason])).toEqual([
    ["mcp.start.denied", "repository"],
  ]);
});

test("a revoked or inactive member's approval is refused with a denied record", async () => {
  for (const change of [{ revokedAt: 150 }, { active: 0 }]) {
    const store = await openStore();
    const { itemId } = await pendingStart(store);
    await store.run((q) =>
      q.exec(
        q.orm.update(q.t.workspaceMember).set(change).where(eq(q.t.workspaceMember.userId, "ada")),
      ),
    );
    const gh = readable();
    expect(await decide(store, itemId, gh.read)).toMatchObject({ ok: false, status: 403 });
    expect(gh.calls).toEqual([]);
    expect(await state(store, itemId)).toBe("proposed");
    expect(await resolution(store, itemId)).toBeNull();
    expect(await audits(store)).toEqual([
      {
        userId: "ada",
        action: "mcp.start.denied",
        subject: { way: "dashboard", connection: "grant-bo", item: itemId, reason: "actor" },
      },
    ]);
  }
});

test("an advance-approved start_work reads GitHub live and audits mcp_advance", async () => {
  const store = await openStore();
  const advance = scope("bo", { startRepositories: [REPO] });
  const gh = readable();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN, readRepository: gh.read });
  const added = await writer.addWork(advance, work);
  if ("refused" in added) throw new Error(added.message);
  expect(await writer.startWork(advance, { id: added.id, idempotencyKey: "s1" })).toMatchObject({
    status: "queued",
  });
  expect(gh.calls).toEqual([REPO]);
  const [row] = await audits(store);
  expect(row).toMatchObject({
    userId: "bo",
    action: "mcp.start.allowed",
    subject: { way: "mcp_advance", connection: "grant-bo", reason: null },
  });
  expect(await writer.startWork(advance, { id: added.id, idempotencyKey: "s1" })).toMatchObject({
    status: "applied",
  });
  expect(await audits(store)).toHaveLength(1);
});

test("an advance start GitHub can't confirm is refused, starts nothing and is audited", async () => {
  const store = await openStore();
  const advance = scope("bo", { startRepositories: [REPO] });
  const writer = createLiveWorkWriter({
    store,
    origin: () => ORIGIN,
    readRepository: unreachable().read,
  });
  const added = await writer.addWork(advance, work);
  if ("refused" in added) throw new Error(added.message);
  expect(await writer.startWork(advance, { id: added.id, idempotencyKey: "s1" })).toMatchObject({
    status: "refused",
    message: GITHUB_UNCONFIRMED,
    state: "proposed",
  });
  expect(await store.run((q) => pendingMcpStartRequestsSteps(q, "workspace", "bo"))).toEqual([]);
  expect((await audits(store)).map((row) => [row.subject.way, row.subject.reason])).toEqual([
    ["mcp_advance", "github_unconfirmed"],
  ]);
});

test("an advance start by a revoked member is refused before GitHub is read", async () => {
  const store = await openStore();
  const advance = scope("bo", { startRepositories: [REPO] });
  const gh = readable();
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN, readRepository: gh.read });
  const added = await writer.addWork(advance, work);
  if ("refused" in added) throw new Error(added.message);
  await store.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workspaceMember)
        .set({ revokedAt: 150 })
        .where(eq(q.t.workspaceMember.userId, "bo")),
    ),
  );
  expect(await writer.startWork(advance, { id: added.id, idempotencyKey: "s1" })).toMatchObject({
    status: "refused",
    state: "proposed",
  });
  expect(gh.calls).toEqual([]);
  expect((await audits(store)).map((row) => [row.subject.way, row.subject.reason])).toEqual([
    ["mcp_advance", "actor"],
  ]);
});

test("an observer and a member who didn't ask can't approve, and each refusal is audited", async () => {
  const store = await openStore();
  const { itemId } = await pendingStart(store);
  await seed(
    store,
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "cy", githubId: 3, name: "Cy", email: "cy@example.test" }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "workspace",
        userId: "cy",
        role: "member",
        source: "invite",
        active: 1,
        checkedAt: 1,
      }),
  );
  const gh = readable();
  expect(await decide(store, itemId, gh.read, "cy")).toMatchObject({ ok: false, status: 403 });
  await store.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workspaceMember)
        .set({ role: "observer" })
        .where(eq(q.t.workspaceMember.userId, "bo")),
    ),
  );
  expect(await decide(store, itemId, gh.read, "bo")).toMatchObject({ ok: false, status: 403 });
  expect(gh.calls).toEqual([]);
  expect(await state(store, itemId)).toBe("proposed");
  expect(await resolution(store, itemId)).toBeNull();
  expect((await audits(store)).map((row) => [row.userId, row.action, row.subject.reason])).toEqual([
    ["cy", "mcp.start.denied", "actor"],
    ["bo", "mcp.start.denied", "actor"],
  ]);
});

test("GitHub saying the App can't read the repository refuses and leaves the request waiting", async () => {
  const store = await openStore();
  const { itemId } = await pendingStart(store);
  const decided = await decide(store, itemId, github(async () => false).read);
  expect(decided).toMatchObject({ ok: false, status: 409 });
  expect(await state(store, itemId)).toBe("proposed");
  expect(await resolution(store, itemId)).toBeNull();
  expect((await audits(store)).map((row) => [row.action, row.subject.reason])).toEqual([
    ["mcp.start.denied", "github_unreadable"],
  ]);
});

test("an unknown item and one in another workspace get the same 404, with nothing audited", async () => {
  const store = await openStore();
  const { itemId } = await pendingStart(store);
  const gh = readable();
  const unknown = await decide(store, "01UNKNOWN0000000000000000", gh.read);
  const elsewhere = await decideMcpStart(store, {
    workspaceId: "elsewhere",
    deciderId: "ada",
    itemId,
    decision: "approve",
    readRepository: gh.read,
    now: 200,
  });
  expect(unknown).toMatchObject({ ok: false, status: 404 });
  expect(elsewhere).toEqual(unknown);
  expect(gh.calls).toEqual([]);
  expect(await state(store, itemId)).toBe("proposed");
  expect(await audits(store)).toEqual([]);
});

test("a refused start ends the request, starts nothing and can't be approved after", async () => {
  const store = await openStore();
  const { itemId } = await pendingStart(store);
  const gh = readable();
  expect(
    await decideMcpStart(store, {
      workspaceId: "workspace",
      deciderId: "bo",
      itemId,
      decision: "refuse",
      readRepository: gh.read,
      now: 200,
    }),
  ).toMatchObject({ ok: true, item: { state: "proposed" } });
  expect(await resolution(store, itemId)).toBe("refused");
  expect(await decide(store, itemId, gh.read)).toMatchObject({ ok: false, status: 409 });
  expect(gh.calls).toEqual([]);
  expect(await state(store, itemId)).toBe("proposed");
  expect((await audits(store)).map((row) => [row.userId, row.action, row.subject.reason])).toEqual([
    ["bo", "mcp.start.denied", "declined"],
  ]);
});

test("an approval refuses a replacement request opened after the GitHub check began", async () => {
  const store = await openStore();
  const { key, itemId } = await pendingStart(store);
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN, now: () => 300 });
  const blocker = await writer.addWork(scope("bo"), {
    ...work,
    title: "Blocker",
    idempotencyKey: "blocker-1",
  });
  if ("refused" in blocker) throw new Error(blocker.message);
  const sessionIds = await workspaceSessionIds(store, "workspace", "bo", "client");
  const gh = github(async () => {
    const edited = await store.transaction((q) =>
      setWorkRelationsSteps(q, {
        workspaceId: "workspace",
        userId: "bo",
        sessionIds,
        key,
        version: 0,
        dependsOn: [blocker.id],
        parentKey: null,
        now: 150,
      }),
    );
    if (!edited.ok) throw new Error(edited.reason);
    const replacement = await writer.startWork(scope("bo"), { id: key, idempotencyKey: "s2" });
    expect(replacement.status).toBe("requested");
    return true;
  });
  expect(await decide(store, itemId, gh.read)).toMatchObject({ ok: false, status: 409 });
  expect(await state(store, itemId)).toBe("proposed");
  expect(await store.run((q) => mcpStartRequestSteps(q, itemId))).toMatchObject({
    version: 1,
    idempotencyKey: "s2",
    resolution: null,
  });
  expect(await audits(store)).toEqual([]);
});

test("a decision for a different request than the one shown is refused before GitHub", async () => {
  const store = await openStore();
  const { itemId } = await pendingStart(store);
  const gh = readable();
  const shown = {
    connectionId: "grant-bo",
    version: 0,
    requestedAt: new Date(100).toISOString(),
  };
  expect(
    await decideMcpStart(store, {
      workspaceId: "workspace",
      deciderId: "ada",
      itemId,
      decision: "approve",
      expected: { ...shown, version: 1 },
      readRepository: gh.read,
      now: 200,
    }),
  ).toMatchObject({ ok: false, status: 409 });
  expect(gh.calls).toEqual([]);
  expect(await resolution(store, itemId)).toBeNull();
  expect(
    await decideMcpStart(store, {
      workspaceId: "workspace",
      deciderId: "ada",
      itemId,
      decision: "approve",
      expected: shown,
      readRepository: gh.read,
      now: 200,
    }),
  ).toMatchObject({ ok: true, item: { state: "queued" } });
});

test("a dashboard proposal requested through MCP waits for approval before it starts", async () => {
  const store = await openStore();
  const principal: WorkspacePrincipal = {
    workspaceId: "workspace",
    userId: "ada",
    role: "admin",
    authenticatedAt: 1,
    teamIds: [],
  };
  const saved = (await handleWorkRequest(
    new Request(`http://paws.test${WORK_PROPOSALS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientToken: "dashboard-draft",
        title: "Sort widgets by colour",
        brief: "Add a colour sort to the widget list.",
        acceptanceCriteria: "",
        repository: REPO,
        mode: "code",
      }),
    }),
    { store, principal },
  ))!;
  expect(saved.status).toBe(201);
  const { itemId, key } = (await saved.json()) as { itemId: string; key: string };
  const writer = createLiveWorkWriter({ store, origin: () => ORIGIN, now: () => 100 });
  expect(await writer.startWork(scope("bo"), { id: key, idempotencyKey: "s-dash" })).toMatchObject({
    status: "requested",
    state: "proposed",
  });
  const [pending] = await store.run((q) => pendingMcpStartRequestsSteps(q, "workspace", "bo"));
  expect(pending).toMatchObject({ itemId, version: 0 });
  expect(await state(store, itemId)).toBe("proposed");
  expect(await decide(store, itemId, readable().read)).toMatchObject({
    ok: true,
    item: { state: "queued" },
  });
  expect(await resolution(store, itemId)).toBe("approved");
});
