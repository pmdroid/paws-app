import { afterEach, expect, test } from "bun:test";
import {
  insertQueuedItem,
  listWorkItemOriginsSteps,
  recordWorkItemOriginSteps,
  requestWorkItemStartSteps,
  type Db,
} from "../src/db";
import {
  parseIssueDetailResponse,
  parseIssueListResponse,
  type IssueListItem,
} from "../src/dashboard/src/contract";
import { createLiveStatusProvider } from "../src/dashboard/src/live/provider";
import { approveWork, saveWork, startWork, type StartActor } from "../src/work-start";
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
      ]),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values([member("ada", "admin"), member("bo", "admin")]),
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

function provider(db: Db) {
  return createLiveStatusProvider(db, { now: () => new Date(NOW), env: {} });
}

async function listed(db: Db): Promise<IssueListItem[]> {
  const parsed = parseIssueListResponse(JSON.parse(JSON.stringify(await provider(db).issues())));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.response.issues;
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
    recordWorkItemOriginSteps(q, {
      itemId,
      workspaceId: "workspace",
      via: "mcp",
      grantId: GRANT,
      clientName: CLIENT,
      proposedBy: "ada",
      now: NOW - 10_000,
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

  await db.run((q) => requestWorkItemStartSteps(q, itemId, NOW - 5_000));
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

test("origins for many items come back from one read, and a second record keeps the first", async () => {
  const db = await openStore();
  const first = await propose(db, "mcp-a", "First", false);
  const second = await propose(db, "mcp-b", "Second", false);
  const record = (itemId: string, clientName: string) =>
    db.run((q) =>
      recordWorkItemOriginSteps(q, {
        itemId,
        workspaceId: "workspace",
        via: "mcp",
        grantId: null,
        clientName,
        proposedBy: "bo",
        now: NOW,
      }),
    );
  expect(await record(first, "Cursor")).toBe(true);
  expect(await record(second, "Zed")).toBe(true);
  expect(await record(first, "Other")).toBe(false);
  const origins = await db.run((q) => listWorkItemOriginsSteps(q, [first, second, "missing"]));
  expect([...origins.keys()].sort()).toEqual([first, second].sort());
  expect(origins.get(first)).toMatchObject({ clientName: "Cursor", proposer: "Bo", owner: null });
  expect(origins.get(second)?.clientName).toBe("Zed");
  expect(await db.run((q) => listWorkItemOriginsSteps(q, []))).toEqual(new Map());
});
