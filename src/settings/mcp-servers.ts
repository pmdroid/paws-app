import { readCustomMcpConnections } from "../config";
import { ConnectionError, type Connections, type ConnectionView } from "../connections";
import { journalCaught } from "../journal";
import type { Db } from "../db";
import {
  McpServerError,
  mcpServerReference,
  parseScopedMcpConfirmation,
  readScopedMcpServers,
  refreshScopedCatalog,
  scopedConnectionProblem,
  scopedMcpPlan,
  testScopedRead,
  writeScopedMcpServers,
  type ScopedMcpServer,
  checkAllowlist,
  checkMcpServerId,
  fetchMcpCatalog,
  mcpFailure,
  mcpServerHeaders,
  mergeHeaders,
  parseMcpServer,
  planMcpTools,
  readMcpServers,
  writeMcpServers,
  type McpConnection,
  type McpServer,
} from "../mcp-servers";
import { isWorkspaceAdmin } from "../workspace";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";

export const MCP_SERVERS_SETTINGS_PATH = "/api/settings/mcp-servers";

export type McpServersSettingsOptions = {
  home: string;
  store: Db;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  connection?: McpConnection;
  workspaceId?: string;
  userId?: string;
  connections?: Connections;
  customMcpConnections?: () => Promise<boolean>;
  audit: (action: string, subject: string) => Promise<void>;
};

const SERVER_ROUTE = /^\/api\/settings\/mcp-servers\/([a-z]+)$/;
const REFRESH_ROUTE = /^\/api\/settings\/mcp-servers\/([a-z]+)\/refresh$/;
const CONNECTION_ROUTE = /^\/api\/settings\/mcp-servers\/([a-z]+)\/connection$/;
const CONNECTION_REFRESH_ROUTE = /^\/api\/settings\/mcp-servers\/([a-z]+)\/connection\/refresh$/;
const CONNECTION_TEST_ROUTE = /^\/api\/settings\/mcp-servers\/([a-z]+)\/connection\/test$/;

function scopedRoute(path: string): { id: string; action?: "refresh" | "test" } | null {
  const plain = CONNECTION_ROUTE.exec(path)?.[1];
  if (plain !== undefined) return { id: plain };
  const refresh = CONNECTION_REFRESH_ROUTE.exec(path)?.[1];
  if (refresh !== undefined) return { id: refresh, action: "refresh" };
  const test = CONNECTION_TEST_ROUTE.exec(path)?.[1];
  return test === undefined ? null : { id: test, action: "test" };
}

type Scoped = { workspaceId: string; connections: Connections; on: () => Promise<boolean> };

async function scopedAccess(options: McpServersSettingsOptions): Promise<Scoped | null> {
  const on = options.customMcpConnections ?? (() => readCustomMcpConnections(options.home));
  if (options.workspaceId === undefined || options.connections === undefined) return null;
  if (!(await on().catch(() => false))) return null;
  return {
    workspaceId: options.workspaceId,
    connections: options.connections,
    on: () => on().catch(() => false),
  };
}

export async function handleMcpServersSettingsRequest(
  request: Request,
  options: McpServersSettingsOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const connectionRoute = scopedRoute(path);
  if (connectionRoute !== null) return handleScopedRequest(request, options, connectionRoute);
  const refresh = REFRESH_ROUTE.exec(path)?.[1];
  const id = refresh ?? SERVER_ROUTE.exec(path)?.[1];
  if (path !== MCP_SERVERS_SETTINGS_PATH && id === undefined) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "MCP server settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can manage MCP servers." }, 403);
  const allowed =
    id === undefined ? ["GET"] : refresh !== undefined ? ["POST"] : ["GET", "PUT", "DELETE"];
  if (!allowed.includes(request.method)) return json({ error: "Method not allowed" }, 405);
  const missing = () => json({ error: "No such MCP server" }, 404);
  const current = (await readMcpServers(options.store)).find((server) => server.id === id);
  const view = async (error?: string) => {
    const stored = await readMcpServers(options.store);
    const plan = planMcpTools(stored.filter((server) => server.enabled));
    const scoped = await scopedAccess(options);
    const confirmed =
      scoped === null ? [] : await readScopedMcpServers(options.store, scoped.workspaceId);
    const show = (server: McpServer) => {
      const headers = mcpServerHeaders.read(options.home, server.id);
      return {
        ...(scoped === null
          ? {}
          : {
              reference: {
                ...mcpServerReference(server),
                confirmed: confirmed.some((entry) => entry.serverId === server.id),
              },
            }),
        ...server,
        headers: Object.fromEntries(
          server.headerNames.map((name) => [name, headers[name] === undefined ? "notSet" : "set"]),
        ),
        offered: plan.tools
          .filter((entry) => entry.server.id === server.id)
          .map((entry) => ({ tool: entry.tool.name, name: entry.definition.name })),
        skipped: plan.skipped.filter((entry) => entry.server === server.id),
      };
    };
    if (id === undefined) return json({ servers: stored.map(show) });
    const found = stored.find((server) => server.id === id);
    return found === undefined ? missing() : json({ ...show(found), error });
  };
  if (request.method === "GET") return view();
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  if (request.method === "DELETE") {
    if (current === undefined) return missing();
    await writeMcpServers(options.store, (stored) => stored.filter((server) => server.id !== id));
    await mcpServerHeaders.write(options.home, id!, {});
    if (options.workspaceId !== undefined)
      await writeScopedMcpServers(options.store, options.workspaceId, (all) =>
        all.filter((entry) => entry.serverId !== id),
      );
    await options.audit("settings.mcp-servers", `Removed MCP server ${current.name} (${id})`);
    return json({ ok: true });
  }
  let next: McpServer;
  let headers: Record<string, string>;
  let failure: string | undefined;
  try {
    if (refresh !== undefined) {
      if (current === undefined) return missing();
      next = current;
      headers = mcpServerHeaders.read(options.home, current.id);
    } else {
      const body = await readJson(request).catch((error: unknown) => {
        journalCaught(error, "mcp-servers.settings.body", null);
        return null;
      });
      if (!isRecord(body)) return json({ error: "Expected a JSON object of at most 128 KiB" }, 400);
      const parsed = parseMcpServer(body);
      const catalog = (current?.url === parsed.url && current?.catalog) || null;
      next = { ...parsed, id: checkMcpServerId(id!), catalog };
      const sameOrigin =
        current !== undefined && new URL(current.url).origin === new URL(next.url).origin;
      headers = mergeHeaders(
        sameOrigin ? mcpServerHeaders.read(options.home, current.id) : {},
        next.headerNames,
        body.headers,
      );
    }
    try {
      next = { ...next, catalog: await fetchMcpCatalog(next, headers, options.connection) };
    } catch (error) {
      failure = mcpFailure(next, error, options.connection?.timeoutMs);
    }
    if (refresh === undefined) checkAllowlist(next);
  } catch (error) {
    if (error instanceof McpServerError) return json({ error: error.message }, 400);
    throw error;
  }
  await writeMcpServers(options.store, (all) => {
    const stored = all.find((server) => server.id === id);
    if (refresh === undefined)
      return stored ? all.map((s) => (s === stored ? next : s)) : [...all, next];
    const same = stored?.url === next.url;
    return all.map((s) => (s === stored && same ? { ...s, catalog: next.catalog } : s));
  });
  if (refresh === undefined) await mcpServerHeaders.write(options.home, next.id, headers);
  const action = refresh !== undefined ? "Refreshed" : current === undefined ? "Added" : "Updated";
  await options.audit(
    "settings.mcp-servers",
    `${action} MCP server ${next.name} (${next.id}) at ${next.url}, ${next.allowedTools.length} allowed tools`,
  );
  return view(failure);
}

async function handleScopedRequest(
  request: Request,
  options: McpServersSettingsOptions,
  { id, action }: { id: string; action?: "refresh" | "test" },
): Promise<Response> {
  const scoped = await scopedAccess(options);
  if (scoped === null) return json({ error: "Not found" }, 404);
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "MCP server settings are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can manage MCP servers." }, 403);
  const allowed = action === undefined ? ["GET", "PUT", "DELETE"] : ["POST"];
  if (!allowed.includes(request.method)) return json({ error: "Method not allowed" }, 405);
  const server = (await readMcpServers(options.store)).find((entry) => entry.id === id);
  if (server === undefined) return json({ error: "No such MCP server" }, 404);
  const { workspaceId, connections } = scoped;
  const owner = { workspaceId, memberId: null };
  const input = {
    store: options.store,
    connections,
    enabled: scoped.on,
    workspaceId,
    serverId: id,
    ...(options.connection === undefined ? {} : { connection: options.connection }),
  };
  const confirmed = async () =>
    (await readScopedMcpServers(options.store, workspaceId)).find((entry) => entry.serverId === id);

  const view = async (extra: Record<string, unknown> = {}) => {
    const entry = await confirmed();
    const plan = await scopedMcpPlan(input, workspaceId, false);
    const ready = await scopedMcpPlan(input, workspaceId);
    const connection =
      entry === undefined
        ? null
        : await connections.get(owner, entry.connectionId).catch(() => null);
    return json({
      reference: mcpServerReference(server),
      machineReference: mcpServerReference(server, true),
      confirmed: entry === undefined ? null : summary(entry, connection),
      offered: plan.tools
        .filter((tool) => tool.entry.server.id === id)
        .map((tool) => ({ tool: tool.tool.name, name: tool.name, operation: tool.operation })),
      skipped: plan.skipped.filter((tool) => tool.server === id),
      blocked:
        ready.skipped.find((tool) => tool.server === id && tool.tool === "*")?.reason ?? null,
      ...extra,
    });
  };

  if (request.method === "GET") return view();
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const current = await confirmed();
  try {
    if (request.method === "DELETE") {
      if (current === undefined) return json({ error: "Not confirmed" }, 404);
      await writeScopedMcpServers(options.store, workspaceId, (all) =>
        all.filter((entry) => entry.serverId !== id),
      );
      await options.audit("settings.mcp-servers", `Removed scoped connection for MCP server ${id}`);
      return json({ ok: true });
    }
    const body = await readJson(request).catch(() => null);
    if (!isRecord(body)) return json({ error: "Expected a JSON object of at most 128 KiB" }, 400);
    if (action === "refresh") {
      if (current === undefined) return json({ error: "Not confirmed" }, 404);
      await refreshScopedCatalog(input);
      await options.audit(
        "settings.mcp-servers",
        `Refreshed scoped tool list for MCP server ${id}`,
      );
      return view();
    }
    if (action === "test") {
      if (current === undefined) return json({ error: "Not confirmed" }, 404);
      const tool = typeof body.tool === "string" ? body.tool : "";
      const args = isRecord(body.arguments) ? body.arguments : {};
      const readTest = await testScopedRead({ ...input, tool, args });
      await options.audit(
        "settings.mcp-servers",
        `Read test of ${tool} on MCP server ${id}: ${readTest.ok ? "passed" : "failed"}`,
      );
      return view({ readTest });
    }
    const confirmation = parseScopedMcpConfirmation(server, body);
    const connectionId = await scopedConnection(
      server.id,
      server.url,
      body,
      current,
      scoped,
      options,
    );
    const found = await connections.get(owner, connectionId);
    const problem = scopedConnectionProblem(server, found);
    if (problem !== null) return json({ error: problem }, 400);
    const next: ScopedMcpServer = {
      ...confirmation,
      serverId: id,
      connectionId,
      revision: (current?.revision ?? 0) + 1,
      confirmedBy: options.userId ?? null,
      confirmedAt: Date.now(),
      catalog: null,
      catalogError: null,
      readTest: null,
    };
    await writeScopedMcpServers(options.store, workspaceId, (all) => [
      ...all.filter((entry) => entry.serverId !== id),
      next,
    ]);
    await refreshScopedCatalog(input);
    await options.audit(
      "settings.mcp-servers",
      `Confirmed MCP server ${id} for scoped connections with connection ${connectionId}, resource argument ${next.resourceArgument}, ${next.tools.length} tools`,
    );
    return view();
  } catch (error) {
    if (error instanceof McpServerError) return json({ error: error.message }, 400);
    if (error instanceof ConnectionError) return json({ error: error.message }, error.status);
    throw error;
  }
}

async function scopedConnection(
  serverId: string,
  url: string,
  body: Record<string, unknown>,
  current: ScopedMcpServer | undefined,
  scoped: Scoped,
  options: McpServersSettingsOptions,
): Promise<string> {
  const owner = { workspaceId: scoped.workspaceId, memberId: null };
  const field = body.scheme === "client_credentials" ? "clientSecret" : "accessToken";
  const accessToken = body[field];
  const { connectionId } = body;
  if ((accessToken === undefined) === (connectionId === undefined))
    throw new McpServerError(`Send either connectionId or a new ${field}.`);
  if (typeof connectionId === "string") return connectionId;
  if (typeof accessToken !== "string" || accessToken.trim() === "" || /[\r\n\0]/.test(accessToken))
    throw new McpServerError(`${field} must be one line of text.`);
  const secret = { accessToken: accessToken.trim(), refreshToken: null, expiresAt: null };
  const actorId = options.userId ?? null;
  const held =
    current === undefined
      ? null
      : await scoped.connections.get(owner, current.connectionId).catch(() => null);
  if (held !== null && held.identityKind === "provider_key" && held.provider === serverId) {
    const rotated = await scoped.connections.rotate(owner, held.id, held.revision, secret, actorId);
    return rotated.id;
  }
  const created = await scoped.connections.connect(owner, {
    provider: serverId,
    identityKind: "provider_key",
    endpoint: new URL(url).origin,
    secret,
    actorId,
  });
  return created.id;
}

function summary(entry: ScopedMcpServer, connection: ConnectionView | null) {
  const revision = connection?.revision ?? -1;
  return {
    connectionId: entry.connectionId,
    connectionState: connection?.state ?? "missing",
    url: entry.url,
    headerName: entry.headerName,
    scheme: entry.scheme,
    machine: entry.machine ?? null,
    resourceArgument: entry.resourceArgument,
    tools: entry.tools,
    revision: entry.revision,
    confirmedAt: entry.confirmedAt,
    catalog: {
      ok: entry.catalog !== null,
      fetchedAt: entry.catalog?.fetchedAt ?? null,
      tools: entry.catalog?.tools.map((tool) => tool.name) ?? [],
      current: entry.catalog?.connectionRevision === revision,
      error: entry.catalogError,
    },
    readTest:
      entry.readTest === null
        ? null
        : {
            ...entry.readTest,
            current:
              entry.readTest.revision === entry.revision &&
              entry.readTest.connectionRevision === revision,
          },
  };
}
