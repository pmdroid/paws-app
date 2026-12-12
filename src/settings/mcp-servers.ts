import { journalCaught } from "../journal";
import type { Db } from "../db";
import {
  McpServerError,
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
  audit: (action: string, subject: string) => Promise<void>;
};

const SERVER_ROUTE = /^\/api\/settings\/mcp-servers\/([a-z]+)$/;
const REFRESH_ROUTE = /^\/api\/settings\/mcp-servers\/([a-z]+)\/refresh$/;

export async function handleMcpServersSettingsRequest(
  request: Request,
  options: McpServersSettingsOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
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
    const show = (server: McpServer) => {
      const headers = mcpServerHeaders.read(options.home, server.id);
      return {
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
