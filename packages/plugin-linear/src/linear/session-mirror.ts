import type {
  IssueRequestOptions,
  JsonValue,
  SessionMirror,
  SessionMirrorEvent,
  SessionMirrorInboundEvent,
} from "../../../../src/plugins/api";
import { acknowledgementBody } from "./first-reply";
import type { IntakeSighting, PolledActivity } from "./catchup";
import { linearCommentOf, linearSourceCommentId, polledCommentEvent } from "./comments";
import { isPawsStop } from "./event-dispatch";
import type { AcceptedLinearEvent } from "./events";
import { activityKey } from "./events";
import type { LinearSessionAdapter } from "./sessions";
import { stableUuid } from "./legacy-ids";
import { assignedSessionKey, startedFromPawsKey } from "./redelegation";
import type { SelectOption, SessionUrl } from "../../../../src/plugins/api";

export const LINEAR_MIRROR_DETAILS = ["quiet", "standard", "detailed"] as const;
export type LinearMirrorDetail = (typeof LINEAR_MIRROR_DETAILS)[number];

export type LinearMirrorSettings = Readonly<{
  mirror: boolean;
  mirrorQuestions?: boolean;
  detail: LinearMirrorDetail;
}>;

export const DEFAULT_LINEAR_MIRROR_SETTINGS: LinearMirrorSettings = {
  mirror: true,
  mirrorQuestions: true,
  detail: "standard",
};

export function linearMirrorSettings(config: JsonValue | undefined): LinearMirrorSettings {
  const value =
    typeof config === "object" && config !== null && !Array.isArray(config)
      ? (config as Readonly<Record<string, JsonValue>>)
      : {};
  const detail = value["updates"];
  return {
    mirror: value["session_mirror"] !== false,
    mirrorQuestions: value["mirrorQuestions"] !== false,
    detail: (LINEAR_MIRROR_DETAILS as readonly unknown[]).includes(detail)
      ? (detail as LinearMirrorDetail)
      : DEFAULT_LINEAR_MIRROR_SETTINGS.detail,
  };
}

export interface LinearMirrorState {
  get(key: string): Promise<JsonValue | null>;
  set(key: string, value: JsonValue): Promise<void>;
  delete(key: string): Promise<void>;
  mapId(kind: string, externalId: string, localId: string): Promise<void>;
  localId(kind: string, externalId: string): Promise<string | null>;
  externalId(kind: string, localId: string): Promise<string | null>;
}

export function createMemoryLinearMirrorState(): LinearMirrorState & {
  values: Map<string, JsonValue>;
} {
  const values = new Map<string, JsonValue>();
  const ids = new Map<string, string>();
  const backs = new Map<string, string>();
  return {
    values,
    async get(key) {
      return values.get(key) ?? null;
    },
    async set(key, value) {
      values.set(key, structuredClone(value));
    },
    async delete(key) {
      values.delete(key);
    },
    async mapId(kind, externalId, localId) {
      const previous = ids.get(`${kind}:${externalId}`);
      if (previous !== undefined) backs.delete(`${kind}:${previous}`);
      ids.set(`${kind}:${externalId}`, localId);
      backs.set(`${kind}:${localId}`, externalId);
    },
    async localId(kind, externalId) {
      return ids.get(`${kind}:${externalId}`) ?? null;
    },
    async externalId(kind, localId) {
      return backs.get(`${kind}:${localId}`) ?? null;
    },
  };
}

export type LinearActivityDetail = (kind: string, sourceKey: string) => LinearMirrorDetail;

const DETAIL_ORDER: readonly LinearMirrorDetail[] = ["quiet", "standard", "detailed"];

const defaultActivityDetail: LinearActivityDetail = (kind) =>
  kind === "response" || kind === "error" ? "quiet" : "standard";

export type LinearSessionMirrorOptions = {
  instance: string;
  sessions: Pick<
    LinearSessionAdapter,
    "createActivity" | "createElicitation" | "updateSession" | "createSessionOnIssue"
  >;
  state: LinearMirrorState;
  settings: (target: { itemId: string; issueExternalId: string }) => Promise<LinearMirrorSettings>;
  activityDetail?: LinearActivityDetail;
  log?: (line: string) => void;
  /* Why: Whether a comment thread belongs to a Linear agent session. Linear sends a reply there as a prompt too, so the comment is left out. */
  sessionThread?: (commentId: string) => Promise<boolean>;
  sessionUrl?: (sessionId: string, itemId?: string) => string | null;
  now?: () => number;
};

export type LinearSessionMirror = SessionMirror & {
  delegated(
    input: { linearSessionId: string; issueId: string; createdAtMs: number | null },
    options?: IssueRequestOptions,
  ): Promise<void>;
  observeDelegate(issueId: string, at: number): Promise<void>;
  clearDelegate(issueId: string, at: number): Promise<void>;
  delegationAt(issueId: string): Promise<number | null>;
  fromWebhook(event: AcceptedLinearEvent): Promise<SessionMirrorInboundEvent[]>;
  fromPoll(
    sighting: Pick<IntakeSighting, "activities" | "sessions"> &
      Partial<Pick<IntakeSighting, "comments">>,
  ): Promise<SessionMirrorInboundEvent[]>;
  addLink(issueId: string, link: SessionUrl, options?: IssueRequestOptions): Promise<void>;
  postLinkAccount(
    issueId: string,
    url: string,
    linearSessionId?: string,
    options?: IssueRequestOptions,
  ): Promise<void>;
  startSession(
    input: { sessionId: string; issueId: string },
    options?: IssueRequestOptions,
  ): Promise<{ linearSessionId: string }>;
};

const SESSION_KIND = "agent-session";
const delegatedKey = (issueId: string) => `delegated:${issueId}`;
const observedKey = (sessionId: string) => `observed-delegate:${sessionId}`;
const issueSessionKey = (issueId: string) => `issue-session:${issueId}`;
const issueStartedKey = (issueId: string) => `issue-started:${issueId}`;
const openQuestionKey = (linearSessionId: string) => `open-question:${linearSessionId}`;
const acknowledgedKey = (linearSessionId: string) => `acknowledged:${linearSessionId}`;
const answeredHereKey = (questionId: string) => `answered-in-linear:${questionId}`;

const commentEventId = (commentId: string) => `comment:${commentId}`;
const promptEventId = (activityEventId: string, sourceCommentId: string | null) =>
  sourceCommentId === null ? activityEventId : commentEventId(sourceCommentId);

/* Why: These can come while the work still waits for its VM, before the session starts. */
const BEFORE_START: readonly SessionMirrorEvent["kind"][] = ["thought", "plan", "summary"];

/* Invariant: The note an answer given in Paws leaves on the Linear session, as before the plugin. */
export const answeredInPawsNote = (name: string, answer: string): string =>
  `Answered in Paws by ${name}: ${answer}`;

/* Invariant: Linear's limit for a session summary: one line of at most 255 characters. */
function summaryLine(body: string): string | null {
  const line = body.replace(/\s+/g, " ").trim();
  if (line === "") return null;
  const chars = [...line];
  return chars.length <= 255 ? line : `${chars.slice(0, 254).join("")}…`;
}

/* Invariant: Linear select options: 1 to 8 choices of at most 80 characters each. */
function selectOptions(
  options: readonly Readonly<{ value: string; label: string }>[],
): SelectOption[] | null {
  if (options.length < 1 || options.length > 8) return null;
  const fits = (text: string) => [...text].length <= 80;
  if (!options.every((option) => fits(option.value) && fits(option.label))) return null;
  return options.map((option) => ({ label: option.label, value: option.value }));
}

/* Why: The Linear plugin's session mirror: the Paws session shown in the Linear agent session a delegation opened, and what people do there sent back to Paws. Each post has an id made from the Paws event id and is reconciled with Linear before it is made, so a restart or a redelivery never posts twice. The plugin keeps which Linear session shows which Paws session. */
export function createLinearSessionMirror(
  options: LinearSessionMirrorOptions,
): LinearSessionMirror {
  const { instance, sessions, state } = options;
  const now = options.now ?? Date.now;
  const activityDetail = options.activityDetail ?? defaultActivityDetail;

  const request = (signal: IssueRequestOptions | undefined) => ({
    reconcile: true,
    ...(signal?.signal ? { signal: signal.signal } : {}),
  });
  const activityId = (linearSessionId: string, eventId: string) =>
    stableUuid(`linear-mirror:${linearSessionId}:${eventId}`);
  const acknowledgementId = (linearSessionId: string) =>
    stableUuid(`linear-mirror:${linearSessionId}:acknowledged`);
  const linkAccountId = (linearSessionId: string) =>
    stableUuid(`linear-mirror:${linearSessionId}:link-account`);

  async function bind(
    sessionId: string,
    linearSessionId: string,
    issueId: string,
    startedAtMs: number,
  ) {
    await state.mapId(SESSION_KIND, linearSessionId, sessionId);
    await state.set(issueStartedKey(issueId), startedAtMs);
    await state.set(issueSessionKey(issueId), linearSessionId);
  }

  async function startSession(
    input: { sessionId: string; issueId: string; itemId?: string },
    signal?: IssueRequestOptions,
  ) {
    const existing = await state.externalId(SESSION_KIND, input.sessionId);
    if (existing !== null) return { linearSessionId: existing };
    const link = sessionLink(input.sessionId, input.itemId);
    const { id } = await sessions.createSessionOnIssue(
      { issueId: input.issueId, ...(link ? { externalUrls: [link] } : {}) },
      signal?.signal ? { signal: signal.signal } : undefined,
    );
    const at = now();
    await state.set(assignedSessionKey(id), at);
    await bind(input.sessionId, id, input.issueId, at);
    return { linearSessionId: id };
  }

  type ShownSession = { id: string; createdAtMs: number | null; early?: boolean };

  async function delegatedSessionFor(event: SessionMirrorEvent): Promise<ShownSession | null> {
    const bound = await state.externalId(SESSION_KIND, event.sessionId);
    if (bound !== null) return { id: bound, createdAtMs: null };
    const early = event.kind !== "session_started";
    if (early && !BEFORE_START.includes(event.kind)) return null;
    const pending = await state.get(delegatedKey(event.issue.externalId));
    if (typeof pending !== "object" || pending === null || Array.isArray(pending)) return null;
    const record = pending as Readonly<Record<string, JsonValue>>;
    const linearSessionId = record["linearSessionId"];
    if (typeof linearSessionId !== "string") return null;
    const taken = await state.localId(SESSION_KIND, linearSessionId);
    if (taken !== null && taken !== event.sessionId) return null;
    const createdAtMs = typeof record["createdAtMs"] === "number" ? record["createdAtMs"] : null;
    if (early && (createdAtMs === null || event.occurredAtMs < createdAtMs)) return null;
    await bind(
      event.sessionId,
      linearSessionId,
      event.issue.externalId,
      createdAtMs ?? event.occurredAtMs,
    );
    // Why: Keep the session ID to distinguish observed delegation from a mention or dashboard start.
    return { id: linearSessionId, createdAtMs, early };
  }

  async function linearSessionFor(
    event: SessionMirrorEvent,
    signal?: IssueRequestOptions,
  ): Promise<ShownSession | null> {
    const found = await delegatedSessionFor(event);
    if (found !== null || event.kind !== "session_started" || !event.startedInPaws) return found;
    const { sessionId, itemId, issue } = event;
    const { linearSessionId: id } = await startSession(
      { sessionId, itemId, issueId: issue.externalId },
      signal,
    );
    const at = now();
    await remember(issue.externalId, id, at);
    // Why: This issue was still delegated when the work started, so taking it away later stops this work too.
    if ((await state.get(startedFromPawsKey(issue.externalId))) === null)
      await state.set(observedKey(id), at);
    return { id, createdAtMs: null };
  }

  async function acknowledge(
    linearSessionId: string,
    createdAtMs: number | null,
    signal: IssueRequestOptions | undefined,
    link: SessionUrl | null,
  ) {
    // Invariant: Linear refuses a second activity under one id that differs from the first, and the late text depends on the time, so what the first one said is kept for every repeat. A saved text alone is from a first one that stays as a message.
    const key = acknowledgedKey(linearSessionId);
    const kept = (await state.get(key)) as string | { body: string; temporary: true } | null;
    const first =
      typeof kept === "string"
        ? { body: kept }
        : (kept ?? { body: acknowledgementBody(createdAtMs, now()), temporary: true });
    if (kept === null) await state.set(key, first);
    await sessions.createActivity(
      {
        id: acknowledgementId(linearSessionId),
        sessionId: linearSessionId,
        kind: "thought",
        body: first.body,
        ...("temporary" in first ? { ephemeral: true } : {}),
      },
      request(signal),
      link ? { sessionId: linearSessionId, addedExternalUrls: [link] } : undefined,
    );
  }

  function sessionLink(sessionId: string, itemId?: string): SessionUrl | null {
    const url = options.sessionUrl?.(sessionId, itemId) ?? null;
    return url === null ? null : { label: "Paws session", url };
  }

  function shows(level: LinearMirrorDetail, kind: string, eventId: string): boolean {
    const key = eventId.startsWith("activity:") ? eventId.slice("activity:".length) : eventId;
    return DETAIL_ORDER.indexOf(activityDetail(kind, key)) <= DETAIL_ORDER.indexOf(level);
  }

  async function deliver(event: SessionMirrorEvent, signal?: IssueRequestOptions) {
    const linear = await linearSessionFor(event, signal);
    if (linear === null) return;
    if (event.kind === "session_ended") {
      await state.delete(observedKey(linear.id));
      const key = delegatedKey(event.issue.externalId);
      const latest = await state.get(key);
      if (
        latest &&
        typeof latest === "object" &&
        "linearSessionId" in latest &&
        latest.linearSessionId === linear.id
      )
        await state.delete(key);
    }
    const settings = await options.settings({
      itemId: event.itemId,
      issueExternalId: event.issue.externalId,
    });
    const id = activityId(linear.id, event.eventId);
    if (linear.early)
      await acknowledge(
        linear.id,
        linear.createdAtMs,
        signal,
        sessionLink(event.sessionId, event.itemId),
      );
    if (!settings.mirror) {
      if (event.kind === "session_started")
        await acknowledge(
          linear.id,
          linear.createdAtMs,
          signal,
          sessionLink(event.sessionId, event.itemId),
        );
      return;
    }
    switch (event.kind) {
      case "session_started":
        await acknowledge(
          linear.id,
          linear.createdAtMs,
          signal,
          sessionLink(event.sessionId, event.itemId),
        );
        return;
      case "thought":
      case "action":
      case "response":
      case "error": {
        if (event.origin?.instance === instance) return;
        if (!shows(event.level ?? settings.detail, event.kind, event.eventId)) return;
        const session = event.pawsLinks && options.sessionUrl?.(event.sessionId, event.itemId);
        await sessions.createActivity(
          {
            id,
            sessionId: linear.id,
            kind: event.interim ? "thought" : event.kind,
            body: session
              ? event.body.replaceAll("](</dashboard/", `](<${new URL(session).origin}/dashboard/`)
              : event.body,
            ...(event.temporary && (event.kind === "thought" || event.kind === "action")
              ? { ephemeral: true }
              : {}),
          },
          request(signal),
        );
        return;
      }
      case "plan":
        if (event.steps.length === 0) return;
        await sessions.updateSession(
          {
            sessionId: linear.id,
            plan: event.steps.map((step) => ({ content: step.content, status: step.status })),
          },
          request(signal),
        );
        return;
      case "question_opened": {
        if (settings.mirrorQuestions === false) return;
        const choices = event.answerable ? selectOptions(event.options) : null;
        const listed =
          choices === null && event.options.length > 0
            ? `${event.body}\n\n${event.options.map((option) => `- ${option.label}`).join("\n")}`
            : event.body;
        await sessions.createElicitation(
          {
            id,
            sessionId: linear.id,
            questionId: event.questionId,
            body: choices === null ? listed : event.body,
            ...(choices === null ? {} : { options: choices }),
          },
          request(signal),
        );
        if (event.answerable) await state.set(openQuestionKey(linear.id), event.questionId);
        return;
      }
      case "question_answered": {
        if ((await state.get(openQuestionKey(linear.id))) === event.questionId)
          await state.delete(openQuestionKey(linear.id));
        const fromLinear = await state.get(answeredHereKey(event.questionId));
        await state.delete(answeredHereKey(event.questionId));
        if (fromLinear === event.answer) return;
        if (settings.mirrorQuestions === false) return;
        await sessions.createActivity(
          {
            id,
            sessionId: linear.id,
            kind: "response",
            body: answeredInPawsNote(event.answeredByName ?? "a workspace member", event.answer),
          },
          request(signal),
        );
        return;
      }
      case "summary": {
        const summary = summaryLine(event.body);
        if (summary !== null)
          await sessions.updateSession({ sessionId: linear.id, summary }, request(signal));
        return;
      }
      case "waiting_on_person":
        return;
      case "session_ended":
        await state.delete(openQuestionKey(linear.id));
        if (event.outcome === "cancelled")
          await sessions.createActivity(
            { id, sessionId: linear.id, kind: "response", body: "Stopped." },
            request(signal),
          );
        else if (event.outcome === "failed")
          await sessions.createActivity(
            {
              id,
              sessionId: linear.id,
              kind: "error",
              body: "The work stopped in Paws with nothing to ask. Open the Paws session for details.",
            },
            request(signal),
          );
        return;
    }
  }

  async function inbound(input: {
    eventId: string;
    linearSessionId: string | null;
    actorId: string | null;
    body: string | null;
    stop: boolean;
    occurredAtMs: number;
  }): Promise<SessionMirrorInboundEvent | null> {
    if (input.linearSessionId === null) return null;
    const sessionId = await state.localId(SESSION_KIND, input.linearSessionId);
    if (sessionId === null) return null;
    if (input.actorId === null) {
      options.log?.(`linear mirror dropped ${input.eventId}: Linear did not say who acted`);
      return null;
    }
    const base = {
      instance,
      eventId: input.eventId,
      sessionId,
      actor: { id: input.actorId },
      occurredAtMs: input.occurredAtMs,
    };
    if (input.stop) return { ...base, kind: "stop" };
    const body = input.body?.trim() ?? "";
    if (body === "") return null;
    const open = await state.get(openQuestionKey(input.linearSessionId));
    if (typeof open === "string") {
      await state.set(answeredHereKey(open), body);
      return { ...base, kind: "answer", questionId: open, body };
    }
    return { ...base, kind: "message", body };
  }

  /* Invariant: A person's comment on the issue, for the Paws session it shows. An edit is the same event, and a comment is never the answer to a question. */
  async function commented(event: AcceptedLinearEvent): Promise<SessionMirrorInboundEvent | null> {
    const comment = linearCommentOf(event);
    if (comment === null || comment.removed || comment.authorId === null) return null;
    if (comment.botActor !== null || (comment.actorType ?? "user") !== "user") return null;
    const body = comment.body.trim();
    if (body === "" || isPawsStop(body)) return null;
    const linearSessionId = await state.get(issueSessionKey(comment.issueId));
    if (typeof linearSessionId !== "string") return null;
    const sessionId = await state.localId(SESSION_KIND, linearSessionId);
    if (sessionId === null) return null;
    const startedAtMs = await state.get(issueStartedKey(comment.issueId));
    if (typeof startedAtMs === "number" && comment.createdAtMs < startedAtMs) return null;
    if (comment.parentId !== null && (await options.sessionThread?.(comment.parentId))) return null;
    return {
      instance,
      eventId: commentEventId(comment.commentId),
      sessionId,
      actor: { id: comment.authorId },
      occurredAtMs: comment.createdAtMs,
      kind: "message",
      body,
    };
  }

  function polledActivity(activity: PolledActivity) {
    return inbound({
      eventId: promptEventId(activityKey(activity.id), activity.sourceCommentId ?? null),
      linearSessionId: activity.sessionId,
      actorId: activity.actorId ?? null,
      body: activity.body,
      stop: activity.signal === "stop" || isPawsStop(activity.body),
      occurredAtMs: activity.activityCreatedAtMs ?? activity.updatedAtMs,
    });
  }

  async function currentSession(issueId: string) {
    const latest = await state.get(delegatedKey(issueId));
    if (
      !latest ||
      typeof latest !== "object" ||
      !("linearSessionId" in latest) ||
      typeof latest.linearSessionId !== "string"
    )
      return null;
    return {
      id: latest.linearSessionId,
      at:
        "createdAtMs" in latest && typeof latest.createdAtMs === "number"
          ? latest.createdAtMs
          : null,
    };
  }

  async function remember(issueId: string, linearSessionId: string, createdAtMs: number | null) {
    const previous = await currentSession(issueId);
    if (previous?.at != null && (createdAtMs === null || previous.at > createdAtMs)) return;
    await state.set(delegatedKey(issueId), { linearSessionId, createdAtMs });
  }
  return {
    deliver,
    async observeDelegate(issueId, at) {
      const session = await currentSession(issueId);
      if (!session || session.at === null || at < session.at) return;
      const key = observedKey(session.id);
      const previous = await state.get(key);
      if (typeof previous !== "number" || at > previous) await state.set(key, at);
    },
    async clearDelegate(issueId, at) {
      const session = await currentSession(issueId);
      if (!session) return;
      const key = observedKey(session.id);
      const observed = await state.get(key);
      if (typeof observed === "number" && observed <= at) await state.delete(key);
    },
    async delegationAt(issueId) {
      const session = await currentSession(issueId);
      if (!session || session.at === null) return null;
      const observed = await state.get(observedKey(session.id));
      return typeof observed === "number" && observed >= session.at ? observed : null;
    },
    async delegated(input, signal) {
      await remember(input.issueId, input.linearSessionId, input.createdAtMs);
      try {
        await acknowledge(input.linearSessionId, input.createdAtMs, signal, null);
      } catch {
        options.log?.("Linear did not acknowledge the session.");
      }
    },

    async fromWebhook(event) {
      if (event.action !== "prompted") {
        const comment = await commented(event);
        return comment === null ? [] : [comment];
      }
      const found = await inbound({
        eventId: promptEventId(event.dedupeKey, linearSourceCommentId(event)),
        linearSessionId: event.sessionId,
        actorId: event.actorId ?? null,
        body: event.body,
        stop: event.signal === "stop",
        occurredAtMs: event.activityCreatedAtMs ?? event.updatedAtMs,
      });
      return found === null ? [] : [found];
    },

    async fromPoll(sighting) {
      const found: SessionMirrorInboundEvent[] = [];
      for (const activity of sighting.activities) {
        const event = await polledActivity(activity);
        if (event !== null) found.push(event);
      }
      for (const comment of sighting.comments ?? []) {
        const polled = polledCommentEvent(comment);
        const event = polled === null ? null : await commented(polled);
        if (event !== null) found.push(event);
      }
      for (const session of sighting.sessions) {
        if (session.endedAtMs || session.stoppedAtMs || session.stale) continue;
        if ((await state.localId(SESSION_KIND, session.id)) === null)
          await remember(session.issueId, session.id, session.createdAtMs);
      }
      return found;
    },

    async addLink(issueId, link, signal) {
      const linearSessionId = await state.get(issueSessionKey(issueId));
      if (typeof linearSessionId !== "string") return;
      await sessions.updateSession(
        { sessionId: linearSessionId, addedExternalUrls: [link] },
        request(signal),
      );
    },

    async postLinkAccount(issueId, url, linearSessionId, signal) {
      const sessionId = linearSessionId ?? (await currentSession(issueId))?.id;
      if (sessionId === undefined) return;
      await sessions.createActivity(
        {
          id: linkAccountId(sessionId),
          sessionId,
          kind: "error",
          body: `Paws could not start work because your Linear account isn't linked to Paws. [Link it in Settings › Connections](${url}), then delegate the issue again.`,
        },
        request(signal),
      );
    },

    startSession,
  };
}
