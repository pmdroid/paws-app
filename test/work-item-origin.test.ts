import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  applyWorkItemEventSteps,
  getWorkItemSteps,
  insertMcpWorkOriginSteps,
  insertQueuedItem,
  listWorkItemEventRowsSteps,
  listWorkspaceAuditSteps,
  openMcpStartRequestSteps,
  recordConfirmedRemoteMerge,
  resolveMcpStartRequestSteps,
  setWorkGroupParent,
  workspaceSessionIds,
  type Db,
} from "../src/db";
import {
  parseIssueDetailResponse,
  parseIssueListResponse,
  type IssueListItem,
} from "../src/dashboard/src/contract";
import { createLiveStatusProvider } from "../src/dashboard/src/live/provider";
import {
  archiveWork,
  approveWork,
  createWorkArchiveRoute,
  saveWork,
  startWork,
  WORK_ARCHIVE_PATH,
  type StartActor,
} from "../src/work-start";
import { issueWorkspaceSession } from "../src/workspace";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const NOW = 1_700_000_000_000;
const ADA: StartActor = { workspaceId: "workspace", userId: "ada" };
const BO: StartActor = { workspaceId: "workspace", userId: "bo" };
const GRANT = "01JGRANTSECRETCONNECTIONID";
const CLIENT = 'Claude <img src=x onerror="alert(1)">';

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

function member(userId: string, role: string) {
  return { workspaceId: "workspace", userId, role, source: "linear", active: 1, checkedAt: 1 };
}

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  openStores.push(close);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values([
        { id: "ada", linearUserId: "linear-ada", name: "Ada", email: "ada@example.test" },
        { id: "bo", linearUserId: "linear-bo", name: "Bo", email: "bo@example.test" },
        { id: "cy", linearUserId: "linear-cy", name: "Cy", email: "cy@example.test" },
      ]),
    (q) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values([member("ada", "admin"), member("bo", "admin"), member("cy", "member")]),
    (q) =>
      q.orm.insert(q.t.verifiedGithubAttribution).values({
        workspaceId: "workspace",
        userId: "ada",
        githubId: 7,
        login: "ada-gh",
        name: "Ada",
        consentedAt: 1,
      }),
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
        clientId: "https://client.example/metadata.json",
        kind: "cimd",
        name: CLIENT,
        redirectUris: [],
        createdAt: 1,
      }),
    (q) =>
      q.orm.insert(q.t.mcpGrant).values({
        id: GRANT,
        workspaceId: "workspace",
        userId: "ada",
        clientId: "https://client.example/metadata.json",
        label: CLIENT,
        scopes: [],
        createdAt: 1,
        expiresAt: NOW * 2,
      }),
  );
  return db;
}

async function propose(db: Db, key: string, title: string, needsApproval: boolean) {
  const saved = await saveWork(db, {
    actor: ADA,
    title,
    brief: "Add a colour sort to the widget list.",
    repository: "acme/widgets",
    mode: "code",
    idempotencyKey: key,
    needsApproval,
    now: NOW - 10_000,
  });
  if (!saved.ok) throw new Error(saved.refusal.message);
  return saved.item.id;
}

type Viewer = { workspaceId: string; userId: string } | null;

function provider(db: Db, at = NOW, viewer: Viewer = ADA) {
  return createLiveStatusProvider(db, {
    now: () => new Date(at),
    env: {},
    ...(viewer === null ? {} : { viewer }),
  });
}

async function listed(db: Db, at = NOW, viewer: Viewer = ADA): Promise<IssueListItem[]> {
  const parsed = parseIssueListResponse(
    JSON.parse(JSON.stringify(await provider(db, at, viewer).issues())),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.response.issues;
}

async function finishedNative(db: Db, key: string, title: string) {
  const itemId = await propose(db, key, title, false);
  const started = await startWork(db, { actor: ADA, itemId, now: NOW - 9_000 });
  if (!started.ok) throw new Error(started.refusal.message);
  await db.run((q) => applyWorkItemEventSteps(q, itemId, "dispatched", { now: NOW - 8_000 }));
  await db.run((q) => applyWorkItemEventSteps(q, itemId, "answer_completed", { now: NOW - 7_000 }));
  return (await db.run((q) => getWorkItemSteps(q, itemId)))!;
}

async function accessFor(db: Db, userId: string) {
  const { session } = await issueWorkspaceSession(db, {
    workspaceId: "workspace",
    userId,
    now: NOW,
  });
  return {
    principal: { workspaceId: "workspace", userId },
    session,
    origin: "https://paws.example",
    sessionIds: await workspaceSessionIds(db, "workspace", userId, "client"),
  };
}

function archiveRequest(
  body: Record<string, unknown>,
  access: Awaited<ReturnType<typeof accessFor>>,
  csrf = access.session.csrfToken,
): Request {
  return new Request(`https://paws.example${WORK_ARCHIVE_PATH}`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      origin: "https://paws.example",
      "x-paws-csrf": csrf,
    },
    body: JSON.stringify(body),
  });
}

async function detail(db: Db, title: string) {
  const id = (await listed(db)).find((item) => item.title === title)!.id;
  const raw = JSON.stringify(await provider(db).issue(id));
  const parsed = parseIssueDetailResponse(JSON.parse(raw));
  if (!parsed.ok) throw new Error(parsed.error);
  return { raw, issue: parsed.response.issue };
}

test("work added through MCP shows the way in, the proposer's login and the client, then its start", async () => {
  const db = await openStore();
  const itemId = await propose(db, "mcp-1", "Through MCP", true);
  await db.run((q) =>
    insertMcpWorkOriginSteps(q, {
      itemId,
      workspaceId: "workspace",
      grantId: GRANT,
      requestDigest: "digest",
      createdAt: NOW - 10_000,
    }),
  );

  const proposed = await detail(db, "Through MCP");
  expect(proposed.issue.origin).toEqual({ via: "mcp", proposedBy: "ada-gh", client: CLIENT });
  expect(proposed.issue.start).toBeUndefined();
  expect(proposed.issue.owner).toBeNull();
  expect((await listed(db)).find((item) => item.title === "Through MCP")?.origin).toEqual({
    via: "mcp",
    proposedBy: "ada-gh",
    client: CLIENT,
  });

  const ask = (requestedAt: number) =>
    db.run((q) =>
      openMcpStartRequestSteps(q, {
        itemId,
        workspaceId: "workspace",
        grantId: GRANT,
        userId: "ada",
        idempotencyKey: "start-1",
        version: 0,
        requestedAt,
      }),
    );
  await ask(NOW - 6_000);
  await db.run((q) =>
    resolveMcpStartRequestSteps(q, {
      itemId,
      resolution: "refused",
      resolvedBy: "bo",
      now: NOW - 5_500,
    }),
  );
  expect((await detail(db, "Through MCP")).issue.start).toBeUndefined();

  await ask(NOW - 5_000);
  const requested = await detail(db, "Through MCP");
  expect(requested.issue.start).toEqual({
    state: "requested",
    requestedAt: new Date(NOW - 5_000).toISOString(),
  });
  expect(requested.issue.owner).toBeNull();

  const approved = await approveWork(db, { actor: BO, itemId, version: 0, now: NOW - 4_000 });
  expect(approved.ok).toBe(true);
  const started = await startWork(db, { actor: BO, itemId, now: NOW - 3_000 });
  expect(started.ok).toBe(true);
  const after = await detail(db, "Through MCP");
  expect(after.issue.start).toEqual({
    state: "started",
    owner: "Bo",
    startedAt: new Date(NOW - 3_000).toISOString(),
  });
  expect(after.issue.owner).toBe("Bo");
  expect(after.issue.origin?.proposedBy).toBe("ada-gh");

  for (const secret of [GRANT, "client.example/metadata.json", "token", "hash"])
    expect(after.raw).not.toContain(secret);
});

test("archive preserves history", async () => {
  const db = await openStore();
  const item = await finishedNative(db, "archive-1", "Finished native work");
  const itemId = item.id;
  const later = NOW + 2 * 24 * 60 * 60 * 1000;
  const original = (await listed(db, later)).find(
    (entry) => entry.title === "Finished native work",
  )!;
  const key = original.id;
  expect(original.archivable).toBe(true);
  const history = await db.run((q) => listWorkItemEventRowsSteps(q, itemId));

  const act = (archived: boolean, version: number, now: number) =>
    archiveWork(db, { actor: ADA, itemId, version, archived, now });
  const first = await act(true, item.version, NOW - 6_000);
  expect(first).toMatchObject({ ok: true, item: { archivedAt: NOW - 6_000 } });
  if (!first.ok) return;
  const versionAfterArchive = first.item.version;

  // Repeating the target state with the old version is harmless and changes nothing.
  const repeated = await act(true, item.version, NOW - 5_000);
  expect(repeated).toMatchObject({ ok: true, item: { version: versionAfterArchive } });

  const archivedList = await listed(db, later);
  const archivedEntry = archivedList.find((entry) => entry.title === "Finished native work");
  expect(archivedEntry).toMatchObject({
    id: key,
    archivedAt: new Date(NOW - 6_000).toISOString(),
    version: versionAfterArchive,
    archivable: true,
  });

  await act(false, versionAfterArchive, NOW - 4_000);

  const found = (await listed(db, later)).filter((entry) => entry.title === "Finished native work");
  expect(found.map((entry) => [entry.id, entry.archivedAt, entry.archivable])).toEqual([
    [key, undefined, true],
  ]);
  const after = (await db.run((q) => getWorkItemSteps(q, itemId)))!;
  expect(after).toMatchObject({ id: itemId, key, state: "completed", archivedAt: null });
  expect(await db.run((q) => listWorkItemEventRowsSteps(q, itemId))).toEqual(history);
  const audit = await db.run((q) =>
    listWorkspaceAuditSteps(q, "workspace", Number.MAX_SAFE_INTEGER),
  );
  expect(audit.entries.filter((row) => row.subject === itemId).map((row) => row.action)).toEqual([
    "work.restored",
    "work.archived",
  ]);
});

test("the issue list offers archive only to eligible viewers and finished groups", async () => {
  const db = await openStore();
  await finishedNative(db, "eligible-viewer", "Eligible work");
  const entryFor = async (viewer: Viewer, title: string) =>
    (await listed(db, NOW, viewer)).find((entry) => entry.title === title);
  const CY = { workspaceId: "workspace", userId: "cy" };
  expect((await entryFor(ADA, "Eligible work"))?.archivable).toBe(true);
  expect((await entryFor(BO, "Eligible work"))?.archivable).toBe(true);
  expect((await entryFor(CY, "Eligible work"))?.archivable).toBeUndefined();
  expect((await entryFor(null, "Eligible work"))?.archivable).toBeUndefined();

  const savedByCy = await saveWork(db, {
    actor: CY,
    title: "Work Cy started",
    brief: "A member's own finished work.",
    mode: "answer",
    idempotencyKey: "cy-finished",
    now: NOW - 10_000,
  });
  if (!savedByCy.ok) throw new Error(savedByCy.refusal.message);
  const startedByCy = await startWork(db, {
    actor: CY,
    itemId: savedByCy.item.id,
    now: NOW - 9_000,
  });
  if (!startedByCy.ok) throw new Error(startedByCy.refusal.message);
  await db.run((q) =>
    applyWorkItemEventSteps(q, savedByCy.item.id, "dispatched", { now: NOW - 8_000 }),
  );
  await db.run((q) =>
    applyWorkItemEventSteps(q, savedByCy.item.id, "answer_completed", { now: NOW - 7_000 }),
  );
  expect((await entryFor(CY, "Work Cy started"))?.archivable).toBe(true);
  expect((await entryFor(BO, "Work Cy started"))?.archivable).toBe(true);

  const parent = await finishedNative(db, "eligible-parent", "Group parent");
  const archivedParent = await archiveWork(db, {
    actor: ADA,
    itemId: parent.id,
    version: parent.version,
    archived: true,
    now: NOW - 6_000,
  });
  expect(archivedParent.ok).toBe(true);
  const childId = await propose(db, "eligible-child", "Group child", false);
  await setWorkGroupParent(db, childId, parent.id);
  const archivedEntry = await entryFor(ADA, "Group parent");
  expect(archivedEntry?.archivedAt).toBe(new Date(NOW - 6_000).toISOString());
  expect(archivedEntry?.archivable).toBeUndefined();
});

test("archive keeps evidence and merge history discoverable", async () => {
  const db = await openStore();
  const item = await finishedNative(db, "archive-related", "Related history");
  await seed(db, (q) =>
    q.orm.insert(q.t.evidence).values({
      id: "ev-archive",
      itemId: item.id,
      runId: "run-archive",
      checkId: "visual-proof",
      attempt: 1,
      mediaType: "image/png",
      sizeBytes: 4,
      sha256: "0".repeat(64),
      displayName: "shot.png",
      headCommit: "a".repeat(40),
      createdAt: NOW - 5_000,
    }),
  );
  await recordConfirmedRemoteMerge(db, {
    itemId: item.id,
    repositoryOwner: "acme",
    repositoryName: "widgets",
    pullNumber: 2,
    pullUrl: null,
    mergeSha: null,
    confirmedAt: NOW - 4_000,
  });
  const archived = await archiveWork(db, {
    actor: ADA,
    itemId: item.id,
    version: item.version,
    archived: true,
    now: NOW - 3_000,
  });
  expect(archived.ok).toBe(true);
  const view = provider(db, NOW);
  expect((await view.evidence()).evidence.map((entry) => [entry.id, entry.itemId])).toContainEqual([
    "ev-archive",
    item.key,
  ]);
  expect(
    (await view.mergeQueue()).history.map((entry) => [entry.itemId, entry.outcome]),
  ).toContainEqual([item.key, "merged"]);
});

test("the overview keeps only recent finished native work", async () => {
  const db = await openStore();
  const item = await finishedNative(db, "old-merged-native", "Old native merge");
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ state: "merged" }).where(eq(q.t.workItem.id, item.id)),
  );
  const fresh = await provider(db, NOW).overview();
  expect(fresh.issues.map((issue) => issue.id)).toContain(item.key);
  const old = await provider(db, NOW + 2 * 24 * 60 * 60 * 1000).overview();
  expect(old.issues.map((issue) => issue.id)).not.toContain(item.key);
});

test("archive route checks access, guards and preserves related records", async () => {
  const db = await openStore();
  const handle = createWorkArchiveRoute({ db, now: () => NOW });
  const item = await finishedNative(db, "archive-route", "Archive route");
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workItemFile).values({
        id: "file-1",
        itemId: item.id,
        direction: "input",
        source: "person",
        filename: "brief.txt",
        mediaType: "text/plain",
        sizeBytes: 5,
        sha256: "a".repeat(64),
        addedBy: "ada",
        createdAt: NOW - 6_000,
      }),
    (q) =>
      q.orm.insert(q.t.workDependency).values({
        blockerKind: "item",
        blockerRef: item.id,
        blockedKind: "item",
        blockedRef: "other-item",
      }),
  );
  const snapshot = async () => ({
    item: (await db.run((q) => getWorkItemSteps(q, item.id)))!,
    files: await db.run((q) => q.all(q.orm.select().from(q.t.workItemFile))),
    deps: await db.run((q) => q.all(q.orm.select().from(q.t.workDependency))),
  });
  const before = await snapshot();
  const [ada, bo, cy] = await Promise.all([
    accessFor(db, "ada"),
    accessFor(db, "bo"),
    accessFor(db, "cy"),
  ]);
  const body = { itemId: item.id, version: item.version, archived: true };
  const call = (input: unknown, access = ada, csrf?: string) =>
    handle(archiveRequest(input as Record<string, unknown>, access, csrf), access);
  expect((await call(body, ada, "wrong"))?.status).toBe(403);
  expect((await call(body, cy))?.status).toBe(403);
  const elsewhere = await handle(archiveRequest(body, bo), {
    ...bo,
    principal: { workspaceId: "elsewhere", userId: "bo" },
    sessionIds: [],
  });
  expect(elsewhere?.status).toBe(404);
  expect((await call({ ...body, version: item.version + 9 }))?.status).toBe(409);

  const expected = { itemId: item.id, archived: true, version: item.version + 1 };
  const archived = await call(body);
  expect([archived?.status, await archived!.json()]).toEqual([200, expected]);
  const repeated = await call(body);
  expect([repeated?.status, await repeated!.json()]).toEqual([200, expected]);
  const restored = await call({ ...body, version: expected.version, archived: false }, bo);
  expect([restored?.status, await restored!.json()]).toEqual([
    200,
    { ...expected, archived: false, version: expected.version + 1 },
  ]);
  expect(await snapshot()).toEqual({
    ...before,
    item: { ...before.item, version: before.item.version + 2 },
  });

  const activeId = await propose(db, "active-work", "Active work", false);
  const active = (await db.run((q) => getWorkItemSteps(q, activeId)))!;
  const asked = await finishedNative(db, "open-decision", "Open decision");
  await seed(db, (q) =>
    q.orm.insert(q.t.question).values({
      id: "q-open",
      itemId: asked.id,
      sessionId: asked.sessionId,
      body: "Still waiting?",
      status: "open",
      createdAt: NOW,
    }),
  );
  const parent = await finishedNative(db, "group-parent", "Group parent");
  const childId = await propose(db, "group-child", "Group child", false);
  await setWorkGroupParent(db, childId, parent.id);
  const sourceId = await propose(db, "connected-source", "Connected source", false);
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ issueProvider: "fixture", issueExternalId: "ext-1", issueKey: "FIX-1" })
      .where(eq(q.t.workItem.id, sourceId)),
  );
  const source = (await db.run((q) => getWorkItemSteps(q, sourceId)))!;
  const freshAda = await accessFor(db, "ada");
  for (const [itemId, version] of [
    [activeId, active.version],
    [asked.id, asked.version],
    [parent.id, parent.version],
    [sourceId, source.version],
  ] as const) {
    const response = await handle(
      archiveRequest({ itemId, version, archived: true }, freshAda),
      freshAda,
    );
    expect(response?.status).toBe(409);
    expect((await db.run((q) => getWorkItemSteps(q, itemId)))?.archivedAt).toBeNull();
  }
});

test("work from the New work form and from Linear carries neither field", async () => {
  const db = await openStore();
  await propose(db, "form-1", "From the form", false);
  await insertQueuedItem(db, { id: "ENG-1", title: "From Linear", now: NOW - 9_000 });
  for (const title of ["From the form", "From Linear"]) {
    const { raw, issue } = await detail(db, title);
    expect(issue.origin).toBeUndefined();
    expect(issue.start).toBeUndefined();
    expect(raw).not.toContain('"origin"');
    expect(raw).not.toContain('"start"');
  }
  for (const item of await listed(db)) expect(item.origin).toBeUndefined();
});
