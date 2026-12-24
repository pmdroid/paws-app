import { createHmac, timingSafeEqual } from "node:crypto";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  type FiledFollowUp,
  type IssueFollowUps,
  type IssueLifecycleEvent,
  type IssueProvider,
  type IssueProviderActor,
  type IssueConnectionChange,
  type IssueDependency,
  type IssueProviderBrief,
  type IssueProviderEvent,
  type IssueProviderStatus,
  type IssuePullRequestLink,
  type IssueWebhookRequest,
  type ResolvedIssueActor,
  type SessionMirror,
  type SessionMirrorEvent,
  type SessionMirrorEventKind,
  type SessionMirrorInboundEvent,
} from "./api";

/** A synthetic issue provider's definition. Tests and the contract harness use it; Paws ships none. */
export const fakeIssueProviderDefinition = definePlugin({
  kind: "issue-provider",
  name: "fake-issues",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "1",
  needs: [],
  configSchema: {
    type: "object",
    properties: { webhookSecret: { type: "string", minLength: 1 } },
    required: ["webhookSecret"],
    additionalProperties: false,
  },
});

export const FAKE_SIGNATURE_HEADER = "x-fake-signature";
export const FAKE_DELIVERY_HEADER = "x-fake-delivery";
const STALE_MS = 60_000;

type FakeEventInput = {
  externalId: string;
  event: IssueLifecycleEvent;
  actorId?: string | null;
  outcome?: IssueProviderEvent["outcome"];
  occurredAtMs?: number;
};

type FakeSessionEventInput = {
  /** The Paws session id, as the mirror got it. */
  sessionId: string;
  actorId: string;
  occurredAtMs?: number;
} & (
  | { kind: "message"; body: string }
  | { kind: "answer"; questionId: string; body: string }
  | { kind: "stop" }
);

/** What the fake mirror shows when its detail setting is `milestones`. */
const MILESTONES: ReadonlySet<SessionMirrorEventKind> = new Set([
  "session_started",
  "response",
  "error",
  "question_opened",
  "question_answered",
  "waiting_on_person",
  "summary",
  "session_ended",
]);

export type FakeSessionMirror = SessionMirror & {
  /** The plugin's own setting: show every event, or only the milestones. */
  detail: "all" | "milestones";
  /** The plugin's own stored state: Paws session id to the outside session id. */
  sessions: Map<string, string>;
  /** What each outside session shows, in the order it arrived, with repeats dropped. */
  shown: Map<string, SessionMirrorEvent[]>;
  /** Every call, repeats and failed ones included. */
  deliveries: SessionMirrorEvent[];
  /** Errors the next calls throw, first first. */
  failures: Error[];
  /** Fail every call until it is false again. */
  failing: boolean;
};

export type FakeIssueProvider = IssueProvider & {
  /** The provider's session mirror. Install it as the instance's `sessionMirror`. */
  sessionMirror: FakeSessionMirror;
  /** Every session event the source holds, in order. `poll` reads from here. */
  sessionLog: SessionMirrorInboundEvent[];
  /** Record what a person did in the outside session. */
  recordSessionEvent(input: FakeSessionEventInput): SessionMirrorInboundEvent;
  instance: string;
  secret: string;
  issues: Map<string, IssueProviderBrief>;
  blockers: Map<string, IssueDependency[]>;
  overviews: Map<string, string>;
  /** The suggested repositories of an issue. */
  repositorySuggestions: Map<string, { repository: string; confidence: number }[]>;
  /** What was filed, by request key. */
  filed: Map<string, { request: IssueFollowUps; issues: FiledFollowUp[] }>;
  users: Map<string, ResolvedIssueActor>;
  statuses: { externalId: string; status: IssueProviderStatus }[];
  sessionLinks: { externalId: string; url: string; title: string }[];
  pullLinks: { externalId: string; pull: IssuePullRequestLink }[];
  /** Every event the source holds, in order. `poll` reads from here. */
  log: IssueProviderEvent[];
  connected: { connected: true } | { connected: false; reason: string };
  /** Errors the next calls of each method throw, first first. */
  failures: Map<keyof IssueProvider, Error[]>;
  /** Add an issue the source holds. */
  addIssue(
    issue: { externalId: string; key: string; title: string; description?: string } & Pick<
      IssueProviderBrief,
      "team" | "project" | "labels" | "projectLead"
    >,
  ): void;
  /** Every connection change the source holds, in order. `poll` reads from here. */
  connectionLog: IssueConnectionChange[];
  /** Record a change to the source's connection. */
  recordConnectionChange(
    change: IssueConnectionChange["change"],
    details?: { externalId?: string; occurredAtMs?: number },
  ): IssueConnectionChange;
  /** Record an event in the source, as a person acting there would. */
  record(input: FakeEventInput): IssueProviderEvent;
  /** A signed webhook delivery that carries these events. */
  deliver(
    events: readonly IssueProviderEvent[],
    options?: {
      deliveryId?: string;
      at?: number;
      sessionEvents?: readonly SessionMirrorInboundEvent[];
      connectionChanges?: readonly IssueConnectionChange[];
    },
  ): {
    request: Request;
    raw: IssueWebhookRequest;
  };
};

/**
 * An issue provider that keeps its issues in memory and signs its webhooks with an HMAC of the
 * body. It records every outbound call. The poll cursor is the position in its event logs. Its
 * session mirror keeps what each outside session shows in memory.
 */
export function createFakeIssueProvider(
  options: { instance?: string; secret?: string; now?: () => number } = {},
): FakeIssueProvider {
  const now = options.now ?? Date.now;
  const instance = options.instance ?? "fake";
  const secret = options.secret ?? "fake-secret";
  let sequence = 0;

  function fail(method: keyof IssueProvider) {
    const error = provider.failures.get(method)?.shift();
    if (error) throw error;
  }

  function sign(body: string): string {
    return createHmac("sha256", provider.secret).update(body).digest("hex");
  }

  const seen = new Set<string>();
  const sessionMirror: FakeSessionMirror = {
    detail: "all",
    sessions: new Map(),
    shown: new Map(),
    deliveries: [],
    failures: [],
    failing: false,
    async deliver(event) {
      sessionMirror.deliveries.push(event);
      if (sessionMirror.failing) throw new Error("The fake session mirror is failing.");
      const error = sessionMirror.failures.shift();
      if (error) throw error;
      let outside = sessionMirror.sessions.get(event.sessionId);
      if (outside === undefined) {
        outside = `outside-session-${sessionMirror.sessions.size + 1}`;
        sessionMirror.sessions.set(event.sessionId, outside);
        sessionMirror.shown.set(outside, []);
      }
      // Delivery is at least once: the same event id shows once.
      if (seen.has(event.eventId)) return;
      seen.add(event.eventId);
      if (sessionMirror.detail === "milestones" && !MILESTONES.has(event.kind)) return;
      sessionMirror.shown.get(outside)?.push(event);
    },
  };

  const provider: FakeIssueProvider = {
    instance,
    secret,
    sessionMirror,
    sessionLog: [],
    recordSessionEvent(input) {
      const { actorId, occurredAtMs, ...act } = input;
      const event: SessionMirrorInboundEvent = {
        ...act,
        instance,
        eventId: `session-evt-${++sequence}`,
        actor: { id: actorId },
        occurredAtMs: occurredAtMs ?? now(),
      };
      provider.sessionLog.push(event);
      return event;
    },
    connectionLog: [],
    recordConnectionChange(change, details = {}) {
      const recorded: IssueConnectionChange = {
        instance,
        eventId: `connection-evt-${++sequence}`,
        change,
        occurredAtMs: now(),
        ...details,
      };
      provider.connectionLog.push(recorded);
      return recorded;
    },
    issues: new Map(),
    blockers: new Map(),
    overviews: new Map(),
    repositorySuggestions: new Map(),
    filed: new Map(),
    users: new Map(),
    statuses: [],
    sessionLinks: [],
    pullLinks: [],
    log: [],
    connected: { connected: true },
    failures: new Map(),
    addIssue(issue) {
      provider.issues.set(issue.externalId, {
        ...issue,
        description: issue.description ?? null,
        url: `https://issues.example.test/${issue.key}`,
      });
    },
    record(input) {
      const issue = provider.issues.get(input.externalId);
      const event: IssueProviderEvent = {
        instance,
        eventId: `evt-${++sequence}`,
        externalId: input.externalId,
        key: issue?.key ?? null,
        event: input.event,
        actor: input.actorId ? { id: input.actorId } : null,
        occurredAtMs: input.occurredAtMs ?? now(),
        ...(input.outcome ? { outcome: input.outcome } : {}),
      };
      provider.log.push(event);
      return event;
    },
    deliver(events, deliveryOptions = {}) {
      const body = JSON.stringify({
        sentAt: deliveryOptions.at ?? now(),
        events: events.map(({ instance: _instance, ...event }) => event),
        ...(deliveryOptions.connectionChanges
          ? { connectionChanges: deliveryOptions.connectionChanges }
          : {}),
        ...(deliveryOptions.sessionEvents
          ? {
              sessionEvents: deliveryOptions.sessionEvents.map(
                ({ instance: _instance, ...event }) => event,
              ),
            }
          : {}),
      });
      const deliveryId = deliveryOptions.deliveryId ?? `delivery-${++sequence}`;
      const headers = {
        "content-type": "application/json",
        [FAKE_SIGNATURE_HEADER]: sign(body),
        [FAKE_DELIVERY_HEADER]: deliveryId,
      };
      return {
        request: new Request(`http://paws.test/webhooks/issues/${instance}`, {
          method: "POST",
          headers,
          body,
        }),
        raw: { headers, body: new TextEncoder().encode(body), receivedAtMs: now() },
      };
    },
    async webhook(request) {
      fail("webhook");
      const signature = request.headers[FAKE_SIGNATURE_HEADER];
      if (!signature) return { verified: false, reason: "missing_signature" };
      if (!provider.secret) return { verified: false, reason: "missing_secret" };
      const expected = Buffer.from(
        createHmac("sha256", provider.secret).update(request.body).digest("hex"),
      );
      const given = Buffer.from(signature);
      if (expected.length !== given.length || !timingSafeEqual(expected, given))
        return { verified: false, reason: "bad_signature" };
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(request.body));
      } catch {
        return { verified: false, reason: "bad_payload" };
      }
      if (typeof parsed !== "object" || parsed === null)
        return { verified: false, reason: "bad_payload" };
      const { sentAt, events, sessionEvents, connectionChanges } = parsed as {
        connectionChanges?: IssueConnectionChange[];
        sentAt?: unknown;
        events?: unknown;
        sessionEvents?: unknown;
      };
      if (
        typeof sentAt !== "number" ||
        !Array.isArray(events) ||
        (sessionEvents !== undefined && !Array.isArray(sessionEvents))
      )
        return { verified: false, reason: "bad_payload" };
      if (Math.abs(request.receivedAtMs - sentAt) > STALE_MS)
        return { verified: false, reason: "stale" };
      return {
        verified: true,
        deliveryId: request.headers[FAKE_DELIVERY_HEADER] ?? null,
        // Normalised only now, after the signature and the time window held.
        events: (events as Omit<IssueProviderEvent, "instance">[]).map((event) => ({
          ...event,
          instance,
        })),
        ...(connectionChanges
          ? { connectionChanges: connectionChanges.map((change) => ({ ...change, instance })) }
          : {}),
        ...(sessionEvents
          ? {
              sessionEvents: (sessionEvents as SessionMirrorInboundEvent[]).map((event) => ({
                ...event,
                instance,
              })),
            }
          : {}),
      };
    },
    async poll(cursor) {
      fail("poll");
      // The cursor is the position in the event log, then in the session log and the connection log.
      const [events, sessions, connections] = (cursor ?? "").split(":").map((part) => {
        const from = part === "" ? 0 : Number(part);
        return Number.isInteger(from) && from >= 0 ? from : 0;
      });
      return {
        events: provider.log.slice(events),
        sessionEvents: provider.sessionLog.slice(sessions ?? 0),
        connectionChanges: provider.connectionLog.slice(connections ?? 0),
        cursor: [provider.log, provider.sessionLog, provider.connectionLog]
          .map((held) => held.length)
          .join(":"),
      };
    },
    async load(externalId) {
      fail("load");
      return provider.issues.get(externalId) ?? null;
    },
    async dependencies(externalId) {
      fail("dependencies");
      return provider.blockers.get(externalId) ?? [];
    },
    async projectOverview(externalId) {
      fail("projectOverview");
      return provider.overviews.get(externalId) ?? null;
    },
    async suggestRepositories(externalId, repositories) {
      fail("suggestRepositories");
      return (provider.repositorySuggestions.get(externalId) ?? []).filter(({ repository }) =>
        repositories.includes(repository),
      );
    },
    async fileFollowUps(request) {
      fail("fileFollowUps");
      const known = provider.filed.get(request.key);
      if (known) return known.issues;
      const issues = request.drafts.map((draft, index) => {
        const n = provider.filed.size * 100 + index + 1;
        const issue = { externalId: `filed-${n}`, key: `FILED-${n}`, title: draft.title };
        provider.addIssue({ ...issue, description: draft.description });
        return { externalId: issue.externalId, key: issue.key, url: null };
      });
      provider.filed.set(request.key, { request, issues });
      return issues;
    },
    async resolveActor(actor: IssueProviderActor) {
      fail("resolveActor");
      return provider.users.get(actor.id) ?? null;
    },
    async setStatus(externalId, status) {
      fail("setStatus");
      if (!provider.issues.has(externalId)) throw new Error(`No issue ${externalId}`);
      provider.statuses.push({ externalId, status });
    },
    async postSessionLink(externalId, link) {
      fail("postSessionLink");
      if (!provider.issues.has(externalId)) throw new Error(`No issue ${externalId}`);
      // The same address on the same issue replaces the earlier link.
      const existing = provider.sessionLinks.findIndex(
        (entry) => entry.externalId === externalId && entry.url === link.url,
      );
      if (existing >= 0) provider.sessionLinks.splice(existing, 1);
      provider.sessionLinks.push({ externalId, ...link });
    },
    async linkPullRequest(externalId, pull) {
      fail("linkPullRequest");
      if (!provider.issues.has(externalId)) throw new Error(`No issue ${externalId}`);
      const existing = provider.pullLinks.findIndex(
        (entry) => entry.externalId === externalId && entry.pull.url === pull.url,
      );
      if (existing >= 0) provider.pullLinks.splice(existing, 1);
      provider.pullLinks.push({ externalId, pull });
    },
    closingKeyword(issue) {
      return `Closes ${issue.key}`;
    },
    async connection() {
      return provider.connected;
    },
    async health() {
      return [
        {
          id: "fake-issues.connection",
          label: "Fake issues connection",
          ok: provider.connected.connected,
          ...(provider.connected.connected ? {} : { detail: provider.connected.reason }),
        },
      ];
    },
  };
  return provider;
}
