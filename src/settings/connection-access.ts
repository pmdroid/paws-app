import {
  connectionSwitches,
  experimentalSettings,
  readCustomMcpConnections,
  readSlackAgentGate,
} from "../config";
import { approvedOrigin, type ConnectionView, type Connections } from "../connections";
import { readSettingSteps, updateSettingSteps, type Db } from "../db";
import {
  mcpServerReference,
  mcpToolSource,
  readMcpServers,
  readScopedMcpServers,
  scopedMcpPlan,
} from "../mcp-servers";
import {
  ToolGrantError,
  openToolGrants,
  type ToolAllowance,
  type ToolContext,
  type ToolGrants,
} from "../tool-grants";
import {
  SURFACE_LIMITS,
  openToolRegistry,
  type SurfaceLimits,
  type ToolRegistry,
  type ToolSource,
} from "../tool-registry";
import { isWorkspaceAdmin } from "../workspace";
import { slackAgentRouteClosed } from "./experimental";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";

export const CONNECTION_ACCESS_PATH = "/api/settings/connections/access";
export const CONNECTION_LIMITS_PATH = "/api/settings/connections/access/limits";
const GRANT_ROUTE = /^\/api\/settings\/connections\/access\/([0-9A-Z]{26})$/;
const DESTINATIONS = ["slack_channel", "planning", "code"] as const;
const API_MODELS = ["anthropic", "openai", "openrouter"];
const ACTIVITY_LIMIT = 50;

type Destination = (typeof DESTINATIONS)[number];
type Limits = Partial<Record<Destination, Partial<Pick<SurfaceLimits, "calls" | "answerBytes">>>>;

const limitsKey = (workspaceId: string) => `connections.limits:${workspaceId}`;

export async function readConnectionLimits(db: Db, workspaceId: string): Promise<Limits> {
  const stored = await db.run((q) => readSettingSteps(q, limitsKey(workspaceId)));
  const parsed: unknown = stored === null ? {} : JSON.parse(stored);
  return isRecord(parsed) ? (parsed as Limits) : {};
}

function checkLimits(body: unknown): Limits | string {
  if (!isRecord(body)) return "Send the limits for each destination.";
  const limits: Limits = {};
  for (const [destination, value] of Object.entries(body)) {
    if (!DESTINATIONS.includes(destination as Destination) || !isRecord(value))
      return "Limits apply to the Slack channel, planning sessions or coding runs.";
    const defaults = SURFACE_LIMITS[destination as Destination];
    const entry: Partial<Pick<SurfaceLimits, "calls" | "answerBytes">> = {};
    for (const key of ["calls", "answerBytes"] as const) {
      const number = value[key];
      if (number === undefined) continue;
      if (!Number.isInteger(number) || (number as number) < 1 || (number as number) > defaults[key])
        return `${key === "calls" ? "Reads" : "Bytes per read"} must be between 1 and ${defaults[key]}.`;
      entry[key] = number as number;
    }
    limits[destination as Destination] = entry;
  }
  return limits;
}

export function homeConnectionTools(home: string, db: Db, connections: Connections) {
  const enabled = async () => (await readSlackAgentGate(home)).enabled;
  const grants = openToolGrants({ db, connections, enabled });
  const sources: ToolSource[] = [
    mcpToolSource({ store: db, connections, enabled: () => readCustomMcpConnections(home) }),
  ];
  const saved = (workspaceId: string) => readConnectionLimits(db, workspaceId);
  return {
    grants,
    sources,
    registry: openToolRegistry({ grants, connections, sources, enabled, saved }),
  };
}

export type ConnectionAccessOptions = {
  home: string;
  db: Db;
  connections: Connections;
  tools: { grants: ToolGrants; registry: ToolRegistry; sources: readonly ToolSource[] };
  workspaceId: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  userId?: string;
  audit?: (action: string, subject: string) => Promise<void> | void;
};

async function approvedChannel(db: Db, workspaceId: string) {
  const stored = await db.run((q) => readSettingSteps(q, `slack.channel:${workspaceId}`));
  const binding: unknown = stored === null ? null : JSON.parse(stored);
  if (!isRecord(binding) || typeof binding.teamId !== "string") return null;
  if (typeof binding.channelId !== "string") return null;
  return { teamId: binding.teamId, channelId: binding.channelId };
}

function originOf(view: ConnectionView | undefined): string | null {
  try {
    return view === undefined ? null : approvedOrigin(view.endpoint);
  } catch {
    return null;
  }
}

async function preview(options: ConnectionAccessOptions, views: ConnectionView[]) {
  const { tools, workspaceId, userId, db, connections } = options;
  const scoped = await readScopedMcpServers(db, workspaceId);
  const ready = await scopedMcpPlan({ store: db, connections }, workspaceId);
  const mcpOn = await readCustomMcpConnections(options.home);
  const reason = (entry: ToolAllowance, view: ConnectionView | undefined) => {
    const server = scoped.find((item) => item.serverId === view?.provider);
    if (server === undefined) return "Paws has no tool that reads this connection in runs yet.";
    if (!mcpOn) return "MCP connections are off.";
    if (server.connectionId !== entry.connectionId)
      return "The MCP server now uses another connection.";
    const blocked = ready.skipped.find((item) => item.server === server.serverId);
    return blocked?.reason ?? "The tool isn't in this server's tool list.";
  };
  const runs = async (destination: "planning" | "code") => {
    const context: ToolContext = {
      workspaceId,
      actor: { kind: "member", memberId: userId ?? "" },
      destination: { kind: destination },
      modelProvider: "runner",
      requestId: "connections-preview",
    };
    const allowed = await tools.grants.allowed(context);
    const bound = await tools.registry.bind(context);
    const names = new Set(bound.definitions.map((definition) => definition.name));
    const offered = (
      await Promise.all(
        tools.sources.map((source) => Promise.resolve(source.tools(context)).catch(() => [])),
      )
    ).flat();
    const available = [];
    const waiting = [];
    for (const entry of allowed) {
      const view = views.find((item) => item.id === entry.connectionId);
      const server = scoped.find((item) => item.serverId === view?.provider);
      const served =
        names.has(entry.operation.replace(".", "_")) &&
        offered.some(
          (tool) => tool.operation === entry.operation && tool.origin === originOf(view),
        ) &&
        (server === undefined || server.connectionId === entry.connectionId);
      if (served) available.push(entry);
      else waiting.push({ ...entry, reason: reason(entry, view) });
    }
    return { destination, available, waiting };
  };
  return [await runs("planning"), await runs("code")];
}

async function mcpExposure(options: ConnectionAccessOptions) {
  const { db, workspaceId } = options;
  const flags = connectionSwitches(experimentalSettings(options.home));
  const scoped = await readScopedMcpServers(db, workspaceId);
  const servers = (await readMcpServers(db)).map((server) => {
    const entry = scoped.find((item) => item.serverId === server.id);
    return {
      id: server.id,
      name: server.name,
      url: server.url,
      enabled: server.enabled,
      allowedTools: server.allowedTools,
      slackChannel: server.slackChannel,
      reference: mcpServerReference(server),
      scoped:
        entry === undefined
          ? null
          : {
              connectionId: entry.connectionId,
              tools: entry.tools,
              resourceArgument: entry.resourceArgument,
              catalog: entry.catalog === null ? null : entry.catalog.tools.map((tool) => tool.name),
              catalogError: entry.catalogError,
              readTest: entry.readTest,
            },
    };
  });
  return { legacyOn: flags.mcpTools, scopedOn: flags.customMcpConnections, servers };
}

async function listing(options: ConnectionAccessOptions) {
  const { connections, tools, workspaceId, db } = options;
  const owner = { workspaceId, memberId: null };
  const views = await connections.list(owner);
  return {
    connections: views,
    installations: await connections.installations(owner),
    channel: await approvedChannel(db, workspaceId),
    grants: await tools.grants.list(workspaceId),
    preview: await preview(options, views),
    limits: { defaults: SURFACE_LIMITS, saved: await readConnectionLimits(db, workspaceId) },
    mcp: await mcpExposure(options),
    activity: (await tools.grants.audit(workspaceId)).slice(0, ACTIVITY_LIMIT),
  };
}

async function addRule(options: ConnectionAccessOptions, fields: Record<string, unknown>) {
  const text = (name: string) => (typeof fields[name] === "string" ? (fields[name] as string) : "");
  const destination = text("destination");
  const base = {
    connectionId: text("connectionId"),
    operation: text("operation"),
    resource: text("resource"),
  };
  if (destination === "planning" || destination === "code")
    return options.tools.grants.grant(options.workspaceId, {
      ...base,
      destination,
      modelProvider: "runner",
    });
  if (destination !== "slack_channel")
    throw new ToolGrantError("Rules apply to the approved Slack channel, planning or coding runs.");
  const channel = await approvedChannel(options.db, options.workspaceId);
  if (channel === null) throw new ToolGrantError("Approve a Slack channel first.");
  const modelProvider = text("modelProvider");
  if (!API_MODELS.includes(modelProvider))
    throw new ToolGrantError("Choose the API model that may receive channel reads.");
  return options.tools.grants.grant(options.workspaceId, {
    ...base,
    destination,
    ...channel,
    modelProvider,
  });
}

export async function handleConnectionAccessRequest(
  request: Request,
  options: ConnectionAccessOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const id = GRANT_ROUTE.exec(path)?.[1];
  const limits = path === CONNECTION_LIMITS_PATH;
  if (path !== CONNECTION_ACCESS_PATH && id === undefined && !limits) return null;
  const closed = await slackAgentRouteClosed(options.home);
  if (closed !== null) return closed;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Connection access is only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can see or change connection access." }, 403);
  const allowed = limits ? ["PUT"] : id === undefined ? ["GET", "POST"] : ["DELETE"];
  if (!allowed.includes(request.method)) return json({ error: "Method not allowed" }, 405);
  if (request.method === "GET") return json(await listing(options));
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const { workspaceId } = options;
  try {
    if (limits) {
      const checked = checkLimits(await readJson(request).catch(() => null));
      if (typeof checked === "string") return json({ error: checked }, 400);
      await options.db.run((q) =>
        updateSettingSteps(q, limitsKey(workspaceId), () => JSON.stringify(checked)),
      );
      await options.audit?.(
        "settings.connections",
        `Saved disclosure limits ${JSON.stringify(checked)}`,
      );
      return json(await listing(options));
    }
    if (id !== undefined) {
      if (!(await options.tools.grants.revoke(workspaceId, id)))
        return json({ error: "No such access rule." }, 404);
      await options.audit?.("settings.connections", `Removed access rule ${id}`);
      return json(await listing(options));
    }
    const fields = Object(await readJson(request).catch(() => null)) as Record<string, unknown>;
    const row = await addRule(options, fields);
    const where = row.channelId
      ? `${row.destination} ${row.channelId} via ${row.modelProvider}`
      : row.destination;
    await options.audit?.(
      "settings.connections",
      `Allowed ${row.operation} on ${row.resource} for ${where}`,
    );
    return json(await listing(options));
  } catch (error) {
    if (error instanceof ToolGrantError) return json({ error: error.message }, 400);
    throw error;
  }
}
