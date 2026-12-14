import { readCustomMcpConnections, readSlackAgentGate } from "../config";
import type { Connections } from "../connections";
import {
  listWorkspaceMembersSteps,
  readSetting,
  updateSetting,
  type Db,
  type Q,
  type ToolGrantRow,
} from "../db";
import {
  datadogToolSource,
  mcpHostTools,
  mcpToolName,
  mcpToolSource,
  readMcpServers,
} from "../mcp-servers";
import {
  ToolGrantError,
  openToolGrants,
  type ToolAllowance,
  type ToolContext,
  type GrantDestination,
  type ToolDestination,
  type ToolGrantInput,
  type ToolGrants,
} from "../tool-grants";
import {
  SURFACE_LIMITS,
  openToolRegistry,
  type BoundTools,
  type SavedLimits,
  type ToolRegistry,
} from "../tool-registry";
import { isWorkspaceAdmin } from "../workspace";
import { liveSlackChannelSteps } from "../slack";
import { datadogFederatedSearch } from "./datadog-federation";
import { slackAgentRouteClosed } from "./experimental";
import { isRecord, json, localRequest, readJson, sameToken } from "./handler";

export const CONNECTION_ACCESS_PATH = "/api/settings/connections/access";
const LIMITS_PATH = "/api/settings/connections/access/limits";
const RULE_ROUTE = /^\/api\/settings\/connections\/access\/([0-9A-Z]{26})$/;
const DESTINATIONS = ["slack_channel", "planning", "code"] as const;
const API_MODELS: readonly string[] = ["anthropic", "openai", "openrouter"];

type Destination = (typeof DESTINATIONS)[number];
type Channel = Extract<ToolDestination, { kind: "slack_channel" }>;

const limitsKey = (workspaceId: string) => `connections.limits:${workspaceId}`;

async function readConnectionLimits(db: Db, workspaceId: string): Promise<SavedLimits> {
  const stored = await readSetting(db, limitsKey(workspaceId));
  const parsed: unknown = stored === null ? {} : JSON.parse(stored);
  if (!isRecord(parsed)) throw new Error("The saved disclosure limits are malformed.");
  return parsed as SavedLimits;
}

function checkLimits(body: unknown): SavedLimits | string {
  if (!isRecord(body)) return "Send the limits for each destination.";
  const limits: SavedLimits = {};
  for (const [destination, value] of Object.entries(body)) {
    if (!DESTINATIONS.includes(destination as Destination) || !isRecord(value))
      return "Limits apply to the Slack channel, planning sessions or coding runs.";
    const defaults = SURFACE_LIMITS[destination as Destination];
    const entry: SavedLimits[Destination] = (limits[destination as Destination] = {});
    for (const [key, number] of Object.entries(value)) {
      if (key !== "calls" && key !== "answerBytes")
        return "Limits name only calls and answerBytes.";
      if (!Number.isInteger(number) || (number as number) < 1 || (number as number) > defaults[key])
        return `${key === "calls" ? "Reads" : "Bytes per read"} must be between 1 and ${defaults[key]}.`;
      entry[key] = number as number;
    }
  }
  return limits;
}

export function homeConnectionTools(home: string, db: Db, connections: Connections) {
  const enabled = async () => (await readSlackAgentGate(home)).enabled;
  const grants = openToolGrants({ db, connections, enabled });
  const mcpEnabled = () => readCustomMcpConnections(home);
  const sources = [
    mcpToolSource({ store: db, connections, enabled: mcpEnabled }),
    datadogToolSource({
      store: db,
      connections,
      enabled: mcpEnabled,
      federated: datadogFederatedSearch({ db, connections }),
    }),
  ];
  const saved = (workspaceId: string) => readConnectionLimits(db, workspaceId);
  return {
    grants,
    enabled,
    registry: openToolRegistry({ grants, connections, sources, enabled, saved }),
  };
}

export type ConnectionAccessOptions = {
  home: string;
  db: Db;
  connections: Connections;
  tools: { grants: ToolGrants; registry: ToolRegistry };
  workspaceId: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  userId?: string;
  audit?: (action: string, subject: string) => Promise<void> | void;
};

function* approvedChannelSteps(q: Q, options: ConnectionAccessOptions, lock = false) {
  const live = yield* liveSlackChannelSteps(q, options.home, options.workspaceId, lock);
  return live && ({ kind: "slack_channel", external: false, ...live } as Channel);
}

const approvedChannel = (options: ConnectionAccessOptions) =>
  options.db.run((q) => approvedChannelSteps(q, options));

type Read = { grantId: string; connectionId: string; operation: string; resource: string };
/** Binding state only. `bound` never predicts a call: call() checks every one against the tool's
 * input schema and HostToolArgumentsSchema at runtime. */
type PreviewEntry = {
  destination: Destination;
  modelProvider: string;
  bound: Read[];
  waiting: (Read & { reason: string })[];
};

async function reasonFor(
  rule: ToolGrantRow,
  allowed: readonly ToolAllowance[],
  bound: BoundTools,
  limitsReadable: boolean,
): Promise<string | null> {
  const allowance = allowed.find((item) => item.grantId === rule.id);
  if (allowance === undefined)
    return "The rule isn't active: its connection or approved Slack channel is no longer live.";
  const { operation, resource } = rule;
  const first = allowed.find((item) => item.operation === operation && item.resource === resource);
  if (first !== undefined && first.grantId !== rule.id)
    return `An earlier rule for this read, on connection ${first.connectionId}, is used first.`;
  if (!limitsReadable) return "Paws can't read the disclosure limits, so it offers no tools.";
  return bound.unbound(allowance);
}

const CHANNEL_WAITS = "Slack channel chat doesn't offer connection tools yet.";

async function runOwner(options: ConnectionAccessOptions): Promise<string> {
  if (options.userId !== undefined) return options.userId;
  const members = await options.db.run((q) => listWorkspaceMembersSteps(q, options.workspaceId));
  return members.find((member) => member.active && member.revokedAt === null)?.id ?? "";
}

/** Binds like connectionToolsFor() in src/loop: the run owner, the surface, legacy MCP names taken. */
async function preview(
  options: ConnectionAccessOptions,
  rules: readonly ToolGrantRow[],
  limitsReadable: boolean,
) {
  const { workspaceId, tools } = options;
  const member = { kind: "member", memberId: await runOwner(options) } as const;
  const places = (["planning", "code"] as const).map((d): [Destination, string] => [d, "runner"]);
  for (const rule of rules)
    if (rule.destination === "slack_channel" && !places.some(([, m]) => m === rule.modelProvider))
      places.push(["slack_channel", rule.modelProvider]);
  const entries: PreviewEntry[] = [];
  for (const [destination, modelProvider] of places) {
    const entry: PreviewEntry = { destination, modelProvider, bound: [], waiting: [] };
    const mine = rules.filter((rule) => rule.destination === destination);
    const reads = mine.filter((rule) => rule.modelProvider === modelProvider);
    let check = async (_rule: ToolGrantRow): Promise<string | null> => CHANNEL_WAITS;
    if (destination !== "slack_channel") {
      const context: ToolContext = {
        ...{ workspaceId, modelProvider, requestId: "connections-preview", actor: member },
        destination: { kind: destination },
      };
      const mcp = { workspaceId, home: options.home, store: options.db, surface: destination };
      const taken = (await mcpHostTools(mcp)).definitions.map((tool) => tool.name);
      const allowed = await tools.grants.allowed(context);
      const bound = await tools.registry.bind(context, { taken });
      check = (rule) => reasonFor(rule, allowed, bound, limitsReadable);
    }
    for (const rule of reads) {
      const { id: grantId, connectionId, operation, resource } = rule;
      const read = { grantId, connectionId, operation, resource };
      const reason = await check(rule);
      if (reason === null) entry.bound.push(read);
      else entry.waiting.push({ ...read, reason });
    }
    entries.push(entry);
  }
  return entries;
}

async function mcpExposure(options: ConnectionAccessOptions) {
  const input = { workspaceId: options.workspaceId, home: options.home, store: options.db };
  const surfaces = await Promise.all([
    mcpHostTools({ ...input, surface: "code" }),
    mcpHostTools({ ...input, surface: "slack", slackDirect: true }),
    mcpHostTools({ ...input, surface: "slack" }),
  ]);
  const unclaimed = surfaces.map((tools) => new Set(tools.definitions.map((tool) => tool.name)));
  return (await readMcpServers(options.db)).map((server) => {
    const [runs, dms, channel] = unclaimed.map((names) =>
      server.allowedTools.filter((tool) => names.delete(mcpToolName(server.id, tool))),
    );
    return { id: server.id, name: server.name, enabled: server.enabled, runs, dms, channel };
  });
}

async function listing(options: ConnectionAccessOptions) {
  const { connections, tools, workspaceId, db } = options;
  const owner = { workspaceId, memberId: null };
  const channel = await approvedChannel(options);
  const rules = await tools.grants.list(workspaceId);
  const saved = await readConnectionLimits(db, workspaceId).catch(() => null);
  return {
    connections: await connections.list(owner),
    installations: await connections.installations(owner),
    channel,
    grants: rules,
    preview: await preview(options, rules, saved !== null),
    limits: { defaults: SURFACE_LIMITS, saved },
    mcp: await mcpExposure(options),
    activity: (await tools.grants.audit(workspaceId)).slice(0, 50),
  };
}

class StaleChannel extends Error {}
const STALE = "The approved Slack channel changed. Reload Connections and try again.";

async function addRule(options: ConnectionAccessOptions, fields: Record<string, unknown>) {
  const text = (name: string) => (typeof fields[name] === "string" ? (fields[name] as string) : "");
  const input: ToolGrantInput = {
    connectionId: text("connectionId"),
    destination: text("destination") as GrantDestination,
    operation: text("operation"),
    resource: text("resource"),
    modelProvider: "runner",
  };
  if (input.destination !== "slack_channel")
    return options.tools.grants.grant(options.workspaceId, input);
  input.modelProvider = text("modelProvider");
  if (!API_MODELS.includes(input.modelProvider))
    throw new ToolGrantError("Choose the API model that may receive channel reads.");
  const stale = (channel: Channel | null) =>
    !channel || channel.channelId !== fields.channelId || channel.revision !== fields.revision;
  const channel = await approvedChannel(options);
  if (stale(channel)) throw new StaleChannel();
  input.teamId = channel!.teamId;
  input.channelId = channel!.channelId;
  // The insert commits only if the approval is unchanged; the lock holds off a concurrent writer.
  return options.tools.grants.grant(options.workspaceId, input, function* (q) {
    if (stale(yield* approvedChannelSteps(q, options, true))) throw new StaleChannel();
  });
}

export async function handleConnectionAccessRequest(
  request: Request,
  options: ConnectionAccessOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const id = RULE_ROUTE.exec(path)?.[1];
  const limits = path === LIMITS_PATH;
  if (path !== CONNECTION_ACCESS_PATH && id === undefined && !limits) return null;
  const closed = await slackAgentRouteClosed(options.home);
  if (closed !== null) return closed;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Connection access is only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can see or change connection access." }, 403);
  const allowed = limits ? ["PUT"] : id === undefined ? ["GET", "POST"] : ["DELETE"];
  if (!allowed.includes(request.method)) return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  if (request.method === "GET") return json(await listing(options));
  const { workspaceId } = options;
  const body: unknown = id ? null : await readJson(request).catch(() => null);
  try {
    let subject = `Removed access rule ${id}`;
    if (limits) {
      const checked = checkLimits(body);
      if (typeof checked === "string") return json({ error: checked }, 400);
      await updateSetting(options.db, limitsKey(workspaceId), () => JSON.stringify(checked));
      subject = `Saved limits ${JSON.stringify(checked)}`;
    } else if (id !== undefined) {
      if (!(await options.tools.grants.revoke(workspaceId, id)))
        return json({ error: "No such access rule." }, 404);
    } else {
      const row = await addRule(options, isRecord(body) ? body : {});
      subject = `Allowed ${row.operation} on ${row.resource} for ${row.destination} ${row.channelId} via ${row.modelProvider}`;
    }
    await options.audit?.("settings.connections", subject);
    return json(await listing(options));
  } catch (error) {
    if (error instanceof StaleChannel) return json({ error: STALE }, 409);
    if (error instanceof ToolGrantError) return json({ error: error.message }, 400);
    throw error;
  }
}
