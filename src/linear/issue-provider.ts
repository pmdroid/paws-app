import { LINEAR_PROVIDER, type FiledSubIssue } from "../core";
import { journalCaught } from "../journal";
import type {
  IssueDependency,
  IssueProvider,
  IssueProviderConnection,
  IssueProviderEvent,
  IssueProviderStatus,
  IssueWebhookResult,
  ResolvedIssueActor,
  SessionMirrorInboundEvent,
} from "../plugins";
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
import type { LinearSessionMirror } from "./session-mirror";
import { stableUuid } from "./sub-issues";
import { parseAgentEvent, verifyLinearDelivery } from "./webhook";

const FIRST_POLL_LOOKBACK_MS = 60 * 60_000;

export type LinearIssueProviderOptions = {
  instance?: string;
  tracker: Pick<
    TrackerAdapter,
    | "loadEpic"
    | "listDeps"
    | "setStatus"
    | "createIssueAttachment"
    | "projectOverview"
    | "issueRepositorySuggestions"
    | "createSubIssues"
    | "fileFindingIssue"
  >;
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
  /** The Linear user Paws acts as. With it, taking an issue back from Paws stops its work. */
  appUserId?: () => Promise<string | null>;
  now?: () => number;
};

/**
 * Linear behind the issue provider interface: the agent session created by a delegation is the
 * start request, issue updates are changes, and a move to a completed or canceled state closes it.
 * Conversations go through the mirror, and plan sub-issues stay in the Linear module.
 */
export function createLinearIssueProvider(options: LinearIssueProviderOptions): IssueProvider {
  const instance = options.instance ?? LINEAR_PROVIDER;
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

  /** One start request for each agent session Linear still has open. */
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

  /** The delegation an assignment notification stands for, in case its own delivery was missed. */
  async function assignedStarts(accepted: AcceptedLinearEvent): Promise<IssueProviderEvent[]> {
    const notice = parseLinearAdministration(accepted);
    if (notice?.kind !== "notification" || notice.action !== "issueAssignedToYou") return [];
    try {
      const sessions =
        (await options.pollSource?.issueSessions?.(notice.issueId, notice.appUserId)) ?? [];
      await options.mirror?.fromPoll({ sessions, activities: [] });
      return openStarts(sessions);
    } catch (error) {
      // The next catch-up poll finds the same session.
      journalCaught(error, "linearIssueProvider.assignedStarts", null);
      return [];
    }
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
        const previous = isRecord(payload["updatedFrom"]) ? payload["updatedFrom"] : {};
        const withdrawn =
          closed === null && readString(previous, "delegateId") !== null
            ? parseLinearUndelegation(accepted, (await options.appUserId?.()) ?? null)
            : null;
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
      // Prompts and stops in a mirrored session, and comments on its issue, go to its Paws
      // session. Other deliveries are verified, but not intake.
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
      events.push(...openStarts(sighting.sessions));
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
        for (const said of [...sighting.activities, ...sighting.comments])
          latest = Math.max(latest, said.updatedAtMs);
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
          // Linear's issue read gives the team's id only.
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

    async dependencies(externalId) {
      const edges = await options.tracker.listDeps(externalId);
      const blockers = new Map<string, IssueDependency>();
      for (const edge of edges) {
        const { blockerLinearIssueId: id, blockerStateType: state, blockerLabels: labels } = edge;
        if (edge.blockedLinearIssueId !== externalId || blockers.has(id)) continue;
        if (state === "canceled" || state === "duplicate") continue;
        blockers.set(id, {
          externalId: id,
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

    async fileFollowUps({ key, externalId, kind, repository, drafts }, request) {
      const { tracker } = options;
      const filed = ({ id, identifier, url }: FiledSubIssue) => ({
        externalId: id,
        key: identifier,
        url,
      });
      if (kind !== "finding") {
        if (!tracker.createSubIssues) return [];
        const issues = await tracker.createSubIssues(
          {
            key,
            parentIssueId: externalId,
            repository,
            drafts: drafts.map((draft) => ({
              ...draft,
              acceptanceCriteria: [...draft.acceptanceCriteria],
              blockedBy: [...draft.blockedBy],
            })),
          },
          request,
        );
        return issues.map(filed);
      }
      const issues = [];
      for (const [index, { title, description }] of drafts.entries()) {
        const issue = await tracker.fileFindingIssue?.(
          { key: `${key}:${index}`, relatedIssueId: externalId, title, description },
          request,
        );
        if (issue) issues.push(filed(issue));
      }
      return issues;
    },

    async resolveActor(actor) {
      return (await options.users?.(actor.id)) ?? null;
    },

    async setStatus(externalId, status) {
      // Stopping the work in Paws leaves the issue where it is: what happens to it is a person's call.
      if (status === "cancelled") return;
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
 * Linear has no "in review" state type, so work in review stays started. Done moves the issue to
 * its team's completed state.
 */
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
