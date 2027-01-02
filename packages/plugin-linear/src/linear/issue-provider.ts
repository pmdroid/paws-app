import { LINEAR_PROVIDER } from "./source-events";
import type {
  IssueDependency,
  IssueProvider,
  IssueProviderConnection,
  IssueProviderEvent,
  IssueProviderStatus,
  IssueWebhookResult,
  ResolvedIssueActor,
  SessionMirrorInboundEvent,
} from "../../../../src/plugins/api";
import type { TrackerAdapter } from "./adapter";
import {
  parseLinearAdministration,
  parseLinearIssueClosed,
  parseLinearUndelegation,
} from "./administration";
import type { IntakePollSource, PolledSession } from "./catchup";
import { sessionCreatedKey, type AcceptedLinearEvent } from "./events";
import { LinearEntityNotFoundError } from "./graphql";
import { projectOverviewText } from "./project-scope";
import { isRecord, readString } from "./read";
import type { LinearMirrorState, LinearSessionMirror } from "./session-mirror";
import { stableUuid } from "./legacy-ids";
import { parseAgentEvent, verifyLinearDelivery } from "./webhook";

const FIRST_POLL_LOOKBACK_MS = 60 * 60_000;
const LINK_ACCOUNT_PATH = "/settings/connections";

export const linkAccountKey = (issueId: string) => `link-account:${issueId}`;
export const linkNoticeIds = (saved: unknown): string[] =>
  Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : [];

export type LinearIssueProviderOptions = {
  instance?: string;
  log?: (line: string) => void;
  tracker: Pick<
    TrackerAdapter,
    | "loadEpic"
    | "listDeps"
    | "setStatus"
    | "createIssue"
    | "createIssueAttachment"
    | "projectOverview"
    | "issueRepositoryHints"
    | "issueRepositorySuggestions"
  >;
  webhookSecret: () => Promise<string | null>;
  /* Invariant: The catch-up read. Without it, polling returns nothing and keeps its cursor. */
  pollSource?: IntakePollSource;
  users?: (linearUserId: string) => Promise<ResolvedIssueActor | null>;
  connection: () => Promise<IssueProviderConnection>;
  mirror?: LinearSessionMirror;
  state?: Pick<LinearMirrorState, "get" | "set">;
  takeRequestingSession?: (issueId: string) => string | null | undefined;
  deferSessionStart?: boolean;
  appUserId?: () => Promise<string | null>;
  now?: () => number;
};

export function createLinearIssueProvider(options: LinearIssueProviderOptions): IssueProvider {
  const instance = options.instance ?? LINEAR_PROVIDER;
  const now = options.now ?? Date.now;
  const { tracker } = options;

  function startEvent(input: {
    sessionId: string;
    issueId: string;
    key: string | null;
    actorId: string | null;
    occurredAtMs: number;
  }): IssueProviderEvent {
    return {
      instance,
      // Why: The same key the Linear inbox uses, so a webhook and a poll of one session are one event.
      eventId: sessionCreatedKey(input.sessionId),
      externalId: input.issueId,
      key: input.key,
      event: "start_requested",
      actor: input.actorId ? { id: input.actorId } : null,
      occurredAtMs: input.occurredAtMs,
    };
  }

  function openStarts(sessions: readonly PolledSession[]): IssueProviderEvent[] {
    return sessions
      .filter((session) => !session.endedAtMs && !session.stoppedAtMs && !session.stale)
      .map((session) =>
        startEvent({
          sessionId: session.id,
          issueId: session.issueId,
          key: null,
          actorId: session.creatorId ?? null,
          occurredAtMs: session.createdAtMs,
        }),
      );
  }

  async function assignedStarts(accepted: AcceptedLinearEvent): Promise<IssueProviderEvent[]> {
    if (options.deferSessionStart) return [];
    const notice = parseLinearAdministration(accepted);
    if (notice?.kind !== "notification" || notice.action !== "issueAssignedToYou") return [];
    try {
      const sessions =
        (await options.pollSource?.issueSessions?.(notice.issueId, notice.appUserId)) ?? [];
      if (!options.deferSessionStart) await options.mirror?.fromPoll({ sessions, activities: [] });
      return openStarts(sessions);
    } catch {
      options.log?.("Linear could not read assigned sessions.");
      return [];
    }
  }

  return {
    async closeHandled(issueId, at) {
      await options.mirror?.clearDelegate(issueId, at);
    },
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
      const observe = async (issueId: string, issue: Record<string, unknown>, at: number) => {
        const delegate = issue["delegate"];
        const id = isRecord(delegate)
          ? readString(delegate, "id")
          : readString(issue, "delegateId");
        if (id && id === (await options.appUserId?.()))
          await options.mirror?.observeDelegate(issueId, at);
      };
      if (type === "AgentSessionEvent" && accepted.action === "created") {
        const session = isRecord(payload["agentSession"]) ? payload["agentSession"] : null;
        const issue = session && isRecord(session["issue"]) ? session["issue"] : null;
        if (
          !options.deferSessionStart &&
          session &&
          accepted.sessionId &&
          accepted.issueId &&
          options.mirror
        )
          await options.mirror.delegated({
            linearSessionId: accepted.sessionId,
            issueId: accepted.issueId,
            createdAtMs: timeOf(readString(session, "createdAt")),
          });
        if (
          !options.deferSessionStart &&
          session &&
          issue &&
          accepted.issueId &&
          accepted.sessionId
        )
          await observe(
            accepted.issueId,
            issue,
            timeOf(readString(session, "createdAt")) ?? request.receivedAtMs,
          );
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
        const previous = isRecord(payload["updatedFrom"]) ? payload["updatedFrom"] : {};
        const withdrawn =
          closed === null && readString(previous, "delegateId") !== null
            ? parseLinearUndelegation(accepted, (await options.appUserId?.()) ?? null)
            : null;
        if (!withdrawn && !closed && data && issueId) {
          const at = timeOf(readString(data, "updatedAt"));
          if (at !== null) await observe(issueId, data, at);
        }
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
        else if (withdrawn)
          events.push({
            instance,
            eventId: `issue:${withdrawn.issueId}:withdrawn:${withdrawn.createdAtMs}`,
            externalId: withdrawn.issueId,
            key: data ? readString(data, "identifier") : null,
            event: "issue_closed",
            actor: actor ? { id: actor } : null,
            occurredAtMs: withdrawn.createdAtMs,
            outcome: "withdrawn",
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
      } else if (type === "AppUserNotification") events.push(...(await assignedStarts(accepted)));
      if (
        options.mirror &&
        (type === "Comment" || (type === "AgentSessionEvent" && accepted.action === "prompted"))
      )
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
      for (const session of sighting.sessions) latest = Math.max(latest, session.updatedAtMs);
      const withdrawn = new Map<string, number>();
      for (const issue of sighting.issues) {
        if (issue.closed || !issue.undelegated || issue.labeled || !options.mirror) continue;
        const observed = await options.mirror.delegationAt(issue.id);
        if (observed !== null && observed < issue.updatedAtMs)
          withdrawn.set(issue.id, issue.updatedAtMs);
      }
      const sessions = sighting.sessions.filter((session) => {
        const removedAt = withdrawn.get(session.issueId);
        return removedAt === undefined || session.createdAtMs > removedAt;
      });
      events.push(...openStarts(sessions));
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
        else if (withdrawn.has(issue.id))
          events.push({
            instance,
            eventId: `issue:${issue.id}:withdrawn:${issue.updatedAtMs}`,
            externalId: issue.id,
            key: issue.identifier,
            event: "issue_closed",
            actor: null,
            occurredAtMs: issue.updatedAtMs,
            outcome: "withdrawn",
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
        for (const said of [...sighting.activities, ...sighting.comments])
          latest = Math.max(latest, said.updatedAtMs);
      const sessionEvents = options.mirror
        ? await options.mirror.fromPoll({
            ...sighting,
            sessions: options.deferSessionStart ? [] : sessions,
          })
        : null;
      if (options.mirror)
        for (const issue of sighting.issues) {
          if (!issue.closed && issue.delegated)
            await options.mirror.observeDelegate(issue.id, issue.updatedAtMs);
        }
      return {
        events,
        cursor: sighting.caughtUp ? String(latest) : (cursor ?? String(sinceMs)),
        ...(sessionEvents === null ? {} : { sessionEvents }),
      };
    },

    named(text) {
      const key = /^(?:https:\/\/linear\.app\/[^/]+\/issue\/)?([a-z][a-z0-9]*-\d+)(?=$|[/?#])/i;
      return key.exec(text)?.[1]?.toUpperCase() ?? null;
    },

    async load(externalId) {
      try {
        const epic = await options.tracker.loadEpic(externalId);
        const openChildIds = epic.subIssues
          .filter(
            (child) => !["completed", "canceled", "duplicate"].includes(child.stateType ?? ""),
          )
          .map((child) => child.linearIssueId);
        return {
          ...(openChildIds.length ? { openChildIds } : {}),
          externalId: epic.linearIssueId,
          key: epic.identifier,
          title: epic.title,
          description: epic.description,
          acceptanceCriteria: epic.acceptanceCriteria ?? null,
          ...(epic.teamId ? { team: { id: epic.teamId, name: null } } : {}),
          ...(epic.projectId
            ? { project: { id: epic.projectId, name: epic.projectName ?? null } }
            : {}),
          ...(epic.labels ? { labels: epic.labels } : {}),
          ...(epic.projectLeadId ? { projectLead: epic.projectLeadId } : {}),
        };
      } catch (error) {
        if (error instanceof LinearEntityNotFoundError) return null;
        throw error;
      }
    },

    recheckBlockers: true,
    async dependencies(externalId) {
      const edges = await options.tracker.listDeps(externalId);
      const blockers = new Map<string, IssueDependency>();
      for (const edge of edges) {
        const { blockerLinearIssueId: id, blockerStateType: state, blockerLabels: labels } = edge;
        if (edge.blockedLinearIssueId !== externalId || blockers.has(id)) continue;
        if (state === "canceled" || state === "duplicate") continue;
        blockers.set(id, {
          externalId: id,
          ...(edge.blockerIdentifier ? { key: edge.blockerIdentifier } : {}),
          ...(labels ? { labels } : {}),
          ...(state === "completed" ? { closed: true } : {}),
        });
      }
      return [...blockers.values()];
    },

    async projectOverview(externalId, request) {
      const read = await options.tracker.projectOverview?.(externalId, request);
      return projectOverviewText(read?.overview) || null;
    },

    async repositoryHints(externalId, request) {
      return (await options.tracker.issueRepositoryHints?.(externalId, request)) ?? null;
    },

    async suggestRepositories(issueId, repositories, request) {
      const suggestions = await options.tracker.issueRepositorySuggestions?.(
        {
          issueId,
          candidateRepositories: repositories.map((repositoryFullName) => ({
            hostname: "github.com",
            repositoryFullName,
          })),
        },
        request,
      );
      return (suggestions ?? []).map(({ repositoryFullName, confidence }) => ({
        repository: repositoryFullName,
        confidence,
      }));
    },

    async resolveActor(actor) {
      return (await options.users?.(actor.id)) ?? null;
    },

    async setStatus(externalId, status) {
      if (status === "cancelled") return;
      await options.tracker.setStatus({ linearIssueId: externalId, stateType: stateType(status) });
    },

    async postSessionLink(externalId, link) {
      const linkAccount = new URL(link.url).pathname.endsWith(LINK_ACCOUNT_PATH);
      const key = `paws-session:${externalId}:${link.url}`;
      if (linkAccount) {
        const sessionId = options.takeRequestingSession?.(externalId);
        try {
          if (sessionId !== null)
            await options.mirror?.postLinkAccount(externalId, link.url, sessionId);
        } catch {
          options.log?.("Linear could not post the account link in the session.");
        }
        await rememberNotice(externalId, stableUuid(key));
      }
      const id = await attach(externalId, key, link.title, link.url);
      if (linkAccount) await rememberNotice(externalId, id);
    },

    async linkPullRequest(externalId, pull) {
      await attach(
        externalId,
        `paws-pull:${externalId}:${pull.url}`,
        `${pull.repository} #${pull.number}`,
        pull.url,
      );
      // Invariant: The mirrored agent session links the pull request too, as it did before the plugin.
      await options.mirror?.addLink(externalId, {
        label: `${pull.repository} #${pull.number}`,
        url: pull.url,
      });
    },

    ...(tracker.createIssue
      ? { create: (issue, request) => tracker.createIssue!(issue, request) }
      : {}),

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

  async function rememberNotice(externalId: string, id: string) {
    const key = linkAccountKey(externalId);
    try {
      const saved = linkNoticeIds(await options.state?.get(key));
      if (!saved.includes(id)) await options.state?.set(key, [...saved, id]);
    } catch {
      options.log?.("Paws could not save the account link notice for removal.");
    }
  }

  async function attach(externalId: string, key: string, title: string, url: string) {
    if (!options.tracker.createIssueAttachment)
      throw new Error("This Linear connection can't add links to issues");
    return options.tracker.createIssueAttachment({
      id: stableUuid(key),
      issueId: externalId,
      title,
      url,
      evidence: true,
    });
  }
}

function stateType(status: Exclude<IssueProviderStatus, "cancelled">): "started" | "completed" {
  return status === "done" ? "completed" : "started";
}

function closedEventId(issueId: string, closedAtMs: number): string {
  return `issue:${issueId}:closed:${closedAtMs}`;
}

function timeOf(value: string | null): number | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
