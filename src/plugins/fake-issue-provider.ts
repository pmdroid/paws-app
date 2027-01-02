import { createHmac, timingSafeEqual } from "node:crypto";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  type IssueLifecycleEvent,
  type IssueProvider,
  type IssueProviderActor,
  type IssueConnectionChange,
  type IssueCreateRequest,
  type IssueCreateResult,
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

export const fakeIssueProviderDefinition = definePlugin({
  kind: "issue-provider",
  name: "fake-issues",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "1",
  needs: [],
});

export const FAKE_SIGNATURE_HEADER = "x-fake-signature";
export const FAKE_DELIVERY_HEADER = "x-fake-delivery";
const STALE_MS = 60_000;
const PLACES_PER_PAGE = 2;

type FakeEventInput = {
  externalId: string;
  event: IssueLifecycleEvent;
  actorId?: string | null;
  outcome?: IssueProviderEvent["outcome"];
  occurredAtMs?: number;
};

type FakeSessionEventInput = {
  sessionId: string;
  actorId: string;
  occurredAtMs?: number;
} & (
  | { kind: "message"; body: string }
  | { kind: "answer"; questionId: string; body: string }
  | { kind: "stop" }
);

const MILESTONES: ReadonlySet<SessionMirrorEventKind> = new Set([
  "session_started",
  "response",
  "error",
  "question_opened",
  "question_answered",
  "status",
  "session_ended",
]);

export type FakeSessionMirror = SessionMirror & {
  detail: "all" | "milestones";
  sessions: Map<string, string>;
  shown: Map<string, SessionMirrorEvent[]>;
  deliveries: SessionMirrorEvent[];
  failures: Error[];
  /* Invariant: Fail every call until it is false again. */
  failing: boolean;
};

export type FakeIssueProvider = IssueProvider & {
  sessionMirror: FakeSessionMirror;
  sessionLog: SessionMirrorInboundEvent[];
  recordSessionEvent(input: FakeSessionEventInput): SessionMirrorInboundEvent;
  instance: string;
  secret: string;
  issues: Map<string, IssueProviderBrief>;
  blockers: Map<string, IssueDependency[]>;
  overviews: Map<string, string>;
  repositorySuggestions: Map<string, { repository: string; confidence: number }[]>;
  users: Map<string, ResolvedIssueActor>;
  statuses: { externalId: string; status: IssueProviderStatus }[];
  sessionLinks: { externalId: string; url: string; title: string }[];
  pullLinks: { externalId: string; pull: IssuePullRequestLink }[];
  createRequests: IssueCreateRequest[];
  /* Why: The issues that it made, by the id of the request. */
  createdIssues: Map<string, Extract<IssueCreateResult, { kind: "created" }>>;
  /* Why: Where a new issue can go. One with a place can be loaded afterwards. */
  newIssuePlaces: { id: string; name: string }[];
  /* Why: Runs after an issue is made. An error here is an answer that gets lost. */
  afterCreate: (() => Promise<void> | void) | null;
  log: IssueProviderEvent[];
  connected: { connected: true } | { connected: false; reason: string };
  failures: Map<keyof IssueProvider, Error[]>;
  addIssue(
    issue: { externalId: string; key: string; title: string; description?: string } & Pick<
      IssueProviderBrief,
      "team" | "project" | "labels" | "projectLead"
    >,
  ): void;
  connectionLog: IssueConnectionChange[];
  recordConnectionChange(
    change: IssueConnectionChange["change"],
    details?: { externalId?: string; occurredAtMs?: number },
  ): IssueConnectionChange;
  /* Why: Record an event in the source, as a person acting there would. */
  record(input: FakeEventInput): IssueProviderEvent;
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
      // Invariant: Delivery is at least once: the same event id shows once.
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
    users: new Map(),
    statuses: [],
    sessionLinks: [],
    pullLinks: [],
    createRequests: [],
    createdIssues: new Map(),
    newIssuePlaces: [{ id: "place-1", name: "Place 1" }],
    afterCreate: null,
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
    async places(cursor) {
      fail("places");
      const from = Number(cursor ?? 0);
      const next = from + PLACES_PER_PAGE;
      return {
        items: provider.newIssuePlaces.slice(from, next),
        next: next < provider.newIssuePlaces.length ? String(next) : null,
      };
    },
    async create(request) {
      provider.createRequests.push(request);
      fail("create");
      const made = provider.createdIssues.get(request.id);
      if (made) return made;
      if (request.checkSince !== undefined) return { kind: "missing" };
      const { place, sourceId, title, body } = request;
      if (sourceId !== undefined && !provider.issues.has(sourceId))
        return { kind: "refused", reason: "The original issue is gone." };
      const team = provider.newIssuePlaces.find(({ id }) => id === place);
      if (place !== undefined && !team)
        return { kind: "refused", reason: "The place for the new issue is gone." };
      const key = `FAKE-NEW-${provider.createdIssues.size + 1}`;
      const issue = {
        kind: "created",
        externalId: `new-${request.id}`,
        key,
        url: `https://issues.example.test/${key}`,
        ...(team ? { team } : {}),
      } as const;
      if (team)
        provider.addIssue({ externalId: issue.externalId, key, title, description: body, team });
      provider.createdIssues.set(request.id, issue);
      await provider.afterCreate?.();
      return issue;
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
