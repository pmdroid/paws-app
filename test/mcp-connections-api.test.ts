import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  createMcpGrantSteps,
  mcpGrantSteps,
  syncWorkspaceMember,
  upsertMcpClientSteps,
  type Db,
} from "../src/db";
import { RUNTIME_READ_SCOPE, WORK_WRITE_SCOPE } from "../src/outside-requests";
import { handleMcpConnectionsRequest } from "../src/mcp-oauth/connections";
import type { WorkspacePrincipal } from "../src/workspace";
import { tempStore } from "./pglite";
import { MCP_ADDRESS } from "./signed-in-plugins";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const ORIGIN = "https://paws.example";

let db: Db;
let close: () => Promise<void>;

const principal = (userId: string, role: "admin" | "member" = "member"): WorkspacePrincipal => ({
  workspaceId: "ws",
  userId,
  role,
  authenticatedAt: NOW,
  teamIds: [],
});

async function seed() {
  await db.transaction(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org-ws", name: "ws", createdAt: 0 }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceRepository).values([
        { workspaceId: "ws", repository: "acme/app", teamId: "team-a" },
        { workspaceId: "ws", repository: "acme/api", teamId: "team-a" },
        { workspaceId: "ws", repository: "acme/secret", teamId: "team-b" },
      ]),
    );
    for (const id of ["ada", "bob"])
      yield* q.exec(
        q.orm
          .insert(q.t.workspaceUser)
          .values({ id, linearUserId: `linear-${id}`, name: id, email: `${id}@example.test` }),
      );
    yield* upsertMcpClientSteps(q, {
      workspaceId: "ws",
      clientId: "https://claude.ai/client.json",
      kind: "cimd",
      name: "Claude Code",
      redirectUris: ["http://127.0.0.1/callback"],
      createdAt: NOW - DAY,
      metadataFetchedAt: NOW - DAY,
    });
    const grant = (id: string, userId: string, expiresAt: number) =>
      createMcpGrantSteps(q, {
        address: MCP_ADDRESS,
        id,
        workspaceId: "ws",
        userId,
        clientId: "https://claude.ai/client.json",
        label: `${userId} laptop`,
        scopes: ["paws:read"],
        repositories: id === "ada-narrow" ? ["acme/app"] : null,
        expiresAt,
        now: NOW - DAY,
      });
    yield* grant("ada-active", "ada", NOW + 30 * DAY);
    yield* grant("ada-narrow", "ada", NOW - 1);
    yield* grant("bob-active", "bob", NOW + 30 * DAY);
    for (const [id, userId] of [
      ["ada-write", "ada"],
      ["bob-write", "bob"],
    ] as const)
      yield* createMcpGrantSteps(q, {
        address: MCP_ADDRESS,
        id,
        workspaceId: "ws",
        userId,
        clientId: "https://claude.ai/client.json",
        label: `${userId} agent`,
        scopes: [RUNTIME_READ_SCOPE, WORK_WRITE_SCOPE],
        repositories: null,
        startRepositories: ["acme/app"],
        expiresAt: NOW + 30 * DAY,
        now: NOW - DAY / 2,
      });
  });
  for (const id of ["ada", "bob"])
    await syncWorkspaceMember(db, {
      workspaceId: "ws",
      userId: id,
      role: "member",
      active: true,
      teamIds: ["team-a"],
      now: NOW - DAY,
    });
}

const setStarts = (userId: string, id: string, startRepositories: unknown) =>
  call(userId, {
    method: "POST",
    path: "/api/mcp-connections/start-repositories",
    body: JSON.stringify({ id, startRepositories }),
  });

const call = (
  userId: string,
  init: { method?: string; path?: string; body?: string; headers?: Record<string, string> } = {},
  role: "admin" | "member" = "member",
) =>
  handleMcpConnectionsRequest(
    new Request(`${ORIGIN}${init.path ?? "/api/mcp-connections"}`, {
      method: init.method ?? "GET",
      headers:
        init.headers ?? (init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.body === undefined ? {} : { body: init.body }),
    }),
    { store: db, principal: principal(userId, role), now: () => NOW },
  );

const revoke = (userId: string, id: string, role: "admin" | "member" = "member") =>
  call(
    userId,
    { method: "POST", path: "/api/mcp-connections/revoke", body: JSON.stringify({ id }) },
    role,
  );

async function listed(userId: string, role: "admin" | "member" = "member") {
  const response = (await call(userId, {}, role))!;
  expect(response.status).toBe(200);
  return ((await response.json()) as { connections: { id: string; state: string }[] }).connections;
}

beforeEach(async () => {
  ({ db, close } = await tempStore());
  await seed();
});

afterEach(async () => {
  await close();
});

describe("MCP connections API", () => {
  test("lists only the member's own connections with their state", async () => {
    const response = (await call("ada"))!;
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { connections } = (await response.json()) as {
      connections: Record<string, unknown>[];
    };
    expect(connections.map((entry) => [entry.id, entry.state]).sort()).toEqual([
      ["ada-active", "active"],
      ["ada-narrow", "expired"],
      ["ada-write", "active"],
    ]);
    const active = connections.find((entry) => entry.id === "ada-active")!;
    expect(active).toEqual({
      id: "ada-active",
      address: MCP_ADDRESS,
      label: "ada laptop",
      client: "Claude Code",
      scopes: ["paws:read"],
      repositories: null,
      startRepositories: [],
      startableRepositories: [],
      createdAt: new Date(NOW - DAY).toISOString(),
      expiresAt: new Date(NOW + 30 * DAY).toISOString(),
      lastUsedAt: null,
      revokedAt: null,
      state: "active",
    });
    expect(connections.find((entry) => entry.id === "ada-narrow")!.repositories).toEqual([
      "acme/app",
    ]);
    expect(connections.find((entry) => entry.id === "ada-write")).toMatchObject({
      scopes: [RUNTIME_READ_SCOPE, WORK_WRITE_SCOPE],
      startRepositories: ["acme/app"],
      startableRepositories: ["acme/api", "acme/app"],
    });
  });

  test("an admin sees only their own connections", async () => {
    expect((await listed("bob", "admin")).map((entry) => entry.id).sort()).toEqual([
      "bob-active",
      "bob-write",
    ]);
  });

  test("revoking an own connection marks it revoked and audits it", async () => {
    const response = (await revoke("ada", "ada-active"))!;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revoked: true });
    expect((await listed("ada")).find((entry) => entry.id === "ada-active")!.state).toBe("revoked");
    const audit = await db.run((q) =>
      q.all(
        q.orm
          .select({
            action: q.t.workspaceAccessAudit.action,
            subject: q.t.workspaceAccessAudit.subject,
          })
          .from(q.t.workspaceAccessAudit)
          .where(eq(q.t.workspaceAccessAudit.userId, "ada")),
      ),
    );
    expect(audit.filter((entry) => entry.action.startsWith("mcp."))).toEqual([
      { action: "mcp.connection.revoked", subject: "ada-active" },
    ]);
    expect((await revoke("ada", "ada-active"))!.status).toBe(404);
  });

  test("revoking another member's connection is not found, even for an admin", async () => {
    expect((await revoke("ada", "bob-active"))!.status).toBe(404);
    expect((await revoke("ada", "bob-active", "admin"))!.status).toBe(404);
    expect((await revoke("ada", "missing"))!.status).toBe(404);
    expect((await listed("bob")).map((entry) => entry.state)).toEqual(["active", "active"]);
  });

  test("a malformed body is refused", async () => {
    for (const body of ["{", "{}", '{"id":""}', '{"id":1}', '{"id":"ada-active","extra":1}'])
      expect(
        (await call("ada", { method: "POST", path: "/api/mcp-connections/revoke", body }))!.status,
      ).toBe(400);
    expect((await listed("ada")).every((entry) => entry.state !== "revoked")).toBe(true);
  });

  test("an oversize body is refused", async () => {
    const body = JSON.stringify({ id: "ada-active", pad: "x".repeat(8192) });
    expect(
      (await call("ada", { method: "POST", path: "/api/mcp-connections/revoke", body }))!.status,
    ).toBe(413);
  });

  test("a member changes the advance-approved repositories of their own write connection", async () => {
    const response = (await setStarts("ada", "ada-write", ["ACME/api", "acme/app", "acme/api"]))!;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ startRepositories: ["acme/api", "acme/app"] });
    expect((await db.run((q) => mcpGrantSteps(q, "ada-write")))!.startRepositories).toEqual([
      "acme/api",
      "acme/app",
    ]);
    expect((await setStarts("ada", "ada-write", []))!.status).toBe(200);
    expect((await db.run((q) => mcpGrantSteps(q, "ada-write")))!.startRepositories).toEqual([]);
    const audit = await db.run((q) =>
      q.all(
        q.orm
          .select({ action: q.t.workspaceAccessAudit.action })
          .from(q.t.workspaceAccessAudit)
          .where(eq(q.t.workspaceAccessAudit.subject, "ada-write")),
      ),
    );
    expect(audit.map((entry) => entry.action)).toEqual([
      "mcp.connection.start_repositories",
      "mcp.connection.start_repositories",
    ]);
  });

  test("advance-approved repositories are refused outside the member's repositories, for read-only, ended or other members' connections", async () => {
    expect((await setStarts("ada", "ada-write", ["acme/secret"]))!.status).toBe(400);
    expect((await setStarts("ada", "ada-active", ["acme/app"]))!.status).toBe(409);
    expect((await setStarts("ada", "bob-write", ["acme/app"]))!.status).toBe(404);
    expect((await setStarts("ada", "ada-narrow", ["acme/app"]))!.status).toBe(404);
    expect((await revoke("ada", "ada-write"))!.status).toBe(200);
    expect((await setStarts("ada", "ada-write", ["acme/app"]))!.status).toBe(404);
    for (const body of ["{}", '{"id":"bob-write"}', '{"id":"bob-write","startRepositories":"x"}'])
      expect(
        (await call("bob", {
          method: "POST",
          path: "/api/mcp-connections/start-repositories",
          body,
        }))!.status,
      ).toBe(400);
    expect((await call("bob", { path: "/api/mcp-connections/start-repositories" }))!.status).toBe(
      405,
    );
    expect((await db.run((q) => mcpGrantSteps(q, "bob-write")))!.startRepositories).toEqual([
      "acme/app",
    ]);
  });

  test("wrong methods and paths are refused, and other paths are not handled", async () => {
    expect((await call("ada", { method: "DELETE" }))!.status).toBe(405);
    expect((await call("ada", { path: "/api/mcp-connections/revoke" }))!.status).toBe(405);
    expect((await call("ada", { path: "/api/mcp-connections/other" }))!.status).toBe(404);
    expect(await call("ada", { path: "/api/mcp-connectionsx" })).toBeNull();
    expect(await call("ada", { path: "/api/costs" })).toBeNull();
  });
});

test("start requests list the member's pending starts, and a decision needs a known request", async () => {
  const response = (await call("ada", { path: "/api/mcp-connections/start-requests" }))!;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ startRequests: [] });
  const decide = (body: string) =>
    call("ada", { method: "POST", path: "/api/mcp-connections/start-requests/decide", body });
  const request = {
    itemId: "missing",
    connectionId: "ada-write",
    version: 0,
    requestedAt: new Date(NOW).toISOString(),
    decision: "approve",
  };
  expect((await decide(JSON.stringify(request)))!.status).toBe(404);
  expect((await decide(JSON.stringify({ ...request, decision: "maybe" })))!.status).toBe(400);
  expect((await decide(JSON.stringify({ itemId: "missing", decision: "approve" })))!.status).toBe(
    400,
  );
  expect((await decide("{}"))!.status).toBe(400);
  expect((await call("ada", { path: "/api/mcp-connections/start-requests/decide" }))!.status).toBe(
    405,
  );
});
