import type { Connections } from "../connections";
import { ulid } from "../core";
import {
  deleteToolGrantSteps,
  insertToolGrantAuditSteps,
  insertToolGrantSteps,
  toolGrantAuditSteps,
  toolGrantsSteps,
  readSettingSteps,
  type Db,
  type Q,
  type Steps,
  type ToolGrantAuditRow,
  type ToolGrantRow,
} from "../db";

/** Where a tool result goes. DMs are a destination of their own and never match a grant. */
export type ToolDestination =
  | {
      kind: "slack_channel";
      teamId: string;
      channelId: string;
      external: boolean;
      /** Installation generation and approval revision from the verified Slack channel actor. */
      generation: number;
      revision: number;
    }
  | { kind: "slack_dm" }
  | { kind: "planning" }
  | { kind: "code" };

export type GrantDestination = "slack_channel" | "planning" | "code";

/** Who asked, from the verified Slack event or the signed-in member; never from model arguments. */
export type ToolActor =
  | { kind: "slack_channel"; teamId: string; slackUserId: string }
  | { kind: "member"; memberId: string };

export type ToolContext = {
  workspaceId: string;
  actor: ToolActor;
  destination: ToolDestination;
  /** The model provider that will receive the result, or "runner". */
  modelProvider: string;
  requestId: string;
};

export type ToolRequest = { provider: string; operation: string; resource: string };
export type ToolSurface = "tool" | "publication" | "reuse";
export type ToolDependency = {
  grantId: string;
  connectionId: string;
  operation: string;
  resource: string;
};

export type ToolAllowance = ToolDependency & { provider: string };

export type ToolGrantInput = {
  connectionId: string;
  destination: GrantDestination;
  teamId?: string;
  channelId?: string;
  operation: string;
  resource: string;
  modelProvider: string;
};

type Guard = (q: Q) => Steps<void>;

export type ToolGrants = {
  /** `guard` runs in the insert's transaction; throwing from it inserts nothing. */
  grant(workspaceId: string, input: ToolGrantInput, guard?: Guard): Promise<ToolGrantRow>;
  revoke(workspaceId: string, id: string): Promise<boolean>;
  list(workspaceId: string): Promise<ToolGrantRow[]>;
  audit(workspaceId: string): Promise<ToolGrantAuditRow[]>;
  allowed(context: ToolContext): Promise<ToolAllowance[]>;
  /** Decides one tool invocation. Call it on every invocation, so a revoked grant stops the next one. */
  authorize(context: ToolContext, request: ToolRequest): Promise<ToolDependency | null>;
  /** Rechecks what an answer read before it is published or reused. */
  recheck(
    context: ToolContext,
    dependencies: readonly ToolDependency[],
    surface: Exclude<ToolSurface, "tool">,
  ): Promise<boolean>;
};

export class ToolGrantError extends Error {
  override name = "ToolGrantError";
}

const MODEL_PROVIDERS = ["anthropic", "openai", "openrouter", "runner"];
const DESTINATIONS: readonly string[] = ["slack_channel", "planning", "code"];
const SLACK_ID = /^[A-Z0-9]{2,40}$/;
const RESOURCE = /^[A-Za-z0-9][A-Za-z0-9._:/#@-]{0,199}$/;
const AUDIT_DAYS = 30;
const AUDIT_LIMIT = 200;
const TRANSPORT_ONLY = new Set(["slack"]);

export function readOperation(provider: string, operation: string): boolean {
  const verb = operation.startsWith(`${provider}.`) ? operation.slice(provider.length + 1) : "";
  return /^(get|list|search|read)(_[a-z0-9]+){0,4}$/.test(verb);
}

const OPERATION = /^[a-z0-9_]{1,40}\.[a-z0-9_]{1,60}$/;
const bounded = (resource: string) => RESOURCE.test(resource) && !resource.includes("..");

type Place = { destination: GrantDestination; teamId: string; channelId: string };

/** The grant place for a context, or the reason it has none. */
function placeFor({ actor, destination, modelProvider }: ToolContext): Place | string {
  if (destination.kind === "slack_dm") return "dm";
  if (!MODEL_PROVIDERS.includes(modelProvider)) return "model";
  if (destination.kind === "slack_channel") {
    if (actor.kind !== "slack_channel" || actor.teamId !== destination.teamId) return "actor";
    if (destination.external) return "slack_connect";
    if (modelProvider === "runner") return "model";
    const { teamId, channelId } = destination;
    return { destination: "slack_channel", teamId, channelId };
  }
  if (actor.kind !== "member") return "actor";
  if (modelProvider !== "runner") return "model";
  return { destination: destination.kind, teamId: "", channelId: "" };
}

const actorKey = (actor: ToolActor) =>
  actor.kind === "slack_channel"
    ? `slack:${actor.teamId}:${actor.slackUserId}`
    : `member:${actor.memberId}`;

export function openToolGrants(options: {
  db: Db;
  connections: Connections;
  enabled: () => Promise<boolean>;
  now?: () => number;
}): ToolGrants {
  const { db, connections } = options;
  const now = options.now ?? Date.now;

  /** The workspace's own active connection for a provider; personal grants never qualify. */
  async function shared(workspaceId: string, id: string, provider?: string) {
    const found = await connections.get({ workspaceId, memberId: null }, id).catch(() => null);
    const usable =
      found?.owner === "workspace" &&
      found.identityKind !== "personal_grant" &&
      found.state === "active" &&
      !TRANSPORT_ONLY.has(found.provider) &&
      (provider === undefined || found.provider === provider);
    return usable ? found : null;
  }

  /**
   * The context's grant place. A channel must still be the one an admin approved, at the
   * installation generation and approval revision the request was verified against
   * (the binding src/slack keeps in `slack.channel:<workspace>`).
   */
  async function scope(context: ToolContext): Promise<Place | string> {
    const place = placeFor(context);
    const { destination } = context;
    if (typeof place === "string" || destination.kind !== "slack_channel") return place;
    const stored = await db.run((q) => readSettingSteps(q, `slack.channel:${context.workspaceId}`));
    const binding = stored === null ? null : (JSON.parse(stored) as Record<string, unknown>);
    const approved =
      binding?.teamId === destination.teamId &&
      binding.channelId === destination.channelId &&
      binding.generation === destination.generation &&
      (binding.revision ?? 0) === destination.revision;
    return approved ? place : "channel";
  }

  async function matching(context: ToolContext, place: Place, want: Partial<ToolGrantRow>) {
    const rows = await db.run((q) => toolGrantsSteps(q, context.workspaceId));
    return rows.filter(
      (row) =>
        row.destination === place.destination &&
        row.teamId === place.teamId &&
        row.channelId === place.channelId &&
        row.modelProvider === context.modelProvider &&
        Object.entries(want).every(([key, value]) => row[key as keyof ToolGrantRow] === value),
    );
  }

  /** Records one decision, never a payload. A decision that can't be recorded is a denial. */
  async function decide(
    context: ToolContext,
    surface: ToolSurface,
    operation: string,
    run: () => Promise<{ reason: string; connectionId?: string; allow: boolean }>,
  ): Promise<boolean> {
    const startedAt = now();
    type Decided = { allow: boolean; reason: string; connectionId?: string };
    const decided: Decided = await (async (): Promise<Decided> => {
      if (!(await options.enabled())) return { allow: false, reason: "disabled" };
      return run();
    })().catch(() => ({ allow: false, reason: "failed" }));
    const at = now();
    const row = {
      id: ulid(),
      workspaceId: context.workspaceId,
      actor: actorKey(context.actor),
      connectionId: decided.connectionId ?? null,
      operation: operation === "none" || OPERATION.test(operation) ? operation : "invalid",
      surface,
      decision: decided.allow ? "allow" : "deny",
      reason: decided.reason,
      durationMs: Math.max(0, Math.min(2_147_483_647, Math.round(at - startedAt))),
      requestId: context.requestId,
      createdAt: at,
    };
    const keepSince = at - AUDIT_DAYS * 86_400_000;
    return db
      .run((q) => insertToolGrantAuditSteps(q, row, keepSince))
      .then(
        () => decided.allow,
        () => false,
      );
  }

  return {
    async grant(workspaceId, input, guard) {
      if (!(await options.enabled())) throw new ToolGrantError("Slack agent is off.");
      if (!DESTINATIONS.includes(input.destination))
        throw new ToolGrantError("Direct messages and unknown destinations can't be granted.");
      const channel = input.destination === "slack_channel";
      const teamId = channel ? (input.teamId ?? "") : "";
      const channelId = channel ? (input.channelId ?? "") : "";
      if (channel && !(SLACK_ID.test(teamId) && SLACK_ID.test(channelId)))
        throw new ToolGrantError("A channel grant names one Slack team and channel.");
      if (channelId.startsWith("D"))
        throw new ToolGrantError("Direct messages and unknown destinations can't be granted.");
      if (!channel && (input.teamId || input.channelId))
        throw new ToolGrantError("Only a channel grant names a Slack channel.");
      if (
        !MODEL_PROVIDERS.includes(input.modelProvider) ||
        (input.modelProvider === "runner") === channel
      )
        throw new ToolGrantError(
          "Channel grants go to an API model; planning and code to runners.",
        );
      if (!bounded(input.resource))
        throw new ToolGrantError("Name one exact resource, without wildcards.");
      const connection = await shared(workspaceId, input.connectionId);
      if (!connection) throw new ToolGrantError("No such workspace connection.");
      if (!readOperation(connection.provider, input.operation))
        throw new ToolGrantError("Name one read operation of this connection's provider.");
      const row = {
        id: ulid(),
        workspaceId,
        connectionId: connection.id,
        destination: input.destination,
        teamId,
        channelId,
        operation: input.operation,
        resource: input.resource,
        modelProvider: input.modelProvider,
        createdAt: now(),
      };
      const inserted = await db.transaction(function* (q) {
        if (guard) yield* guard(q);
        return yield* insertToolGrantSteps(q, row);
      });
      if (!inserted) throw new ToolGrantError("This grant already exists.");
      return row;
    },

    revoke: (workspaceId, id) => db.run((q) => deleteToolGrantSteps(q, workspaceId, id)),
    list: (workspaceId) => db.run((q) => toolGrantsSteps(q, workspaceId)),
    audit: (workspaceId) => db.run((q) => toolGrantAuditSteps(q, workspaceId, AUDIT_LIMIT)),

    async allowed(context) {
      if (!(await options.enabled().catch(() => false))) return [];
      const place = await scope(context).catch(() => "failed");
      if (typeof place === "string") return [];
      const found: ToolAllowance[] = [];
      for (const grant of await matching(context, place, {})) {
        const connection = await shared(context.workspaceId, grant.connectionId);
        if (!connection || !readOperation(connection.provider, grant.operation)) continue;
        const { id: grantId, connectionId, operation, resource } = grant;
        found.push({ grantId, connectionId, operation, resource, provider: connection.provider });
      }
      return found;
    },

    async authorize(context, request) {
      const { provider, operation, resource } = request;
      let dependency: ToolDependency | null = null;
      const allowed = await decide(context, "tool", operation, async () => {
        const place = await scope(context);
        if (typeof place === "string") return { allow: false, reason: place };
        if (!readOperation(provider, operation)) return { allow: false, reason: "operation" };
        if (!bounded(resource)) return { allow: false, reason: "resource" };
        for (const grant of await matching(context, place, { operation, resource })) {
          if (!(await shared(context.workspaceId, grant.connectionId, provider))) continue;
          const { connectionId } = grant;
          dependency = { grantId: grant.id, connectionId, operation, resource };
          return { allow: true, reason: "granted", connectionId };
        }
        return { allow: false, reason: "no_grant" };
      });
      return allowed ? dependency : null;
    },

    async recheck(context, dependencies, surface) {
      if (!dependencies.length)
        return decide(context, surface, "none", async () => {
          const place = await scope(context);
          if (typeof place === "string") return { allow: false, reason: place };
          return { allow: true, reason: "nothing_read" };
        });
      for (const { grantId, connectionId, operation, resource } of dependencies) {
        const allowed = await decide(context, surface, operation, async () => {
          const place = await scope(context);
          if (typeof place === "string") return { allow: false, reason: place, connectionId };
          const grants = await matching(context, place, { id: grantId, operation, resource });
          if (!grants.length) return { allow: false, reason: "no_grant", connectionId };
          if (!(await shared(context.workspaceId, connectionId)))
            return { allow: false, reason: "connection", connectionId };
          return { allow: true, reason: "granted", connectionId };
        });
        if (!allowed) return false;
      }
      return true;
    },
  };
}
