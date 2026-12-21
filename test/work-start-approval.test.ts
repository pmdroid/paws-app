import { afterEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import {
  createMcpGrantSteps,
  getWorkItemSteps,
  insertMcpTokenSteps,
  insertMcpWorkOriginSteps,
  itemOwnerUserIdSteps,
  listWorkItemEventRowsSteps,
  mcpWorkOriginSteps,
  requestMcpWorkStartSteps,
  upsertMcpClientSteps,
  workspaceMemberSteps,
  workStartAuditSteps,
  workStartSteps,
  type Db,
} from "../src/db";
import { newSecret, secretHash } from "../src/mcp-oauth/tokens";
import { startServer } from "../src/server";
import {
  GITHUB_UNCONFIRMED,
  handleWorkStartRequest,
  saveWork,
  type ReadRepositoryAccess,
} from "../src/work-start";
import {
  createWorkspaceAccess,
  issueWorkspaceSession,
  WORKSPACE_COOKIE,
  type WorkspacePrincipal,
} from "../src/workspace";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const W = "workspace";
const NOW = 1_800_000_000_000;
const CLIENT = "https://client.example/metadata.json";
const ORIGIN = "https://paws.example";

const member = (workspaceId: string, userId: string, role: string, revokedAt?: number) => ({
  workspaceId,
  userId,
  role,
  source: "linear",
  active: 1,
  checkedAt: 1,
  ...(revokedAt === undefined ? {} : { revokedAt }),
});

/** A fake live GitHub read that records each repository it was asked about. */
function fakeGitHub(answer: () => Promise<boolean> = async () => true) {
  const reads: string[] = [];
  const read: ReadRepositoryAccess = async (repository) => {
    reads.push(repository);
    return answer();
  };
  return { reads, read };
}

async function world() {
  const { db, close } = await tempStore();
  cleanups.push(close);
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workspace).values([
        { id: W, linearOrganizationId: "org", name: "Acme", createdAt: 1 },
        { id: "elsewhere", linearOrganizationId: "org-2", name: "Other", createdAt: 1 },
      ]),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values(
        ["ada", "bo", "oz", "cy", "eve"].map((id) => ({
          id,
          linearUserId: `linear-${id}`,
          name: id,
          email: `${id}@example.test`,
        })),
      ),
    (q) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values([
          member(W, "ada", "member"),
          member(W, "bo", "member"),
          member(W, "oz", "observer"),
          member(W, "cy", "member", 5),
          member("elsewhere", "eve", "member"),
        ]),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 1,
      }),
  );
  await db.run(function* (q) {
    yield* upsertMcpClientSteps(q, {
      workspaceId: W,
      clientId: CLIENT,
      kind: "cimd",
      name: "Example agent",
      redirectUris: ["https://client.example/callback"],
      createdAt: 0,
      metadataFetchedAt: 0,
    });
    yield* createMcpGrantSteps(q, {
      id: "G1",
      workspaceId: W,
      userId: "bo",
      clientId: CLIENT,
      label: "Bo's laptop",
      scopes: ["paws:runtime:read"],
      repositories: null,
      expiresAt: NOW * 2,
      now: NOW,
    });
  });
  return db;
}

/** Proposed work an outside agent added through MCP `add_work`, as Bo's connection. */
async function added(db: Db, key = "k1", workspaceId = W, userId = "bo", needsApproval = false) {
  const saved = await saveWork(db, {
    needsApproval,
    actor: { workspaceId, userId },
    title: "Sort widgets",
    brief: "Add a colour sort.",
    repository: "acme/widgets",
    mode: "code",
    idempotencyKey: key,
    now: NOW,
  });
  if (!saved.ok) throw new Error(saved.refusal.message);
  if (workspaceId === W)
    await db.run((q) =>
      insertMcpWorkOriginSteps(q, {
        itemId: saved.item.id,
        workspaceId,
        grantId: "G1",
        requestDigest: `digest-${key}`,
        now: NOW,
      }),
    );
  return saved.item.id;
}

const principal = (userId: string): WorkspacePrincipal => ({
  workspaceId: W,
  userId,
  role: "member",
  authenticatedAt: NOW,
  teamIds: [],
});

async function post(
  db: Db,
  userId: string,
  action: "start" | "dismiss",
  itemId: string,
  read: ReadRepositoryAccess,
) {
  const response = (await handleWorkStartRequest(
    new Request(`${ORIGIN}/api/work/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ itemId }),
    }),
    { store: db, principal: principal(userId), readRepository: read, now: () => NOW + 1 },
  ))!;
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function unchanged(db: Db, itemId: string) {
  const item = (await db.run((q) => getWorkItemSteps(q, itemId)))!;
  expect(item.state).toBe("proposed");
  expect(item.sessionId).toBe(itemId);
  expect(await db.run((q) => itemOwnerUserIdSteps(q, itemId))).toBeNull();
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.job)))).toEqual([]);
}

const audits = (db: Db, itemId: string) => db.run((q) => workStartAuditSteps(q, itemId));

describe("starting proposed work from the dashboard", () => {
  test("a member starts it once, becomes its owner, and one start is audited", async () => {
    const db = await world();
    const itemId = await added(db);
    const github = fakeGitHub();
    const response = await post(db, "ada", "start", itemId, github.read);
    expect(response).toEqual({ status: 200, body: { itemId, state: "queued" } });
    expect(github.reads).toEqual(["acme/widgets"]);
    expect(await db.run((q) => itemOwnerUserIdSteps(q, itemId))).toBe("ada");
    const events = await db.run((q) => listWorkItemEventRowsSteps(q, itemId));
    expect(events.filter((event) => event.event === "work_started")).toHaveLength(1);
    expect(await audits(db, itemId)).toEqual([
      {
        workspaceId: W,
        itemId,
        userId: "ada",
        action: "start",
        wayIn: "dashboard",
        grantId: "G1",
        outcome: "allowed",
        reason: null,
        createdAt: NOW + 1,
      },
    ]);

    const again = await post(db, "ada", "start", itemId, github.read);
    expect(again.status).toBe(409);
    const after = await db.run((q) => listWorkItemEventRowsSteps(q, itemId));
    expect(after.filter((event) => event.event === "work_started")).toHaveLength(1);
    expect((await audits(db, itemId)).map((entry) => entry.outcome)).toEqual(["allowed", "denied"]);
  });

  test("a start asked for through start_work waits until a member starts it, then clears", async () => {
    const db = await world();
    const itemId = await added(db);
    await db.run((q) => requestMcpWorkStartSteps(q, { itemId, grantId: "G1", now: NOW }));
    expect((await db.run((q) => mcpWorkOriginSteps(q, itemId)))?.startRequest).toEqual({
      at: NOW,
      grantId: "G1",
    });
    await unchanged(db, itemId);
    const response = await post(db, "bo", "start", itemId, fakeGitHub().read);
    expect(response.status).toBe(200);
    expect((await db.run((q) => mcpWorkOriginSteps(q, itemId)))?.startRequest).toBeNull();
    const events = await db.run((q) => listWorkItemEventRowsSteps(q, itemId));
    expect(events.filter((event) => event.event === "work_started")).toHaveLength(1);
    expect((await audits(db, itemId)).map((entry) => [entry.userId, entry.outcome])).toEqual([
      ["bo", "allowed"],
    ]);
  });

  test("work that waits for an approval is approved and started by the member's Start", async () => {
    const db = await world();
    const itemId = await added(db, "k3", W, "bo", true);
    expect((await post(db, "ada", "start", itemId, fakeGitHub().read)).status).toBe(200);
    const start = await db.run((q) => workStartSteps(q, itemId));
    expect([start?.approvedBy, start?.startedBy]).toEqual(["ada", "ada"]);
  });

  test("an observer and a revoked member are refused, and the refusals are audited", async () => {
    const db = await world();
    const itemId = await added(db);
    const github = fakeGitHub();
    const observer = await post(db, "oz", "start", itemId, github.read);
    expect(observer.status).toBe(403);
    const revoked = await post(db, "cy", "start", itemId, github.read);
    expect(revoked.status).toBe(403);
    expect(github.reads).toEqual([]);
    await unchanged(db, itemId);
    expect(
      (await audits(db, itemId)).map((entry) => [entry.userId, entry.outcome, entry.reason]),
    ).toEqual([
      ["oz", "denied", "actor"],
      ["cy", "denied", "actor"],
    ]);
  });

  test("a GitHub read that fails refuses with one message and changes nothing", async () => {
    const db = await world();
    const itemId = await added(db);
    const github = fakeGitHub(async () => {
      throw new Error("GitHub answered 502");
    });
    const response = await post(db, "ada", "start", itemId, github.read);
    expect(response).toEqual({ status: 503, body: { error: GITHUB_UNCONFIRMED } });
    expect(GITHUB_UNCONFIRMED).toBe(
      "GitHub could not confirm access to this repository. Try again.",
    );
    await unchanged(db, itemId);
    const ada = await db.run((q) => workspaceMemberSteps(q, W, "ada"));
    expect([ada?.active, ada?.revokedAt]).toEqual([true, null]);
    expect((await audits(db, itemId)).map((entry) => entry.reason)).toEqual(["github"]);
  });

  test("a repository no longer connected is refused before GitHub is read", async () => {
    const db = await world();
    const itemId = await added(db);
    await db.run((q) =>
      q.exec(
        q.orm
          .delete(q.t.repositoryCatalog)
          .where(eq(q.t.repositoryCatalog.repository, "acme/widgets")),
      ),
    );
    const github = fakeGitHub();
    const response = await post(db, "ada", "start", itemId, github.read);
    expect(response.status).toBe(409);
    expect(github.reads).toEqual([]);
    await unchanged(db, itemId);
    const events = await db.run((q) => listWorkItemEventRowsSteps(q, itemId));
    expect(events.filter((event) => event.event === "work_started")).toEqual([]);
  });

  test("an unknown item and one in another workspace get the same 404", async () => {
    const db = await world();
    const hidden = await added(db, "k2", "elsewhere", "eve");
    const github = fakeGitHub();
    const unknown = await post(db, "ada", "start", "01UNKNOWN0000000000000000", github.read);
    const invisible = await post(db, "ada", "start", hidden, github.read);
    const dismissed = await post(db, "ada", "dismiss", hidden, github.read);
    expect(unknown.status).toBe(404);
    expect(invisible).toEqual(unknown);
    expect(dismissed).toEqual(unknown);
    expect((await db.run((q) => getWorkItemSteps(q, hidden)))?.state).toBe("proposed");
  });

  test("dismiss cancels the item, clears a waiting start and cannot be followed by a start", async () => {
    const db = await world();
    const itemId = await added(db);
    await db.run((q) => requestMcpWorkStartSteps(q, { itemId, grantId: "G1", now: NOW }));
    const github = fakeGitHub();
    expect(await post(db, "ada", "dismiss", itemId, github.read)).toEqual({
      status: 200,
      body: { itemId, state: "cancelled" },
    });
    expect((await db.run((q) => mcpWorkOriginSteps(q, itemId)))?.startRequest).toBeNull();
    expect((await post(db, "ada", "start", itemId, github.read)).status).toBe(409);
    expect((await post(db, "ada", "dismiss", itemId, github.read)).status).toBe(409);
    expect(github.reads).toEqual([]);
    expect(
      (await audits(db, itemId)).map((entry) => [entry.action, entry.outcome, entry.reason]),
    ).toEqual([
      ["dismiss", "allowed", null],
      ["start", "denied", "not_proposed"],
      ["dismiss", "denied", "not_proposed"],
    ]);
  });
});

describe("the start routes behind the dashboard session", () => {
  async function served(db: Db) {
    const reservation = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = reservation.port!;
    await reservation.stop(true);
    const origin = `http://127.0.0.1:${port}`;
    const access = createWorkspaceAccess({
      store: db,
      publicUrl: origin,
      clientId: "fixture",
      installedOrganization: { id: "org", name: "Acme" },
      memberships: {
        installation: async () => ({ id: "org", name: "Acme" }),
        member: async (organizationId, userId) => ({
          organizationId,
          userId,
          active: true,
          guest: false,
          admin: false,
          teamIds: [],
        }),
      },
    });
    const github = fakeGitHub();
    const server = startServer({
      port,
      hostname: "127.0.0.1",
      db,
      webhooks: false,
      workspaceAccess: access,
      readRepositoryAccess: github.read,
    });
    cleanups.push(() => server.stop(true));
    const { token, session } = await issueWorkspaceSession(db, {
      workspaceId: W,
      userId: "ada",
      now: Date.now(),
    });
    const send = (itemId: string, headers: Record<string, string>) =>
      fetch(`${origin}/api/work/start`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, ...headers },
        body: JSON.stringify({ itemId }),
      });
    return { send, github, cookie: `${WORKSPACE_COOKIE}=${token}`, csrf: session.csrfToken };
  }

  test("an MCP access token without a session cookie is refused and changes nothing", async () => {
    const db = await world();
    const itemId = await added(db);
    const token = newSecret();
    await db.run((q) =>
      insertMcpTokenSteps(q, {
        tokenHash: secretHash(token),
        grantId: "G1",
        kind: "access",
        expiresAt: Date.now() + 600_000,
        now: Date.now(),
      }),
    );
    const { send, github, cookie, csrf } = await served(db);
    const bearer = await send(itemId, { authorization: `Bearer ${token}` });
    expect(bearer.status).toBe(401);
    const noCsrf = await send(itemId, { cookie });
    expect(noCsrf.status).toBe(403);
    expect(github.reads).toEqual([]);
    await unchanged(db, itemId);
    expect(await audits(db, itemId)).toEqual([]);
    const denied = await db.run((q) =>
      q.all(
        q.orm
          .select()
          .from(q.t.workspaceAccessAudit)
          .where(
            and(
              eq(q.t.workspaceAccessAudit.action, "access.denied"),
              eq(q.t.workspaceAccessAudit.subject, "/api/work/start"),
            ),
          ),
      ),
    );
    expect(denied).toHaveLength(1);

    const signedIn = await send(itemId, { cookie, "x-paws-csrf": csrf });
    expect(signedIn.status).toBe(200);
    expect(github.reads).toEqual(["acme/widgets"]);
  });
});
