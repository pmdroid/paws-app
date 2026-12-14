import { readCustomMcpConnections, readSlackAgentGate } from "../config";
import type { Connections } from "../connections";
import type { Db } from "../db";
import { mcpToolSource } from "../mcp-servers";
import {
  ToolGrantError,
  openToolGrants,
  type ToolAllowance,
  type ToolGrants,
} from "../tool-grants";
import { openToolRegistry, type ToolRegistry } from "../tool-registry";
import { isWorkspaceAdmin } from "../workspace";
import { slackAgentRouteClosed } from "./experimental";
import { json, localRequest, readJson, sameToken } from "./handler";

export const CONNECTION_ACCESS_PATH = "/api/settings/connections/access";
const GRANT_ROUTE = /^\/api\/settings\/connections\/access\/([0-9A-Z]+)$/;

export function homeConnectionTools(home: string, db: Db, connections: Connections) {
  const enabled = async () => (await readSlackAgentGate(home)).enabled;
  const grants = openToolGrants({ db, connections, enabled });
  const source = mcpToolSource({
    store: db,
    connections,
    enabled: () => readCustomMcpConnections(home),
  });
  return {
    grants,
    registry: openToolRegistry({ grants, connections, sources: [source], enabled }),
  };
}

export type ConnectionAccessOptions = {
  home: string;
  connections: Connections;
  tools: { grants: ToolGrants; registry: ToolRegistry };
  workspaceId: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  userId?: string;
  audit?: (action: string, subject: string) => Promise<void> | void;
};

async function preview({ tools, workspaceId, userId }: ConnectionAccessOptions) {
  const runs = async (destination: "planning" | "code") => {
    const context = {
      workspaceId,
      actor: { kind: "member" as const, memberId: userId ?? "" },
      destination: { kind: destination },
      modelProvider: "runner",
      requestId: "connections-preview",
    };
    const allowed = await tools.grants.allowed(context);
    const bound = await tools.registry.bind(context);
    const names = new Set(bound.definitions.map((definition) => definition.name));
    const offered = (entry: ToolAllowance) => names.has(entry.operation.replace(".", "_"));
    return {
      destination,
      available: allowed.filter(offered),
      waiting: allowed.filter((entry) => !offered(entry)),
    };
  };
  return [await runs("planning"), await runs("code")];
}

async function listing(options: ConnectionAccessOptions) {
  const { connections, tools, workspaceId } = options;
  return {
    connections: await connections.list({ workspaceId, memberId: null }),
    grants: await tools.grants.list(workspaceId),
    preview: await preview(options),
  };
}

export async function handleConnectionAccessRequest(
  request: Request,
  options: ConnectionAccessOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const id = GRANT_ROUTE.exec(path)?.[1];
  if (path !== CONNECTION_ACCESS_PATH && id === undefined) return null;
  const closed = await slackAgentRouteClosed(options.home);
  if (closed !== null) return closed;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Connection access is only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can see or change connection access." }, 403);
  const allowed = id === undefined ? ["GET", "POST"] : ["DELETE"];
  if (!allowed.includes(request.method)) return json({ error: "Method not allowed" }, 405);
  if (request.method === "GET") return json(await listing(options));
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const {
    tools: { grants },
    workspaceId,
  } = options;
  try {
    if (id !== undefined) {
      if (!(await grants.revoke(workspaceId, id)))
        return json({ error: "No such access rule." }, 404);
      await options.audit?.("settings.connections", `Removed access rule ${id}`);
      return json(await listing(options));
    }
    const fields = Object(await readJson(request).catch(() => null)) as Record<string, unknown>;
    const text = (name: string) =>
      typeof fields[name] === "string" ? (fields[name] as string) : "";
    const destination = text("destination");
    if (destination !== "planning" && destination !== "code")
      return json({ error: "Access rules apply to planning sessions or coding runs." }, 400);
    const row = await grants.grant(workspaceId, {
      connectionId: text("connectionId"),
      destination,
      operation: text("operation"),
      resource: text("resource"),
      modelProvider: "runner",
    });
    await options.audit?.(
      "settings.connections",
      `Allowed ${row.operation} on ${row.resource} for ${row.destination}`,
    );
    return json(await listing(options));
  } catch (error) {
    if (error instanceof ToolGrantError) return json({ error: error.message }, 400);
    throw error;
  }
}
