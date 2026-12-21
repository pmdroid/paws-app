import { z } from "zod";
import {
  auditWorkspaceAccessSteps,
  listMcpGrantsSteps,
  revokeMcpGrantSteps,
  type Db,
  type McpGrantRow,
} from "../db";
import { JsonBodyError, jsonResponse, readBoundedJson } from "../webhook-body";
import type { WorkspacePrincipal } from "../workspace";

export const MCP_CONNECTIONS_API_PATH = "/api/mcp-connections";
const REVOKE_PATH = "/api/mcp-connections/revoke";
const REVOKE_BODY_LIMIT = 4096;

const RevokeBody = z.object({ id: z.string().min(1).max(64) }).strict();

type McpConnectionState = "active" | "expired" | "revoked";

type McpConnectionView = {
  id: string;
  label: string;
  client: string | null;
  scopes: string[];
  repositories: string[] | null;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  state: McpConnectionState;
};

const iso = (ms: number) => new Date(ms).toISOString();

function connectionView(row: McpGrantRow, now: number): McpConnectionView {
  return {
    id: row.id,
    label: row.label,
    client: row.clientName,
    scopes: row.scopes,
    repositories: row.repositories,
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
export async function handleMcpConnectionsRequest(
  request: Request,
  options: { store: Db; principal: WorkspacePrincipal; now: () => number },
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname !== MCP_CONNECTIONS_API_PATH && !pathname.startsWith(`${MCP_CONNECTIONS_API_PATH}/`))
    return null;
  const { workspaceId, userId } = options.principal;
  if (pathname === MCP_CONNECTIONS_API_PATH) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const now = options.now();
    const rows = await options.store.run((q) => listMcpGrantsSteps(q, workspaceId, userId, now));
    return jsonResponse({ connections: rows.map((row) => connectionView(row, now)) });
  }
  if (pathname !== REVOKE_PATH) return error("Not found.", 404);
  if (request.method !== "POST") return methodNotAllowed("POST");
  let body: unknown;
  try {
    body = await readBoundedJson(request, REVOKE_BODY_LIMIT);
  } catch (caught) {
    if (caught instanceof JsonBodyError)
      return caught.reason === "size"
        ? error("Request body is too large.", 413)
        : caught.reason === "type"
          ? error("JSON is required.", 415)
          : error("Choose a connection to revoke.", 400);
    return error("Choose a connection to revoke.", 400);
  }
  const parsed = RevokeBody.safeParse(body);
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

function methodNotAllowed(allow: string): Response {
  return Response.json(
    { error: "Method not allowed." },
    { status: 405, headers: { allow, "cache-control": "no-store" } },
  );
}
