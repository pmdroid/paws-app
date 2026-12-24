import { afterEach, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  createMcpGrantSteps,
  enqueueJob,
  getWorkItemSteps,
  listItemBlockerNodesSteps,
  mcpStartRequestSteps,
  savePlanProposalSteps,
  workItemParentSteps,
  workspaceSessionIds,
  workStartSteps,
  type Db,
} from "../src/db";
import { saveFollowUpsSteps } from "../src/follow-ups";
import { itemReadiness } from "../src/intake";
import {
  createLiveWorkWriter,
  createRuntimeMcpHandler,
  fakeRuntimeReader,
  repositoryOf,
  RUNTIME_READ_SCOPE,
  runtimeAuthInfo,
  WORK_WRITE_SCOPE,
  type RuntimeReadScope,
} from "../src/mcp";
import {
  createWorkRelationsRoute,
  saveWork,
  startWork,
  WORK_RELATIONS_API_PATH,
  type StartActor,
} from "../src/work-start";
import { issueWorkspaceSession, type WorkspacePrincipal } from "../src/workspace";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const W = "workspace";
const ADA: StartActor = { workspaceId: W, userId: "ada" };
const BO: StartActor = { workspaceId: W, userId: "bo" };
const WRITE = [RUNTIME_READ_SCOPE, WORK_WRITE_SCOPE];

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const user = (id: string, githubId: number) => ({
    id,
    githubId,
    name: id,
    email: `${id}@x.test`,
  });
  const member = (userId: string, role = "member") => ({
    workspaceId: W,
    userId,
    role,
    source: "manual",
    active: 1,
    checkedAt: 1,
  });
  const catalog = (repo: string) => ({
    repository: `acme/${repo}`,
    owner: "acme",
    repo,
    remoteUrl: `https://github.com/acme/${repo}.git`,
    defaultBranch: "main",
    refreshedAt: 1,
  });
  await seed(
    db,
    (q) => q.orm.insert(q.t.workspace).values({ id: W, name: "A", createdAt: 1 }),
    (q) => q.orm.insert(q.t.workspaceUser).values([user("ada", 1), user("bo", 2), user("ola", 3)]),
    (q) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values([member("ada"), member("bo"), member("ola", "observer")]),
    (q) => q.orm.insert(q.t.repositoryCatalog).values([catalog("widgets"), catalog("gadgets")]),
  );
  return db;
}

let counter = 0;
/** A saved item: its key, which the tool takes, and its id, which the store keeps. */
type Added = { id: string; key: string };

async function add(db: Db, actor = ADA, repository = "acme/widgets"): Promise<Added> {
  counter += 1;
  const saved = await saveWork(db, {
    actor,
    title: `Work ${counter}`,
    brief: "Do it.",
    repository,
    mode: "code",
    idempotencyKey: `key-${counter}`,
    now: counter,
  });
  if (!saved.ok) throw new Error(saved.refusal.message);
  return { id: saved.item.id, key: saved.item.key };
}

async function connect(db: Db, scopes: readonly string[] = WRITE, userId = "ada") {
  const scope: RuntimeReadScope = {
    workspaceId: W,
    userId,
    grantId: `grant-${userId}`,
    clientId: "probe",
    repositories: ["acme/widgets"],
    sessions: null,
    write: scopes.includes(WORK_WRITE_SCOPE),
  };
  const handler = createRuntimeMcpHandler({
    reader: fakeRuntimeReader({ repositoryOf }),
    writer: createLiveWorkWriter({ store: db, origin: () => null }),
  });
  const authInfo = runtimeAuthInfo(scope, new Date(Date.now() + 3_600_000), scopes);
  const client = new Client({ name: "paws-test", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://paws.test/mcp"), {
      fetch: (input, init) => handler.fetch(new Request(input.toString(), init), { authInfo }),
    }),
  );
  cleanups.push(async () => {
    await client.close();
    await handler.close();
  });
  const call = async (key: string, dependsOn: string[]) => {
    const result = await client.callTool({
      name: "set_dependencies",
      arguments: { key, depends_on: dependsOn },
    });
    const content = result.content as { text: string }[];
    return {
      isError: result.isError === true,
      body: JSON.parse(content[0]!.text) as { code?: string; key?: string; blockers?: unknown[] },
      text: content[0]!.text,
    };
  };
  const tools = async () => (await client.listTools()).tools.map((tool) => tool.name);
  return Object.assign(call, { tools });
}

function blockersOf(db: Db, id: string) {
  return db.run((q) => listItemBlockerNodesSteps(q, { id }));
}

const parentOf = async (db: Db, id: string) =>
  (await db.run((q) => workItemParentSteps(q, id)))?.id ?? null;

const ORIGIN = "https://paws.test";
type RouteReply = {
  key?: string;
  version?: number;
  dependsOn?: string[];
  parentKey?: string | null;
  readiness?: string;
  blocking?: string[];
  reason?: string;
  error?: string;
};
async function putRelations(
  db: Db,
  userId: string,
  body: unknown,
  options: {
    role?: WorkspacePrincipal["role"];
    access?: boolean;
    csrf?: string | null;
    origin?: string | null;
  } = {},
): Promise<{ status: number; body: RouteReply }> {
  const access = await (async () => {
    const { session } = await issueWorkspaceSession(db, {
      workspaceId: W,
      userId,
      now: 2_000,
    });
    return {
      principal: {
        workspaceId: W,
        userId,
        role: options.role ?? "member",
        authenticatedAt: 2_000,
        teamIds: [],
      } satisfies WorkspacePrincipal,
      session,
      origin: ORIGIN,
      sessionIds: await workspaceSessionIds(db, W, userId, "client"),
    };
  })();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.origin !== null) headers["origin"] = options.origin ?? ORIGIN;
  if (options.csrf !== null) headers["x-paws-csrf"] = options.csrf ?? access.session.csrfToken;
  const route = createWorkRelationsRoute({ db, now: () => 2_500 });
  const response = await route(
    new Request(`${ORIGIN}${WORK_RELATIONS_API_PATH}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    }),
    options.access === false ? undefined : access,
  );
  return { status: response!.status, body: (await response!.json()) as RouteReply };
}

test("native relationship edit is atomic", async () => {
  const db = await openStore();
  const [a, b, c, d] = [await add(db), await add(db), await add(db), await add(db)];
  const body = (key: string, version: number, dependsOn: string[], parentKey: string | null) => ({
    key,
    version,
    dependsOn,
    parentKey,
  });
  const graphs = () =>
    Promise.all([
      blockersOf(db, a.id),
      blockersOf(db, b.id),
      blockersOf(db, c.id),
      parentOf(db, a.id),
      parentOf(db, b.id),
      parentOf(db, c.id),
    ]);
  const initial = await graphs();

  expect(
    (await putRelations(db, "ada", body(a.key, 0, [b.key], null), { access: false })).status,
  ).toBe(401);
  expect(
    (await putRelations(db, "ada", body(a.key, 0, [b.key], null), { csrf: "wrong" })).status,
  ).toBe(403);
  expect((await putRelations(db, "ola", body(a.key, 0, [b.key], null))).body).toMatchObject({
    reason: "actor",
  });
  expect((await putRelations(db, "bo", body(a.key, 0, [b.key], null))).body).toMatchObject({
    reason: "not_found",
  });
  expect(await graphs()).toEqual(initial);

  const linked = await putRelations(db, "ada", body(a.key, 0, [b.key], null));
  expect(linked).toMatchObject({
    status: 200,
    body: { key: a.key, version: 1, dependsOn: [b.key], parentKey: null, readiness: "blocked" },
  });
  expect(await blockersOf(db, a.id)).toEqual([{ kind: "item", ref: b.id }]);
  expect((await db.run((q) => getWorkItemSteps(q, a.id)))!.state).toBe("proposed");
  expect((await db.run((q) => workStartSteps(q, a.id)))!.startedAt).toBeNull();

  const cleared = await putRelations(db, "ada", body(a.key, 1, [], null));
  expect(cleared).toMatchObject({
    status: 200,
    body: { version: 2, dependsOn: [], readiness: "ready" },
  });
  expect(await blockersOf(db, a.id)).toEqual([]);

  const attached = await putRelations(db, "ada", body(a.key, 2, [b.key], c.key));
  expect(attached).toMatchObject({
    status: 200,
    body: { version: 3, dependsOn: [b.key], parentKey: c.key },
  });
  expect(await parentOf(db, a.id)).toBe(c.id);
  const repeated = await putRelations(db, "ada", body(a.key, 3, [b.key], c.key));
  expect(repeated).toMatchObject({ status: 200, body: { version: 3, parentKey: c.key } });
  const detached = await putRelations(db, "ada", body(a.key, 3, [b.key], null));
  expect(detached).toMatchObject({ status: 200, body: { version: 4, parentKey: null } });
  expect(await parentOf(db, a.id)).toBeNull();

  expect((await putRelations(db, "ada", body(b.key, 0, [c.key], null))).status).toBe(200);
  const beforeCycle = await graphs();
  expect((await putRelations(db, "ada", body(c.key, 0, [a.key], d.key))).body).toMatchObject({
    reason: "dependency_cycle",
  });
  expect(await graphs()).toEqual(beforeCycle);

  expect((await putRelations(db, "ada", body(a.key, 4, [b.key], b.key))).status).toBe(200);
  const beforeParentCycle = await graphs();
  const cyclicParent = await putRelations(db, "ada", body(b.key, 1, [], a.key));
  expect(cyclicParent).toMatchObject({ status: 409, body: { reason: "parent_cycle" } });
  expect(await graphs()).toEqual(beforeParentCycle);
  expect(await blockersOf(db, b.id)).toEqual([{ kind: "item", ref: c.id }]);
  expect(await parentOf(db, b.id)).toBeNull();
  expect(await parentOf(db, a.id)).toBe(b.id);
  expect((await db.run((q) => workStartSteps(q, b.id)))!.version).toBe(1);

  const started = await startWork(db, { actor: ADA, itemId: a.id, now: 3_000 });
  expect(started.ok).toBe(true);
  const stale = await putRelations(db, "ada", body(a.key, 5, [], null));
  expect(stale).toMatchObject({ status: 409, body: { reason: "stale_version" } });
  expect(await blockersOf(db, a.id)).toEqual([{ kind: "item", ref: b.id }]);
  expect(await parentOf(db, a.id)).toBe(b.id);

  const edited = await putRelations(db, "ada", body(d.key, 0, [b.key], c.key));
  expect(edited.status).toBe(200);
  const raced = await startWork(db, {
    actor: ADA,
    itemId: d.id,
    expectedVersion: 0,
    now: 4_000,
  });
  expect(!raced.ok && raced.refusal.reason).toBe("changed");
  expect((await db.run((q) => getWorkItemSteps(q, d.id)))!.state).toBe("proposed");
  expect(await blockersOf(db, d.id)).toEqual([{ kind: "item", ref: b.id }]);
  expect(await parentOf(db, d.id)).toBe(c.id);
});

test("A waits for B until B merges, and the tool answers each blocker's key and state", async () => {
  const db = await openStore();
  const a = await add(db);
  const b = await add(db);
  const call = await connect(db);
  const sent = () =>
    db.run(function* (q) {
      const jobs = yield* q.all(q.orm.select().from(q.t.job));
      const outbox = yield* q.all(q.orm.select().from(q.t.outbox));
      return jobs.length + outbox.length;
    });
  const before = await sent();
  const result = await call(a.key, [b.key]);
  expect(await sent()).toBe(before);
  expect(result).toMatchObject({
    isError: false,
    body: { key: a.key, blockers: [{ key: b.key, state: "proposed" }] },
  });
  expect(await blockersOf(db, a.id)).toEqual([{ kind: "item", ref: b.id }]);
  const started = await startWork(db, { actor: ADA, itemId: a.id });
  expect(started.ok).toBe(true);
  expect(await itemReadiness(db, a.id, "start")).toBe("blocked");
  await db.transaction((q) =>
    q.exec(q.orm.update(q.t.workItem).set({ state: "merged" }).where(eq(q.t.workItem.id, b.id))),
  );
  await seed(db, (q) =>
    q.orm.insert(q.t.remoteMergeFact).values({
      itemId: b.id,
      repositoryOwner: "acme",
      repositoryName: "widgets",
      pullNumber: 1,
      mergeSha: "abc",
      confirmedAt: 2,
    }),
  );
  expect(await itemReadiness(db, a.id, "start")).toBeNull();
});

test("two-item, three-item and self cycles are refused and write nothing", async () => {
  const db = await openStore();
  const [a, b, c] = [await add(db), await add(db), await add(db)];
  const call = await connect(db);
  expect((await call(a.key, [b.key])).isError).toBe(false);
  expect((await call(b.key, [a.key])).body.code).toBe("dependency_cycle");
  expect(await blockersOf(db, b.id)).toEqual([]);
  expect((await call(b.key, [c.key])).isError).toBe(false);
  expect((await call(c.key, [a.key])).body.code).toBe("dependency_cycle");
  expect(await blockersOf(db, c.id)).toEqual([]);
  expect((await call(a.key, [a.key])).body.code).toBe("dependency_cycle");
  expect(await blockersOf(db, a.id)).toEqual([{ kind: "item", ref: b.id }]);
});

test("a cycle through finished work is refused, not an error", async () => {
  const db = await openStore();
  const [a, b] = [await add(db), await add(db)];
  const call = await connect(db);
  expect((await call(a.key, [b.key])).isError).toBe(false);
  await db.transaction((q) =>
    q.exec(q.orm.update(q.t.workItem).set({ state: "cancelled" }).where(eq(q.t.workItem.id, a.id))),
  );
  expect((await call(b.key, [a.key])).body.code).toBe("dependency_cycle");
  expect(await blockersOf(db, b.id)).toEqual([]);
});

test("an unknown key, work out of reach and another member's work get one not_found body", async () => {
  const db = await openStore();
  const mine = (await add(db)).key;
  const gadgets = (await add(db, ADA, "acme/gadgets")).key;
  const bos = (await add(db, BO)).key;
  const call = await connect(db);
  const answers = [
    await call("NOPE-1", []),
    await call(gadgets, []),
    await call(bos, []),
    await call(mine, ["NOPE-1"]),
    await call(mine, [gadgets]),
  ];
  for (const answer of answers) {
    expect(answer.isError).toBe(true);
    expect(answer.text).toBe(answers[0]!.text);
  }
  expect(answers[0]!.body.code).toBe("not_found");
  for (const key of [gadgets, bos, mine]) expect(answers[0]!.text).not.toContain(key);
});

test("work another member added is a blocker; started work belongs to its starter", async () => {
  const db = await openStore();
  const mine = await add(db);
  const bos = await add(db, BO);
  expect((await (await connect(db))(mine.key, [bos.key])).isError).toBe(false);
  await startWork(db, { actor: BO, itemId: mine.id });
  expect((await (await connect(db))(mine.key, [])).body.code).toBe("not_found");
  const asBo = await connect(db, WRITE, "bo");
  expect((await asBo(mine.key, [])).body).toEqual({ key: mine.key, blockers: [] });
  expect(await blockersOf(db, mine.id)).toEqual([]);
});

test("more than 20 blockers, finished work and a read-only connection are refused", async () => {
  const db = await openStore();
  const target = await add(db);
  const many: string[] = [];
  for (let index = 0; index < 21; index += 1) many.push((await add(db)).key);
  const call = await connect(db);
  expect((await call(target.key, many)).body.code).toBe("too_many_dependencies");
  expect((await call(target.key, many.slice(0, 20))).isError).toBe(false);
  await db.transaction((q) =>
    q.exec(
      q.orm.update(q.t.workItem).set({ state: "completed" }).where(eq(q.t.workItem.id, target.id)),
    ),
  );
  expect((await call(target.key, [])).body.code).toBe("work_finished");
  const readOnly = await connect(db, [RUNTIME_READ_SCOPE]);
  expect(await readOnly.tools()).not.toContain("set_dependencies");
  const audit = await db.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit)));
  expect(audit.map((row) => row.action)).toEqual([
    "mcp.set_dependencies.too_many_dependencies",
    "mcp.set_dependencies.accepted",
    "mcp.set_dependencies.work_finished",
  ]);
});

test("the blockers of work that came from an issue can't be changed in Paws", async () => {
  const db = await openStore();
  const [target, other] = [await add(db), await add(db)];
  await db.transaction((q) =>
    q.exec(
      q.orm
        .update(q.t.workItem)
        .set({ issueProvider: "jira", issueExternalId: "10001", issueKey: "ACME-1" })
        .where(eq(q.t.workItem.id, target.id)),
    ),
  );
  const call = await connect(db);
  expect((await call(target.key, [other.key])).body.code).toBe("managed_relation");
  expect(await blockersOf(db, target.id)).toEqual([]);
});

test("retrying identical relationships leaves versions and pending starts unchanged", async () => {
  const db = await openStore();
  const blocker = await add(db);
  await seed(db, (q) =>
    q.orm.insert(q.t.mcpClient).values({
      workspaceId: W,
      clientId: "probe",
      kind: "registered",
      name: "Probe",
      redirectUris: ["http://127.0.0.1/callback"],
      createdAt: 1,
    }),
  );
  await db.transaction((q) =>
    createMcpGrantSteps(q, {
      id: "grant-ada",
      workspaceId: W,
      userId: "ada",
      clientId: "probe",
      label: "Probe",
      scopes: [...WRITE],
      repositories: null,
      expiresAt: 10_000_000,
      now: 1,
    }),
  );
  const scope: RuntimeReadScope = {
    workspaceId: W,
    userId: "ada",
    grantId: "grant-ada",
    clientId: "probe",
    repositories: ["acme/widgets"],
    sessions: null,
    write: true,
  };
  const writer = createLiveWorkWriter({ store: db, origin: () => null });
  const saved = await saveWork(db, {
    actor: ADA,
    title: "Keep blockers stable",
    brief: "Retry the same relationship edit.",
    repository: "acme/widgets",
    mode: "code",
    idempotencyKey: "stable-1",
    needsApproval: true,
    now: 500,
  });
  if (!saved.ok) throw new Error(saved.refusal.message);
  const key = saved.item.key;
  const setDependencies = writer.setDependencies;
  if (!setDependencies) throw new Error("MCP writer has no set_dependencies.");
  const first = await setDependencies(scope, { key, dependsOn: [blocker.key] });
  if (!first.ok) throw new Error(first.reason);
  const asked = await writer.startWork(scope, { id: key, idempotencyKey: "start-1" });
  expect(asked.status).toBe("requested");
  const before = (await db.run((q) => workStartSteps(q, first.itemId)))!.version;

  expect(await setDependencies(scope, { key, dependsOn: [blocker.key] })).toMatchObject({
    ok: true,
  });
  expect((await db.run((q) => workStartSteps(q, first.itemId)))!.version).toBe(before);
  expect((await db.run((q) => mcpStartRequestSteps(q, first.itemId)))!.resolution).toBeNull();

  const route = await putRelations(db, "ada", {
    key,
    version: before,
    dependsOn: [blocker.key],
    parentKey: null,
  });
  expect(route).toMatchObject({ status: 200, body: { version: before } });
  expect((await db.run((q) => workStartSteps(q, first.itemId)))!.version).toBe(before);
  expect((await db.run((q) => mcpStartRequestSteps(q, first.itemId)))!.resolution).toBeNull();
});

test("legacy plan links stay managed while manual follow-up links can change", async () => {
  const db = await openStore();
  const removeMarkers = () =>
    db.run((q) =>
      q.exec(
        q.orm
          .delete(q.t.itemFiledIssue)
          .where(inArray(q.t.itemFiledIssue.sourceKind, ["managed-parent", "managed-blocker"])),
      ),
    );
  const drafts = [
    {
      title: "First legacy step",
      description: "Do the first step.",
      acceptanceCriteria: ["First done."],
      blockedBy: [],
    },
    {
      title: "Second legacy step",
      description: "Do the second step.",
      acceptanceCriteria: ["Second done."],
      blockedBy: [0],
    },
  ];
  const origin = await add(db);
  await db.transaction((q) =>
    savePlanProposalSteps(q, {
      questionId: "plan-legacy",
      itemId: origin.id,
      parentIssueId: null,
      repository: "acme/widgets",
      drafts,
      now: 5_000,
    }),
  );
  const planned = await db.transaction((q) =>
    saveFollowUpsSteps(q, {
      originItemId: origin.id,
      kind: "plan",
      key: "plan:plan-legacy",
      drafts,
      now: 5_050,
    }),
  );
  if (!planned.ok) throw new Error(planned.refusal.message);
  const [first, second] = planned.items;
  await removeMarkers();
  expect(
    await putRelations(db, "ada", {
      key: second!.identifier,
      version: 0,
      dependsOn: [],
      parentKey: origin.key,
    }),
  ).toMatchObject({ status: 409, body: { reason: "managed_relation" } });
  expect(
    await putRelations(db, "ada", {
      key: second!.identifier,
      version: 0,
      dependsOn: [first!.identifier],
      parentKey: null,
    }),
  ).toMatchObject({ status: 409, body: { reason: "managed_relation" } });
  expect(await blockersOf(db, second!.id)).toEqual([{ kind: "item", ref: first!.id }]);

  const soleOrigin = await add(db);
  const soleDrafts = [
    {
      title: "Only legacy step",
      description: "Do the only step.",
      acceptanceCriteria: ["Only step done."],
      blockedBy: [],
    },
  ];
  await db.transaction((q) =>
    savePlanProposalSteps(q, {
      questionId: "plan-sole",
      itemId: soleOrigin.id,
      parentIssueId: null,
      repository: "acme/widgets",
      drafts: soleDrafts,
      now: 5_100,
    }),
  );
  const sole = await db.transaction((q) =>
    saveFollowUpsSteps(q, {
      originItemId: soleOrigin.id,
      kind: "plan",
      key: "plan:plan-sole",
      drafts: soleDrafts,
      now: 5_150,
    }),
  );
  if (!sole.ok) throw new Error(sole.refusal.message);
  await removeMarkers();
  expect(
    await putRelations(db, "ada", {
      key: sole.items[0]!.identifier,
      version: 0,
      dependsOn: [],
      parentKey: null,
    }),
  ).toMatchObject({ status: 409, body: { reason: "managed_relation" } });

  const manualOrigin = await add(db);
  const manualDrafts = [
    { title: "Manual one", description: "First.", acceptanceCriteria: [], blockedBy: [] },
    { title: "Manual two", description: "Second.", acceptanceCriteria: [], blockedBy: [] },
  ];
  const manual = await db.transaction((q) =>
    saveFollowUpsSteps(q, {
      originItemId: manualOrigin.id,
      kind: "finding",
      key: "finding:manual",
      drafts: manualDrafts,
      now: 5_200,
    }),
  );
  if (!manual.ok) throw new Error(manual.refusal.message);
  const [one, two] = manual.items;
  const attached = await putRelations(db, "ada", {
    key: one!.identifier,
    version: 0,
    dependsOn: [],
    parentKey: manualOrigin.key,
  });
  expect(attached).toMatchObject({
    status: 200,
    body: { parentKey: manualOrigin.key },
  });
  expect(await parentOf(db, one!.id)).toBe(manualOrigin.id);
  const detached = await putRelations(db, "ada", {
    key: one!.identifier,
    version: attached.body.version!,
    dependsOn: [],
    parentKey: null,
  });
  expect(detached).toMatchObject({ status: 200, body: { parentKey: null } });
  expect(await parentOf(db, one!.id)).toBeNull();

  const call = await connect(db);
  expect((await call(two!.identifier, [one!.identifier])).isError).toBe(false);
  const version = (await db.run((q) => workStartSteps(q, two!.id)))!.version;
  const cleared = await putRelations(db, "ada", {
    key: two!.identifier,
    version,
    dependsOn: [],
    parentKey: null,
  });
  expect(cleared).toMatchObject({ status: 200, body: { dependsOn: [] } });
  expect(await blockersOf(db, two!.id)).toEqual([]);
});

test("an MCP blocker edit keeps a queued reverify job on the new item version", async () => {
  const db = await openStore();
  const [a, b] = [await add(db), await add(db)];
  await db.transaction((q) =>
    q.exec(q.orm.update(q.t.workItem).set({ state: "verifying" }).where(eq(q.t.workItem.id, a.id))),
  );
  const jobId = await enqueueJob(db, {
    queue: "run.reverify",
    payload: { itemId: a.id },
    now: 100,
  });
  const call = await connect(db);
  expect((await call(a.key, [b.key])).isError).toBe(false);
  const [job] = await db.run((q) =>
    q.all(
      q.orm.select({ itemVersion: q.t.job.itemVersion }).from(q.t.job).where(eq(q.t.job.id, jobId)),
    ),
  );
  const item = (await db.run((q) => getWorkItemSteps(q, a.id)))!;
  expect(job!.itemVersion).toBe(item.version);
});

test("the original proposer keeps edit rights after another member starts the work", async () => {
  const db = await openStore();
  const [a, blocker] = [await add(db), await add(db)];
  const started = await startWork(db, { actor: BO, itemId: a.id, now: 3_000 });
  expect(started.ok).toBe(true);
  const version = (await db.run((q) => workStartSteps(q, a.id)))!.version;
  const edited = await putRelations(db, "ada", {
    key: a.key,
    version,
    dependsOn: [blocker.key],
    parentKey: null,
  });
  expect(edited.status).toBe(200);
  expect(await blockersOf(db, a.id)).toEqual([{ kind: "item", ref: blocker.id }]);
});
