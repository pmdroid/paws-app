import { createHash } from "node:crypto";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  type IssueProvider,
  type IssueProviderConnection,
  type IssueProviderEvent,
  type IssueProviderInstance,
  type IssueProviderStatus,
  type IssueWebhookResult,
  type ResolvedIssueActor,
  type SessionMirrorInboundEvent,
} from "../plugins";
import type { TrackerAdapter } from "./adapter";
import { parseLinearIssueClosed } from "./administration";
import type { IntakePollSource } from "./catchup";
import { sessionCreatedKey } from "./events";
import { LinearEntityNotFoundError } from "./graphql";
import { isRecord, readString } from "./read";
import type { LinearSessionMirror } from "./session-mirror";
import { parseAgentEvent, verifyLinearDelivery } from "./webhook";

/** The provider name Linear's issue provider uses on events and issue references. */
export const LINEAR_ISSUE_PROVIDER = "linear";

/** The Linear plugin's definition. Its settings are the session mirror's switch and detail. */
export const linearIssueProviderDefinition = definePlugin({
  kind: "issue-provider",
  name: LINEAR_ISSUE_PROVIDER,
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "1",
  needs: [],
  configSchema: {
    type: "object",
    properties: {
      session_mirror: { type: "boolean" },
      session_detail: { enum: ["quiet", "standard", "detailed"] },
    },
    additionalProperties: false,
  },
});

const FIRST_POLL_LOOKBACK_MS = 60 * 60_000;

export type LinearIssueProviderOptions = {
  instance?: string;
  tracker: Pick<TrackerAdapter, "loadEpic" | "listDeps" | "setStatus" | "createIssueAttachment">;
  webhookSecret: () => Promise<string | null>;
  /** The catch-up read. Without it, polling returns nothing and keeps its cursor. */
  pollSource?: IntakePollSource;
  /** Who a Linear user is, from the workspace's member list or Linear itself. */
  users?: (linearUserId: string) => Promise<ResolvedIssueActor | null>;
  connection: () => Promise<IssueProviderConnection>;
  /**
   * The plugin's session mirror. With it, a delegation's Linear agent session shows the Paws
   * session, and prompts, answers and stops given there come back as session events.
   */
  mirror?: LinearSessionMirror;
  now?: () => number;
};

/**
 * Linear behind the issue provider interface: the agent session created by a delegation is the
 * start request, issue updates are changes, and a move to a completed or canceled state closes it.
 * Conversations (prompts, comments, elicitations) and plan sub-issues stay in the Linear module.
 *
 * This is the shim the issue provider contract was drawn from. Paws keeps taking Linear work
 * through the Linear webhook and poller until Linear is switched over to this provider.
 */
export function createLinearIssueProvider(options: LinearIssueProviderOptions): IssueProvider {
  const instance = options.instance ?? LINEAR_ISSUE_PROVIDER;
  const now = options.now ?? Date.now;

  function startEvent(input: {
    sessionId: string;
    issueId: string;
    key: string | null;
    actorId: string | null;
    occurredAtMs: number;
  }): IssueProviderEvent {
    return {
      instance,
      // The same key the Linear inbox uses, so a webhook and a poll of one session are one event.
      eventId: sessionCreatedKey(input.sessionId),
      externalId: input.issueId,
      key: input.key,
      event: "start_requested",
      actor: input.actorId ? { id: input.actorId } : null,
      occurredAtMs: input.occurredAtMs,
    };
  }

  return {
    async webhook(request): Promise<IssueWebhookResult> {
      const signature = request.headers["linear-signature"] ?? null;
      const secret = await options.webhookSecret();
      const check = verifyLinearDelivery({
        signature,
        secret,
        rawBody: request.body,
        now: request.receivedAtMs,
      });
      if (!check.ok)
        return {
          verified: false,
          reason:
            check.reason === "stale_timestamp" || check.reason === "missing_timestamp"
              ? "stale"
              : check.reason,
        };
      const deliveryId = request.headers["linear-delivery"] ?? null;
      if (deliveryId === null || deliveryId.length === 0)
        return { verified: false, reason: "bad_payload" };
      const raw = Buffer.from(request.body).toString("utf8");
      const accepted = parseAgentEvent(raw, deliveryId, request.receivedAtMs);
      if (accepted === null) return { verified: false, reason: "bad_payload" };
      const payload = JSON.parse(raw) as Record<string, unknown>;
      const type = readString(payload, "type");
      const events: IssueProviderEvent[] = [];
      const sessionEvents: SessionMirrorInboundEvent[] = [];
      if (type === "AgentSessionEvent" && accepted.action === "created") {
        const session = isRecord(payload["agentSession"]) ? payload["agentSession"] : null;
        const issue = session && isRecord(session["issue"]) ? session["issue"] : null;
        if (session && accepted.sessionId && accepted.issueId && options.mirror)
          await options.mirror.delegated({
            linearSessionId: accepted.sessionId,
            issueId: accepted.issueId,
            createdAtMs: timeOf(readString(session, "createdAt")),
          });
        if (session && accepted.sessionId && accepted.issueId)
          events.push(
            startEvent({
              sessionId: accepted.sessionId,
              issueId: accepted.issueId,
              key: issue ? readString(issue, "identifier") : null,
              actorId:
                readString(session, "creatorId") ??
                (isRecord(session["creator"]) ? readString(session["creator"], "id") : null),
              occurredAtMs: timeOf(readString(session, "createdAt")) ?? request.receivedAtMs,
            }),
          );
      } else if (type === "Issue" && readString(payload, "action") === "update") {
        const data = isRecord(payload["data"]) ? payload["data"] : null;
        const issueId = data ? readString(data, "id") : null;
        const closed = parseLinearIssueClosed(accepted);
        const actor = isRecord(payload["actor"]) ? readString(payload["actor"], "id") : null;
        if (closed)
          events.push({
            instance,
            eventId: closedEventId(closed.issueId, closed.closedAtMs),
            externalId: closed.issueId,
            key: closed.identifier,
            event: "issue_closed",
            actor: actor ? { id: actor } : null,
            occurredAtMs: closed.closedAtMs,
            outcome: closed.stateType === "completed" ? "completed" : "cancelled",
          });
        else if (data && issueId)
          events.push({
            instance,
            eventId: `delivery:${deliveryId}`,
            externalId: issueId,
            key: readString(data, "identifier"),
            event: "issue_changed",
            actor: actor ? { id: actor } : null,
            occurredAtMs: timeOf(readString(data, "updatedAt")) ?? request.receivedAtMs,
          });
      }
      // Prompts and stops in a mirrored session go to its Paws session; comments and other
      // deliveries are verified, but not intake.
      if (type === "AgentSessionEvent" && accepted.action === "prompted" && options.mirror)
        sessionEvents.push(...(await options.mirror.fromWebhook(accepted)));
      return {
        verified: true,
        deliveryId,
        events,
        ...(options.mirror ? { sessionEvents } : {}),
      };
    },

    async poll(cursor) {
      if (options.pollSource === undefined) return { events: [], cursor };
      const parsed = cursor === null ? NaN : Number(cursor);
      const sinceMs = Number.isFinite(parsed) ? parsed : now() - FIRST_POLL_LOOKBACK_MS;
      const sighting = await options.pollSource.poll(sinceMs);
      if (!sighting.queried) return { events: [], cursor };
      const events: IssueProviderEvent[] = [];
      let latest = sinceMs;
      for (const session of sighting.sessions) {
        latest = Math.max(latest, session.updatedAtMs);
        if (session.endedAtMs || session.stoppedAtMs || session.stale) continue;
        // A polled session doesn't say who opened it, so core can't authorise it as a start.
        events.push(
          startEvent({
            sessionId: session.id,
            issueId: session.issueId,
            key: null,
            actorId: null,
            occurredAtMs: session.createdAtMs,
          }),
        );
      }
      for (const issue of sighting.issues) {
        latest = Math.max(latest, issue.updatedAtMs);
        if (issue.closed)
          events.push({
            instance,
            eventId: closedEventId(issue.id, issue.closed.closedAtMs),
            externalId: issue.id,
            key: issue.identifier,
            event: "issue_closed",
            actor: null,
            occurredAtMs: issue.closed.closedAtMs,
            outcome: issue.closed.stateType === "completed" ? "completed" : "cancelled",
          });
        else
          events.push({
            instance,
            eventId: `issue:${issue.id}:updated:${issue.updatedAtMs}`,
            externalId: issue.id,
            key: issue.identifier,
            event: "issue_changed",
            actor: null,
            occurredAtMs: issue.updatedAtMs,
          });
      }
      if (options.mirror)
        for (const activity of sighting.activities) latest = Math.max(latest, activity.updatedAtMs);
      const sessionEvents = options.mirror ? await options.mirror.fromPoll(sighting) : null;
      // While Linear still has another page, the time cursor stays where it was.
      return {
        events,
        cursor: sighting.caughtUp ? String(latest) : (cursor ?? String(sinceMs)),
        ...(sessionEvents === null ? {} : { sessionEvents }),
      };
    },

    async load(externalId) {
      try {
        const epic = await options.tracker.loadEpic(externalId);
        // Plan sub-issues are a Linear extra and stay out of the shared brief.
        return {
          externalId: epic.linearIssueId,
          key: epic.identifier,
          title: epic.title,
          description: epic.description,
          acceptanceCriteria: epic.acceptanceCriteria ?? null,
        };
      } catch (error) {
        if (error instanceof LinearEntityNotFoundError) return null;
        throw error;
      }
    },

    async dependencies(externalId) {
      const edges = await options.tracker.listDeps(externalId);
      return [
        ...new Set(
          edges
            .filter((edge) => edge.blockedLinearIssueId === externalId)
            .map((edge) => edge.blockerLinearIssueId),
        ),
      ];
    },

    async resolveActor(actor) {
      return (await options.users?.(actor.id)) ?? null;
    },

    async setStatus(externalId, status) {
      await options.tracker.setStatus({ linearIssueId: externalId, stateType: stateType(status) });
    },

    async postSessionLink(externalId, link) {
      await attach(externalId, `paws-session:${externalId}:${link.url}`, link.title, link.url);
    },

    async linkPullRequest(externalId, pull) {
      // Linear's GitHub integration shows the pull request's state; Paws leaves the link once.
      await attach(
        externalId,
        `paws-pull:${externalId}:${pull.url}`,
        `${pull.repository} #${pull.number}`,
        pull.url,
      );
      // The mirrored agent session links the pull request too, as it did before the plugin.
      await options.mirror?.addLink(externalId, {
        label: `${pull.repository} #${pull.number}`,
        url: pull.url,
      });
    },

    closingKeyword(issue) {
      return `Fixes ${issue.key}`;
    },

    connection: options.connection,

    async health() {
      const connection = await options.connection();
      const secret = await options.webhookSecret();
      return [
        {
          id: "linear.connection",
          label: "Linear connection",
          ok: connection.connected,
          ...(connection.connected ? {} : { detail: connection.reason }),
        },
        {
          id: "linear.webhook-secret",
          label: "Linear webhook secret",
          ok: secret !== null && secret.length > 0,
        },
      ];
    },
  };

  async function attach(externalId: string, key: string, title: string, url: string) {
    if (!options.tracker.createIssueAttachment)
      throw new Error("This Linear connection can't add links to issues");
    await options.tracker.createIssueAttachment({
      id: stableUuid(key),
      issueId: externalId,
      title,
      url,
      evidence: true,
    });
  }
}

/**
 * The Linear plugin as an installed issue provider: the provider and, when given, its session
 * mirror. Nothing installs it yet; Linear work still runs through the Linear module.
 */
export function createLinearIssueProviderInstance(
  options: LinearIssueProviderOptions & { pollIntervalMs?: number },
): IssueProviderInstance {
  const instance = options.instance ?? LINEAR_ISSUE_PROVIDER;
  return {
    instance,
    definition: linearIssueProviderDefinition,
    provider: createLinearIssueProvider({ ...options, instance }),
    ...(options.mirror ? { sessionMirror: options.mirror } : {}),
    ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
  };
}

/**
 * Linear has no "in review" state type, so work in review stays started; the done and cancelled
 * statuses move the issue to its team's completed and canceled states.
 */
function stateType(status: IssueProviderStatus): "started" | "completed" | "canceled" {
  if (status === "done") return "completed";
  if (status === "cancelled") return "canceled";
  return "started";
}

function closedEventId(issueId: string, closedAtMs: number): string {
  return `issue:${issueId}:closed:${closedAtMs}`;
}

function timeOf(value: string | null): number | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** A UUID v4 that is the same for the same key, so the same link is the same attachment. */
function stableUuid(key: string): string {
  const bytes = createHash("sha256").update(key).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
