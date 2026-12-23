import { z } from "zod";
import {
  auditWorkspaceAccessSteps,
  listMcpGrantsSteps,
  pendingMcpFileWritesSteps,
  pendingMcpStartRequestsSteps,
  mcpGrantSteps,
  memberRepositoriesSteps,
  revokeMcpGrantSteps,
  setMcpGrantStartRepositoriesSteps,
  type Db,
  type McpGrantRow,
} from "../db";
import {
  decideMcpFileWrite,
  decideMcpStart,
  unconfirmedRepositoryAccess,
  WORK_WRITE_SCOPE,
  type ReadRepositoryAccess,
} from "../mcp";
import type { WorkFileStorage } from "../work-files";
import { JsonBodyError, jsonResponse, readBoundedJson } from "../webhook-body";
import type { WorkspacePrincipal } from "../workspace";
import { authorizeMcpGrant } from "./grant-check";

export const MCP_CONNECTIONS_API_PATH = "/api/mcp-connections";
const REVOKE_PATH = "/api/mcp-connections/revoke";
const START_REPOSITORIES_PATH = "/api/mcp-connections/start-repositories";
const START_REQUESTS_PATH = "/api/mcp-connections/start-requests";
const DECIDE_START_PATH = "/api/mcp-connections/start-requests/decide";
const FILE_REQUESTS_PATH = "/api/mcp-connections/file-requests";
const DECIDE_FILE_PATH = "/api/mcp-connections/file-requests/decide";
const REVOKE_BODY_LIMIT = 4096;
const START_BODY_LIMIT = 64 * 1024;

const RevokeBody = z.object({ id: z.string().min(1).max(64) }).strict();
const StartRepositoriesBody = z
  .object({
    id: z.string().min(1).max(64),
    startRepositories: z.array(z.string().min(1).max(200)).max(500),
  })
  .strict();
const DecideFileBody = z
  .object({ id: z.string().min(1).max(64), decision: z.enum(["approve", "refuse"]) })
  .strict();
const DecideStartBody = z
  .object({
    itemId: z.string().min(1).max(64),
    connectionId: z.string().min(1).max(64),
    version: z.number().int().nonnegative(),
    requestedAt: z.iso.datetime(),
    decision: z.enum(["approve", "refuse"]),
  })
  .strict();

type McpConnectionState = "active" | "expired" | "revoked";

type McpConnectionView = {
  id: string;
  label: string;
  client: string | null;
  scopes: string[];
  repositories: string[] | null;
  /** Repositories where starts are approved in advance; empty without the write scope. */
  startRepositories: string[];
  /** Repositories the member may approve starts in for an active write connection. */
  startableRepositories: string[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  state: McpConnectionState;
};

const iso = (ms: number) => new Date(ms).toISOString();

/** Repositories the member can see now that the grant also lets the client see, lower case. */
function startable(row: McpGrantRow, memberRepositories: readonly string[]): string[] {
  const current = new Set(memberRepositories.map((name) => name.toLowerCase()));
  const visible = row.repositories === null ? [...current] : row.repositories;
  return [
    ...new Set(visible.map((name) => name.toLowerCase()).filter((n) => current.has(n))),
  ].sort();
}

function connectionView(
  row: McpGrantRow,
  now: number,
  memberRepositories: readonly string[],
): McpConnectionView {
  const write = row.scopes.includes(WORK_WRITE_SCOPE);
  const active = row.revokedAt === null && row.expiresAt > now;
  return {
    id: row.id,
    label: row.label,
    client: row.clientName,
    scopes: row.scopes,
    repositories: row.repositories,
    startRepositories: write ? row.startRepositories : [],
    startableRepositories: write && active ? startable(row, memberRepositories) : [],
    createdAt: iso(row.createdAt),
    expiresAt: iso(row.expiresAt),
    lastUsedAt: row.lastUsedAt === null ? null : iso(row.lastUsedAt),
    revokedAt: row.revokedAt === null ? null : iso(row.revokedAt),
    state: row.revokedAt !== null ? "revoked" : row.expiresAt <= now ? "expired" : "active",
  };
}

const error = (message: string, status: number) => jsonResponse({ error: message }, status);

/**
 * The signed-in member's own MCP connections. The caller has already checked the
 * cookie session, and Origin and CSRF for unsafe methods. Admins see only their own.
 */
export type McpConnectionsOptions = {
  store: Db;
  principal: WorkspacePrincipal;
  now: () => number;
  /** Reads live whether the GitHub App can still read a repository. Without one, starts fail closed. */
  readRepository?: ReadRepositoryAccess;
  workFiles?: WorkFileStorage;
};

export async function handleMcpConnectionsRequest(
  request: Request,
  options: McpConnectionsOptions,
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname !== MCP_CONNECTIONS_API_PATH && !pathname.startsWith(`${MCP_CONNECTIONS_API_PATH}/`))
    return null;
  const { workspaceId, userId } = options.principal;
  if (pathname === MCP_CONNECTIONS_API_PATH) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const now = options.now();
    const { rows, repositories } = await options.store.run(function* (q) {
      const grants = yield* listMcpGrantsSteps(q, workspaceId, userId, now);
      const names = grants.some((row) => row.scopes.includes(WORK_WRITE_SCOPE))
        ? yield* memberRepositoriesSteps(q, workspaceId, userId)
        : [];
      return { rows: grants, repositories: names };
    });
    return jsonResponse({
      connections: rows.map((row) => connectionView(row, now, repositories)),
    });
  }
  if (pathname === START_REPOSITORIES_PATH) return updateStartRepositories(request, options);
  if (pathname === START_REQUESTS_PATH) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const pending = await options.store.run((q) =>
      pendingMcpStartRequestsSteps(q, workspaceId, userId),
    );
    return jsonResponse({
      startRequests: pending.map((row) => ({
        itemId: row.itemId,
        connectionId: row.grantId,
        version: row.version,
        requestedAt: iso(row.requestedAt),
      })),
    });
  }
  if (pathname === DECIDE_START_PATH) return decideStart(request, options);
  if (pathname === FILE_REQUESTS_PATH) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const pending = await options.store.run((q) =>
      pendingMcpFileWritesSteps(q, workspaceId, userId),
    );
    return jsonResponse({
      fileRequests: pending.map((row) => ({
        id: row.id,
        itemId: row.itemId,
        connectionId: row.grantId,
        action: row.action,
        fileId: row.fileId,
        untrustedName: row.filename,
        mediaType: row.mediaType,
        sizeBytes: row.sizeBytes,
        requestedAt: iso(row.createdAt),
      })),
    });
  }
  if (pathname === DECIDE_FILE_PATH) return decideFile(request, options);
  if (pathname !== REVOKE_PATH) return error("Not found.", 404);
  if (request.method !== "POST") return methodNotAllowed("POST");
  const body = await readBody(request, REVOKE_BODY_LIMIT, "Choose a connection to revoke.");
  if (body instanceof Response) return body;
  const parsed = RevokeBody.safeParse(body.value);
  if (!parsed.success) return error("Choose a connection to revoke.", 400);
  const now = options.now();
  const revoked = await options.store.transaction(function* (q) {
    const done = yield* revokeMcpGrantSteps(q, {
      workspaceId,
      userId,
      grantId: parsed.data.id,
      now,
      reason: "member",
    });
    if (done)
      yield* auditWorkspaceAccessSteps(q, {
        workspaceId,
        userId,
        action: "mcp.connection.revoked",
        subject: parsed.data.id,
        now,
      });
    return done;
  });
  return revoked ? jsonResponse({ revoked: true }) : error("Connection not found.", 404);
}

async function readBody(
  request: Request,
  limit: number,
  invalid: string,
): Promise<{ value: unknown } | Response> {
  try {
    return { value: await readBoundedJson(request, limit) };
  } catch (caught) {
    if (caught instanceof JsonBodyError)
      return caught.reason === "size"
        ? error("Request body is too large.", 413)
        : caught.reason === "type"
          ? error("JSON is required.", 415)
          : error(invalid, 400);
    return error(invalid, 400);
  }
}

/**
 * Change where the member approves one write connection's starts in advance. Each repository
 * must be one the member can see now and the connection can see.
 */
async function updateStartRepositories(
  request: Request,
  options: { store: Db; principal: WorkspacePrincipal; now: () => number },
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const invalid = "Choose a connection and its repositories.";
  const body = await readBody(request, START_BODY_LIMIT, invalid);
  if (body instanceof Response) return body;
  const parsed = StartRepositoriesBody.safeParse(body.value);
  if (!parsed.success) return error(invalid, 400);
  const { workspaceId, userId } = options.principal;
  const { id } = parsed.data;
  const names = [...new Set(parsed.data.startRepositories.map((name) => name.toLowerCase()))];
  const now = options.now();
  const result = await options.store.transaction(function* (q) {
    const grant = yield* mcpGrantSteps(q, id);
    if (
      grant === null ||
      grant.workspaceId !== workspaceId ||
      grant.userId !== userId ||
      grant.revokedAt !== null ||
      grant.expiresAt <= now
    )
      return "missing" as const;
    if (!grant.scopes.includes(WORK_WRITE_SCOPE)) return "read_only" as const;
    const allowed = startable(grant, yield* memberRepositoriesSteps(q, workspaceId, userId));
    if (names.some((name) => !allowed.includes(name))) return "outside" as const;
    const done = yield* setMcpGrantStartRepositoriesSteps(q, {
      workspaceId,
      userId,
      grantId: id,
      repositories: names,
    });
    if (!done) return "missing" as const;
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId,
      userId,
      action: "mcp.connection.start_repositories",
      subject: id,
      now,
    });
    return "updated" as const;
  });
  if (result === "missing") return error("Connection not found.", 404);
  if (result === "read_only") return error("This connection can't add or start work.", 409);
  if (result === "outside")
    return error("Approve starts in advance only in repositories this connection can see.", 400);
  return jsonResponse({ startRepositories: names.sort() });
}

/** Approve or refuse a start an MCP client asked for: the member who asked, or an admin. */
async function decideStart(request: Request, options: McpConnectionsOptions): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const invalid = "Choose a start request and approve or refuse it.";
  const body = await readBody(request, REVOKE_BODY_LIMIT, invalid);
  if (body instanceof Response) return body;
  const parsed = DecideStartBody.safeParse(body.value);
  if (!parsed.success) return error(invalid, 400);
  const { workspaceId, userId } = options.principal;
  const now = options.now();
  const result = await decideMcpStart(options.store, {
    workspaceId,
    deciderId: userId,
    itemId: parsed.data.itemId,
    decision: parsed.data.decision,
    expected: {
      connectionId: parsed.data.connectionId,
      version: parsed.data.version,
      requestedAt: parsed.data.requestedAt,
    },
    readRepository: options.readRepository ?? unconfirmedRepositoryAccess,
    now,
  });
  if (!result.ok) return error(result.message, result.status);
  return jsonResponse({
    id: result.item.key,
    state: result.item.state,
    resolution: result.request.resolution,
  });
}

async function decideFile(
  request: Request,
  options: {
    store: Db;
    principal: WorkspacePrincipal;
    now: () => number;
    workFiles?: WorkFileStorage;
  },
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const invalid = "Choose a file request and approve or refuse it.";
  const body = await readBody(request, REVOKE_BODY_LIMIT, invalid);
  if (body instanceof Response) return body;
  const parsed = DecideFileBody.safeParse(body.value);
  if (!parsed.success) return error(invalid, 400);
  if (options.workFiles === undefined) return error("Paws has no place to keep files.", 503);
  const now = options.now();
  const result = await decideMcpFileWrite(options.store, options.workFiles, {
    workspaceId: options.principal.workspaceId,
    deciderId: options.principal.userId,
    requestId: parsed.data.id,
    decision: parsed.data.decision,
    authorize: (grantId) => authorizeMcpGrant(options.store, grantId, now),
    now,
  });
  if (!result.ok) return error(result.message, result.status);
  return jsonResponse({ id: result.request.id, status: result.request.status });
}

function methodNotAllowed(allow: string): Response {
  return Response.json(
    { error: "Method not allowed." },
    { status: 405, headers: { allow, "cache-control": "no-store" } },
  );
}
