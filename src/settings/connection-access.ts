import { readSlackAgentGate } from "../config";
import type { Connections, ConnectionView } from "../connections";
import { readSettingSteps, type Db } from "../db";
import type { SlackModelSettings } from "../slack-model";
import {
  ToolGrantError,
  openToolGrants,
  type GrantDestination,
  type ToolAllowance,
  type ToolContext,
  type ToolGrants,
} from "../tool-grants";
import { SURFACE_LIMITS } from "../tool-registry";
import { isWorkspaceAdmin } from "../workspace";
import { slackAgentRouteClosed } from "./experimental";
import { json, localRequest, readJson, sameToken } from "./handler";

export const CONNECTION_ACCESS_PATH = "/api/settings/connections/access";
const GRANT_ROUTE = /^\/api\/settings\/connections\/access\/([0-9A-Z]+)$/;
const GRANT_FIELDS = new Set([
  "connectionId",
  "destination",
  "operation",
  "resource",
  "modelProvider",
]);

const opened = new WeakMap<Db, Map<string, ToolGrants>>();

export function homeToolGrants(home: string, db: Db, connections: Connections): ToolGrants {
  const byHome = opened.get(db) ?? new Map<string, ToolGrants>();
  opened.set(db, byHome);
  const existing = byHome.get(home);
  if (existing !== undefined) return existing;
  const grants = openToolGrants({
    db,
    connections,
    enabled: async () => (await readSlackAgentGate(home)).enabled,
  });
  byHome.set(home, grants);
  return grants;
}

export type ConnectionAccessOptions = {
  home: string;
  db: Db;
  connections: Connections;
  grants: ToolGrants;
  slackModel: SlackModelSettings;
  workspaceId: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  userId?: string;
  audit?: (action: string, subject: string) => Promise<void> | void;
};

type Channel = { teamId: string; channelId: string; generation: number; revision: number };

async function approvedChannel(db: Db, workspaceId: string): Promise<Channel | null> {
  const stored = await db.run((q) => readSettingSteps(q, `slack.channel:${workspaceId}`));
  const binding = stored === null ? null : (JSON.parse(stored) as Partial<Channel>);
  if (typeof binding?.teamId !== "string" || typeof binding.channelId !== "string") return null;
  if (typeof binding.generation !== "number") return null;
  const { teamId, channelId, generation } = binding;
  return { teamId, channelId, generation, revision: binding.revision ?? 0 };
}

type Destination = {
  destination: GrantDestination;
  modelProvider: string | null;
  limits: (typeof SURFACE_LIMITS)[GrantDestination];
  closed: string | null;
  allowed: ToolAllowance[];
};

async function preview(
  options: ConnectionAccessOptions,
  channel: Channel | null,
  modelProvider: string | null,
): Promise<Destination[]> {
  const { grants, workspaceId } = options;
  const requestId = "connections-preview";
  const runner = async (destination: "planning" | "code"): Promise<Destination> => {
    const context: ToolContext = {
      workspaceId,
      actor: { kind: "member", memberId: options.userId ?? "preview" },
      destination: { kind: destination },
      modelProvider: "runner",
      requestId,
    };
    return {
      destination,
      modelProvider: "runner",
      limits: SURFACE_LIMITS[destination],
      closed: null,
      allowed: await grants.allowed(context),
    };
  };
  const slack: Destination = {
    destination: "slack_channel",
    modelProvider,
    limits: SURFACE_LIMITS.slack_channel,
    closed:
      channel === null
        ? "No Slack channel is approved."
        : modelProvider === null
          ? "Choose the Slack agent's model provider first."
          : null,
    allowed: [],
  };
  if (slack.closed === null && channel !== null && modelProvider !== null)
    slack.allowed = await grants.allowed({
      workspaceId,
      actor: { kind: "slack_channel", teamId: channel.teamId, slackUserId: "preview" },
      destination: {
        kind: "slack_channel",
        teamId: channel.teamId,
        channelId: channel.channelId,
        external: false,
        generation: channel.generation,
        revision: channel.revision,
      },
      modelProvider,
      requestId,
    });
  return [slack, await runner("planning"), await runner("code")];
}

const summary = (view: ConnectionView) => ({
  id: view.id,
  provider: view.provider,
  identityKind: view.identityKind,
  externalInstallationId: view.externalInstallationId,
  state: view.state,
  health: view.health,
  failure: view.failure,
  expiresAt: view.expiresAt,
});

async function listing(options: ConnectionAccessOptions) {
  const { connections, grants, workspaceId } = options;
  const shared = await connections.list({ workspaceId, memberId: null });
  const channel = await approvedChannel(options.db, workspaceId);
  const model = await options.slackModel.read(workspaceId);
  const providers = new Map(shared.map((view) => [view.id, view.provider]));
  return {
    channel: channel && { teamId: channel.teamId, channelId: channel.channelId },
    slackModel: { provider: model.provider, model: model.model, agent: model.effectiveAgent },
    connections: shared.map(summary),
    grants: (await grants.list(workspaceId)).map((row) => ({
      id: row.id,
      connectionId: row.connectionId,
      provider: providers.get(row.connectionId) ?? null,
      destination: row.destination,
      teamId: row.teamId || null,
      channelId: row.channelId || null,
      operation: row.operation,
      resource: row.resource,
      modelProvider: row.modelProvider,
      createdAt: row.createdAt,
    })),
    preview: await preview(options, channel, model.provider),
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
  const { grants, workspaceId } = options;
  try {
    if (id !== undefined) {
      if (!(await grants.revoke(workspaceId, id)))
        return json({ error: "No such access rule." }, 404);
      await options.audit?.("settings.connections", `Removed access rule ${id}`);
      return json(await listing(options));
    }
    const read = await readJson(request).catch(() => null);
    const body =
      typeof read === "object" && read !== null && !Array.isArray(read)
        ? (read as Record<string, unknown>)
        : {};
    const unknown = Object.keys(body).filter((name) => !GRANT_FIELDS.has(name));
    if (unknown.length > 0)
      return json({ error: `Unknown access rule fields: ${unknown.sort().join(", ")}.` }, 400);
    const text = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : "");
    const destination = text("destination") as GrantDestination;
    const channel =
      destination === "slack_channel" ? await approvedChannel(options.db, workspaceId) : null;
    if (destination === "slack_channel" && channel === null)
      return json({ error: "Approve a Slack channel before granting it access." }, 400);
    const row = await grants.grant(workspaceId, {
      connectionId: text("connectionId"),
      destination,
      ...(channel ? { teamId: channel.teamId, channelId: channel.channelId } : {}),
      operation: text("operation"),
      resource: text("resource"),
      modelProvider: text("modelProvider"),
    });
    await options.audit?.(
      "settings.connections",
      `Allowed ${row.operation} on ${row.resource} for ${row.destination} through ${row.modelProvider}`,
    );
    return json(await listing(options));
  } catch (error) {
    if (error instanceof ToolGrantError) return json({ error: error.message }, 400);
    throw error;
  }
}
