import { afterEach, expect, test } from "bun:test";
import {
  getTaskModeSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  itemOwnerUserIdSteps,
  listWorkItemEventRowsSteps,
  proposedWorkSteps,
  workStartSteps,
  type Db,
} from "../src/db";
import { type WorkspacePrincipal } from "../src/workspace";
import {
  approveWork,
  handleWorkRequest,
  reviseWork,
  saveAndStartWork,
  saveWork,
  startWork,
  WORK_PROPOSALS_PATH,
  type SaveWorkInput,
  type StartActor,
} from "../src/work-start";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

const ADA: StartActor = { workspaceId: "workspace", userId: "ada" };
const BO: StartActor = { workspaceId: "workspace", userId: "bo" };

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
        .values([
          member("ada", "admin"),
          member("bo", "member"),
          { ...member("cy", "member"), revokedAt: 5 },
        ]),
    (q) =>
      q.orm
        .insert(q.t.repositoryCatalog)
        .values([catalog("acme", "widgets"), catalog("acme", "gadgets")]),
  );
  return db;
}

function member(userId: string, role: string) {
  return {
    workspaceId: "workspace",
    userId,
    role,
    source: "linear",
    active: 1,
    checkedAt: 1,
  };
}

function catalog(owner: string, repo: string) {
  return {
    repository: `${owner}/${repo}`,
    owner,
    repo,
    remoteUrl: `https://github.com/${owner}/${repo}.git`,
    defaultBranch: "main",
    refreshedAt: 1,
  };
}

function request(overrides: Partial<SaveWorkInput> = {}): SaveWorkInput {
  return {
    actor: ADA,
    title: "Sort widgets by colour",
    brief: "Add a colour sort to the widget list.",
    acceptanceCriteria: "Grey sorts last.",
    repository: "acme/widgets",
    mode: "code",
    idempotencyKey: "form-token-1",
    now: 1_000,
    ...overrides,
  };
}

test("save stores a proposed item with its key and brief, and no session or queued run", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  expect(saved.created).toBe(true);
  const { item, start } = saved;
  expect(item.state).toBe("proposed");
  expect(item.key).toMatch(/^PAWS-\d+$/);
  expect(item.pawsKey).toBe(item.key);
  expect(item.issue).toBeNull();
  expect(item.linearIssueId).toBeNull();
  expect(await db.run((q) => itemOwnerUserIdSteps(q, item.id))).toBeNull();
  expect(item.sessionId).toBe(item.id);
  expect(item.branchName).toBe(`paws/${item.key.toLowerCase()}`);
  expect(item.brief?.issue).toEqual({
    source: null,
    issueId: item.id,
    identifier: item.id,
    title: "Sort widgets by colour",
    description: "Add a colour sort to the widget list.",
    acceptanceCriteria: "Grey sorts last.",
  });
  expect(start).toMatchObject({
    proposedBy: "ada",
    repository: "acme/widgets",
    mode: "code",
    startedAt: null,
  });
  expect(await db.run((q) => getTaskModeSteps(q, item.id))).toBeNull();
  expect(await db.run((q) => getWorkItemRepositorySteps(q, item.id))).toBeNull();
  const jobs = await db.run((q) => q.all(q.orm.select().from(q.t.job)));
  expect(jobs).toEqual([]);
});

test("two calls with the same key create one work item", async () => {
  const db = await openStore();
  const [first, second] = await Promise.all([saveWork(db, request()), saveWork(db, request())]);
  if (!first.ok || !second.ok) throw new Error("save refused");
  expect(second.item.id).toBe(first.item.id);
  expect([first.created, second.created].sort()).toEqual([false, true]);
  const again = await saveAndStartWork(db, request({ title: "Something else" }));
  if (!again.ok) throw new Error(again.refusal.message);
  expect(again.item.id).toBe(first.item.id);
  const items = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(1);
  const other = await saveWork(db, request({ actor: { ...ADA, workspaceId: "elsewhere" } }));
  expect(other.ok).toBe(false);
});

test("createOnly refuses an existing key before starting that other item", async () => {
  const db = await openStore();
  const first = await saveWork(db, request());
  if (!first.ok) throw new Error(first.refusal.message);
  const refused = await saveAndStartWork(
    db,
    request({ createOnly: true, title: "Unrelated follow-up" }),
  );
  expect(!refused.ok && refused.refusal.reason).toBe("changed");
  const item = (await db.run((q) => getWorkItemSteps(q, first.item.id)))!;
  expect(item.state).toBe("proposed");
  expect(item.title).toBe("Sort widgets by colour");
  expect((await db.run((q) => workStartSteps(q, first.item.id)))?.startedAt).toBeNull();
});

test("a saved item started twice at the same moment gets one session and one queued run", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  const [first, second] = await Promise.all([
    startWork(db, { actor: ADA, itemId: saved.item.id, now: 2_000 }),
    startWork(db, { actor: ADA, itemId: saved.item.id, now: 2_000 }),
  ]);
  if (!first.ok || !second.ok) throw new Error("start refused");
  expect([first.started, second.started].sort()).toEqual([false, true]);
  const item = (await db.run((q) => getWorkItemSteps(q, saved.item.id)))!;
  expect(item.state).toBe("queued");
  expect(item.sessionId).not.toBe(item.id);
  expect(item.sessionId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(first.item.sessionId).toBe(item.sessionId);
  expect(second.item.sessionId).toBe(item.sessionId);
  const events = await db.run((q) => listWorkItemEventRowsSteps(q, item.id));
  expect(events.filter((event) => event.event === "work_started")).toHaveLength(1);
  expect(await db.run((q) => getTaskModeSteps(q, item.id))).toBe("code");
  expect(await db.run((q) => getWorkItemRepositorySteps(q, item.id))).toEqual({
    owner: "acme",
    repo: "widgets",
    remoteUrl: "https://github.com/acme/widgets.git",
  });
});

test("work that one member saves and another starts is owned by the member who started it", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request({ actor: BO }));
  if (!saved.ok) throw new Error(saved.refusal.message);
  expect(await db.run((q) => itemOwnerUserIdSteps(q, saved.item.id))).toBeNull();
  const started = await startWork(db, { actor: ADA, itemId: saved.item.id });
  if (!started.ok) throw new Error(started.refusal.message);
  expect(await db.run((q) => itemOwnerUserIdSteps(q, saved.item.id))).toBe("ada");
  expect(started.start.proposedBy).toBe("bo");
  expect(started.start.startedBy).toBe("ada");
});

test("a start whose approval was given before the repository changed runs nothing", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request({ needsApproval: true }));
  if (!saved.ok) throw new Error(saved.refusal.message);
  const unapproved = await startWork(db, { actor: ADA, itemId: saved.item.id });
  expect(!unapproved.ok && unapproved.refusal.reason).toBe("approval");

  const approved = await approveWork(db, {
    actor: ADA,
    itemId: saved.item.id,
    version: saved.start.version,
  });
  expect(approved.ok).toBe(true);
  const revised = await reviseWork(db, {
    actor: ADA,
    itemId: saved.item.id,
    repository: "acme/gadgets",
  });
  if (!revised.ok) throw new Error(revised.refusal.message);
  expect(revised.start.version).toBe(saved.start.version + 1);

  const stale = await startWork(db, { actor: ADA, itemId: saved.item.id });
  expect(!stale.ok && stale.refusal.reason).toBe("changed");
  const item = (await db.run((q) => getWorkItemSteps(q, saved.item.id)))!;
  expect(item.state).toBe("proposed");
  expect(await db.run((q) => getWorkItemRepositorySteps(q, item.id))).toBeNull();

  await approveWork(db, { actor: ADA, itemId: item.id, version: revised.start.version });
  const started = await startWork(db, { actor: ADA, itemId: item.id });
  if (!started.ok) throw new Error(started.refusal.message);
  expect(started.started).toBe(true);
  expect((await db.run((q) => getWorkItemRepositorySteps(q, item.id)))?.repo).toBe("gadgets");
});

test("a start of a request that changed after the caller read it runs nothing", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  await reviseWork(db, { actor: ADA, itemId: saved.item.id, title: "Sort by hue" });
  const stale = await startWork(db, {
    actor: ADA,
    itemId: saved.item.id,
    expectedVersion: saved.start.version,
  });
  expect(!stale.ok && stale.refusal.reason).toBe("changed");
});

test("a member starts work on any connected repository, and one that is not connected is refused", async () => {
  const db = await openStore();
  for (const repository of ["acme/widgets", "ACME/Gadgets"]) {
    const started = await saveAndStartWork(
      db,
      request({ actor: BO, repository, idempotencyKey: repository }),
    );
    if (!started.ok) throw new Error(started.refusal.message);
    expect(started.item.state).toBe("queued");
  }
  const refused = await saveAndStartWork(
    db,
    request({ actor: BO, repository: "acme/secret", idempotencyKey: "secret" }),
  );
  expect(!refused.ok && refused.refusal.reason).toBe("repository");
  const items = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(2);
});

test("the command refuses people who may not act", async () => {
  const db = await openStore();
  const revoked = await saveWork(
    db,
    request({ actor: { workspaceId: "workspace", userId: "cy" } }),
  );
  expect(!revoked.ok && revoked.refusal.reason).toBe("actor");
  const stranger = await saveWork(
    db,
    request({ actor: { workspaceId: "workspace", userId: "nobody" } }),
  );
  expect(!stranger.ok && stranger.refusal.reason).toBe("actor");
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  const start = await startWork(db, {
    actor: { workspaceId: "workspace", userId: "cy" },
    itemId: saved.item.id,
  });
  expect(!start.ok && start.refusal.reason).toBe("actor");
});

test("an item with a source keeps the source's key and issue reference", async () => {
  const db = await openStore();
  const started = await saveAndStartWork(
    db,
    request({
      source: {
        provider: "fixture",
        externalId: "fixture-1",
        key: "FX-1",
        url: "https://issues.example.test/FX-1",
      },
    }),
  );
  if (!started.ok) throw new Error(started.refusal.message);
  expect(started.item.key).toBe("FX-1");
  expect(started.item.branchName).toBe("paws/fx-1");
  expect(started.item.issue?.url).toBe("https://issues.example.test/FX-1");
  expect(started.item.brief?.issue.source).toBe("fixture");
});

test("save then revise and start once", async () => {
  const db = await openStore();
  const bo = { ...BO, role: "member", authenticatedAt: 1, teamIds: [] } as WorkspacePrincipal;
  const ada = { ...ADA, role: "admin", authenticatedAt: 1, teamIds: [] } as WorkspacePrincipal;
  const post = (principal: WorkspacePrincipal, body: unknown) =>
    handleWorkRequest(
      new Request(`http://paws.test${WORK_PROPOSALS_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { store: db, principal },
    );
  const draft = {
    clientToken: "form-token-1",
    title: "Sort widgets",
    brief: "Add a colour sort.",
    acceptanceCriteria: "Grey sorts last.",
    repository: "acme/widgets",
    mode: "code",
  };
  const saved = await post(bo, draft);
  expect(saved!.status).toBe(201);
  const created = (await saved!.json()) as { itemId: string; key: string; version: number };
  expect(created.key).toMatch(/^PAWS-\d+$/);
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.job)))).toEqual([]);
  expect((await db.run((q) => getWorkItemSteps(q, created.itemId)))?.state).toBe("proposed");
  expect(await db.run((q) => itemOwnerUserIdSteps(q, created.itemId))).toBeNull();
  expect((await post(bo, { ...draft, title: "Other" }))!.status).toBe(200);
  const revised = await post(bo, {
    itemId: created.itemId,
    version: 0,
    action: "revise",
    fields: { ...draft, title: "Sort widgets by hue", repository: "acme/gadgets", mode: "plan" },
  });
  expect(revised!.status).toBe(200);
  expect(await revised!.json()).toMatchObject({
    itemId: created.itemId,
    key: created.key,
    version: 1,
  });
  const stale = {
    itemId: created.itemId,
    version: 0,
    action: "revise",
    fields: { title: "Stale" },
  };
  expect((await post(bo, stale))!.status).toBe(409);
  expect((await db.run((q) => getWorkItemSteps(q, created.itemId)))?.title).toBe(
    "Sort widgets by hue",
  );
  const start = { itemId: created.itemId, version: 1, action: "start" };
  expect((await post(ada, start))!.status).toBe(201);
  expect((await post(ada, start))!.status).toBe(200);
  const item = (await db.run((q) => getWorkItemSteps(q, created.itemId)))!;
  expect(item.state).toBe("queued");
  expect(await db.run((q) => itemOwnerUserIdSteps(q, created.itemId))).toBe("ada");
  const row = (await db.run((q) => q.all(q.orm.select().from(q.t.workStart))))[0]!;
  expect(row).toMatchObject({ proposedBy: "bo", startedBy: "ada" });
  const events = await db.run((q) => listWorkItemEventRowsSteps(q, created.itemId));
  expect(events.filter((event) => event.event === "work_started")).toHaveLength(1);
});

test("proposal priority survives reload", async () => {
  const db = await openStore();
  const first = await saveWork(db, request({ idempotencyKey: "proposal-first", now: 1_001 }));
  const second = await saveWork(db, request({ idempotencyKey: "proposal-second", now: 1_002 }));
  if (!first.ok || !second.ok) throw new Error("save refused");
  expect((await db.run((q) => proposedWorkSteps(q, "workspace"))).map((p) => p.itemId)).toEqual([
    first.item.id,
    second.item.id,
  ]);

  const ranked = await reviseWork(db, {
    actor: ADA,
    itemId: second.item.id,
    expectedVersion: second.start.version,
    proposedPriority: "high",
  });
  if (!ranked.ok) throw new Error(ranked.refusal.message);
  expect(ranked.item.proposedPriority).toBe("high");
  expect(ranked.start.version).toBe(1);
  const listed = await db.run((q) => proposedWorkSteps(q, "workspace"));
  expect(listed.map((p) => p.itemId)).toEqual([second.item.id, first.item.id]);
  expect(listed[0]).toMatchObject({
    itemId: second.item.id,
    proposedPriority: "high",
    proposedBy: "ada",
  });

  const cleared = await reviseWork(db, {
    actor: ADA,
    itemId: second.item.id,
    expectedVersion: ranked.start.version,
    proposedPriority: null,
  });
  if (!cleared.ok) throw new Error(cleared.refusal.message);
  expect(cleared.item.proposedPriority).toBeNull();
  const reloaded = await db.run((q) => proposedWorkSteps(q, "workspace"));
  expect(reloaded.map((p) => p.itemId)).toEqual([first.item.id, second.item.id]);
  expect(reloaded.find((p) => p.itemId === second.item.id)?.proposedPriority).toBe("normal");

  const started = await startWork(db, {
    actor: ADA,
    itemId: second.item.id,
    expectedVersion: cleared.start.version,
    now: 2_000,
  });
  if (!started.ok) throw new Error(started.refusal.message);
  expect(started.started).toBe(true);
  const lateEdit = await reviseWork(db, {
    actor: ADA,
    itemId: second.item.id,
    expectedVersion: cleared.start.version,
    proposedPriority: "high",
  });
  expect(!lateEdit.ok && lateEdit.refusal.reason).toBe("not_proposed");
});

test("proposal priority edits keep proposer permission and approval checks", async () => {
  const db = await openStore();
  const saved = await saveWork(
    db,
    request({ actor: ADA, idempotencyKey: "proposal-ada", needsApproval: true }),
  );
  if (!saved.ok) throw new Error(saved.refusal.message);
  const unauthorized = await reviseWork(db, {
    actor: BO,
    itemId: saved.item.id,
    proposedPriority: "high",
  });
  expect(!unauthorized.ok && unauthorized.refusal.reason).toBe("actor");
  const approved = await approveWork(db, {
    actor: ADA,
    itemId: saved.item.id,
    version: saved.start.version,
  });
  expect(approved.ok).toBe(true);
  const revised = await reviseWork(db, {
    actor: ADA,
    itemId: saved.item.id,
    proposedPriority: "high",
  });
  if (!revised.ok) throw new Error(revised.refusal.message);
  expect(revised.start.version).toBe(saved.start.version + 1);
  const staleStart = await startWork(db, { actor: ADA, itemId: saved.item.id });
  expect(!staleStart.ok && staleStart.refusal.reason).toBe("changed");
});

test("a cancelled proposal does not start", async () => {
  const db = await openStore();
  const saved = await saveWork(db, request());
  if (!saved.ok) throw new Error(saved.refusal.message);
  const { applyWorkItemEventSteps } = await import("../src/db");
  await db.transaction((q) => applyWorkItemEventSteps(q, saved.item.id, "cancel"));
  const start = await startWork(db, { actor: ADA, itemId: saved.item.id });
  expect(!start.ok && start.refusal.reason).toBe("not_proposed");
});
