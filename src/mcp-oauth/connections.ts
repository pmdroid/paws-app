import type { z } from "zod";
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
} from "../outside-requests";
import type { WorkFileStorage } from "../work-files";
import { JsonBodyError, jsonResponse } from "../webhook-body";
import { readBody, send, type RouteContract } from "../http-contract";
import { connectionContracts as routes } from "./http-contracts";
import { waitNotice } from "../work-start";
import type { WorkspacePrincipal } from "../workspace";
import type { SignedInRequests } from "../extensions";
import { addressOf } from "./endpoint";
import { authorizeMcpGrant } from "./grant-check";

export const MCP_CONNECTIONS_API_PATH = routes.list.path;
const REVOKE_PATH = routes.revoke.path;
const START_REPOSITORIES_PATH = routes.repositories.path;
const START_REQUESTS_PATH = routes.starts.path;
const DECIDE_START_PATH = routes.decideStart.path;
const FILE_REQUESTS_PATH = routes.files.path;
const DECIDE_FILE_PATH = routes.decideFile.path;
const REVOKE_BODY_LIMIT = 4096;
const START_BODY_LIMIT = 64 * 1024;

type McpConnectionState = "active" | "expired" | "revoked";

export type McpConnectionView = {
  id: string;
  /* Invariant: The address of the plugin that this connection was made for. */
  address: string;
  label: string;
  client: string | null;
  scopes: string[];
  repositories: string[] | null;
  /* Invariant: Repositories where starts are approved in advance; empty without the write scope. */
  startRepositories: string[];
  startableRepositories: string[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  state: McpConnectionState;
};

const iso = (ms: number) => new Date(ms).toISOString();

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
    address: row.address,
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

const error = (contract: RouteContract, message: string, status: number) =>
  send(contract, status, { error: message });

export type McpConnectionsOptions = {
  store: Db;
  principal: WorkspacePrincipal;
  now: () => number;
  plugins?: SignedInRequests;
  /* Invariant: Reads live whether the GitHub App can still read a repository. Without one, starts fail closed. */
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
    if (request.method !== "GET") return methodNotAllowed(routes.list, "GET");
    const now = options.now();
    const { rows, repositories } = await options.store.run(function* (q) {
      const grants = yield* listMcpGrantsSteps(q, workspaceId, userId, now);
      const names = grants.some((row) => row.scopes.includes(WORK_WRITE_SCOPE))
        ? yield* memberRepositoriesSteps(q, workspaceId, userId)
        : [];
      return { rows: grants, repositories: names };
    });
    return send(routes.list, 200, {
      connections: rows.map((row) => connectionView(row, now, repositories)),
      plugins: ((await options.plugins?.states(workspaceId)) ?? []).map(
        ({ name, label, state }) => ({
          ...{ address: addressOf(name), label, state },
        }),
      ),
    });
  }
  if (pathname === START_REPOSITORIES_PATH) return updateStartRepositories(request, options);
  if (pathname === START_REQUESTS_PATH) {
    if (request.method !== "GET") return methodNotAllowed(routes.starts, "GET");
    const pending = await options.store.run((q) =>
      pendingMcpStartRequestsSteps(q, workspaceId, userId),
    );
    return send(routes.starts, 200, {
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
    if (request.method !== "GET") return methodNotAllowed(routes.files, "GET");
    const pending = await options.store.run((q) =>
      pendingMcpFileWritesSteps(q, workspaceId, userId),
    );
    return send(routes.files, 200, {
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
  if (pathname !== REVOKE_PATH) return jsonResponse({ error: "Not found." }, 404);
  if (request.method !== "POST") return methodNotAllowed(routes.revoke, "POST");
  const parsed = await body(
    routes.revoke,
    request,
    REVOKE_BODY_LIMIT,
    "Choose a connection to revoke.",
  );
  if (parsed instanceof Response) return parsed;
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
  return revoked
    ? send(routes.revoke, 200, { revoked: true })
    : error(routes.revoke, "Connection not found.", 404);
}

async function body<S extends z.ZodType>(
  contract: RouteContract & { request: S },
  request: Request,
  limit: number,
  invalid: string,
) {
  try {
    return { data: await readBody(contract, request, limit) };
  } catch (caught) {
    if (caught instanceof JsonBodyError && caught.reason === "size")
      return error(contract, "Request body is too large.", 413);
    if (caught instanceof JsonBodyError && caught.reason === "type")
      return error(contract, "JSON is required.", 415);
    return error(contract, invalid, 400);
  }
}

/* Invariant: Change where the member approves one write connection's starts in advance. Each repository must be one the member can see now and the connection can see. */
async function updateStartRepositories(
  request: Request,
  options: { store: Db; principal: WorkspacePrincipal; now: () => number },
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed(routes.repositories, "POST");
  const invalid = "Choose a connection and its repositories.";
  const parsed = await body(routes.repositories, request, START_BODY_LIMIT, invalid);
  if (parsed instanceof Response) return parsed;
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
  if (result === "missing") return error(routes.repositories, "Connection not found.", 404);
  if (result === "read_only")
    return error(routes.repositories, "This connection can't add or start work.", 409);
  if (result === "outside")
    return error(
      routes.repositories,
      "Approve starts in advance only in repositories this connection can see.",
      400,
    );
  return send(routes.repositories, 200, { startRepositories: names.sort() });
}

/* Invariant: Approve or refuse a start an MCP client asked for: the member who asked, or an admin. */
async function decideStart(request: Request, options: McpConnectionsOptions): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed(routes.decideStart, "POST");
  const invalid = "Choose a start request and approve or refuse it.";
  const parsed = await body(routes.decideStart, request, REVOKE_BODY_LIMIT, invalid);
  if (parsed instanceof Response) return parsed;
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
  if (!result.ok) return error(routes.decideStart, result.message, result.status);
  return send(routes.decideStart, 200, {
    id: result.item.key,
    state: result.item.state,
    resolution: result.request.resolution,
    ...(result.waits && { waits: waitNotice(result.waits).message }),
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
  if (request.method !== "POST") return methodNotAllowed(routes.decideFile, "POST");
  const invalid = "Choose a file request and approve or refuse it.";
  const parsed = await body(routes.decideFile, request, REVOKE_BODY_LIMIT, invalid);
  if (parsed instanceof Response) return parsed;
  if (options.workFiles === undefined)
    return error(routes.decideFile, "Paws has no place to keep files.", 503);
  const now = options.now();
  const result = await decideMcpFileWrite(options.store, options.workFiles, {
    workspaceId: options.principal.workspaceId,
    deciderId: options.principal.userId,
    requestId: parsed.data.id,
    decision: parsed.data.decision,
    authorize: (grantId) => authorizeMcpGrant(options.store, grantId, now),
    now,
  });
  if (!result.ok) return error(routes.decideFile, result.message, result.status);
  return send(routes.decideFile, 200, { id: result.request.id, status: result.request.status });
}

function methodNotAllowed(contract: RouteContract, allow: string): Response {
  const response = error(contract, "Method not allowed.", 405);
  response.headers.set("allow", allow);
  return response;
}
