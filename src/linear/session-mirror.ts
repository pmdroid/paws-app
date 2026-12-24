import { journal, journalCaught } from "../journal";
import type {
  IssueRequestOptions,
  JsonValue,
  SessionMirror,
  SessionMirrorEvent,
  SessionMirrorInboundEvent,
} from "../plugins";
import { acknowledgementBody } from "./acknowledge";
import type { IntakeSighting, PolledActivity } from "./catchup";
import { linearCommentOf, linearSourceCommentId, polledCommentEvent } from "./comments";
import { isPawsStop } from "./event-dispatch";
import type { AcceptedLinearEvent } from "./events";
import { activityKey } from "./events";
import type { LinearSessionAdapter } from "./sessions";
import { stableUuid } from "./sub-issues";
import type { SelectOption, SessionUrl } from "./types";

/** How much of a session the Linear agent session shows. */
export const LINEAR_MIRROR_DETAILS = ["quiet", "standard", "detailed"] as const;
export type LinearMirrorDetail = (typeof LINEAR_MIRROR_DETAILS)[number];

/** The Linear plugin's settings for one workspace. */
export type LinearMirrorSettings = Readonly<{
  /** Off: the issue shows status changes and links only, and the agent session shows no work. */
  mirror: boolean;
  /** "Linear updates": Quiet, Standard or Detailed. */
  detail: LinearMirrorDetail;
}>;

/** The settings the plugin keeps when a workspace saved none: the mirror on, Standard updates. */
export const DEFAULT_LINEAR_MIRROR_SETTINGS: LinearMirrorSettings = {
  mirror: true,
  detail: "standard",
};

/** Read saved plugin settings, keeping the default for anything missing or malformed. */
export function linearMirrorSettings(config: JsonValue | undefined): LinearMirrorSettings {
  const value =
    typeof config === "object" && config !== null && !Array.isArray(config)
      ? (config as Readonly<Record<string, JsonValue>>)
      : {};
  const detail = value["session_detail"];
  return {
    mirror: value["session_mirror"] !== false,
    detail: (LINEAR_MIRROR_DETAILS as readonly unknown[]).includes(detail)
      ? (detail as LinearMirrorDetail)
      : DEFAULT_LINEAR_MIRROR_SETTINGS.detail,
  };
}

/**
 * The storage the plugin keeps, survives restarts and shares with no other install. It has the
 * shape of a source plugin's own storage area, so an install's area can be handed in as it is.
 */
export interface LinearMirrorState {
  get(key: string): Promise<JsonValue | null>;
  set(key: string, value: JsonValue): Promise<void>;
  delete(key: string): Promise<void>;
  mapId(kind: string, externalId: string, localId: string): Promise<void>;
  localId(kind: string, externalId: string): Promise<string | null>;
  externalId(kind: string, localId: string): Promise<string | null>;
}

/** Plugin storage held in memory, for tests and a process that keeps nothing between runs. */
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

/** Which session entries each "Linear updates" level shows. */
export type LinearActivityDetail = (kind: string, sourceKey: string) => LinearMirrorDetail;

const DETAIL_ORDER: readonly LinearMirrorDetail[] = ["quiet", "standard", "detailed"];

/** Responses and errors show at every level; thoughts and actions from Standard up. */
const defaultActivityDetail: LinearActivityDetail = (kind) =>
  kind === "response" || kind === "error" ? "quiet" : "standard";

export type LinearSessionMirrorOptions = {
  /** The install's instance name. */
  instance: string;
  sessions: Pick<
    LinearSessionAdapter,
    "createActivity" | "createElicitation" | "updateSession" | "createSessionOnIssue"
  >;
  state: LinearMirrorState;
  /** The workspace's settings for this work. An event that carries a level wins over `detail`. */
  settings: (target: { itemId: string; issueExternalId: string }) => Promise<LinearMirrorSettings>;
  /**
   * Which level shows a session entry. Paws decides it from the entry's kind and the key it was
   * recorded under, as the Linear session shows it today.
   */
  activityDetail?: LinearActivityDetail;
  /** Whether questions show in the Linear session. Off, they are asked and answered in Paws only. */
  mirrorQuestions?: () => Promise<boolean>;
  /**
   * Whether a comment thread belongs to a Linear agent session. Linear sends a reply there as a
   * prompt too, so the comment is left out.
   */
  sessionThread?: (commentId: string) => Promise<boolean>;
  /** The Paws session page, linked from the Linear session. */
  sessionUrl?: (sessionId: string, itemId?: string) => string | null;
  now?: () => number;
};

export type LinearSessionMirror = SessionMirror & {
  /**
   * A delegation opened a Linear agent session on the issue. The next Paws session that starts
   * on the issue is shown there. Posts the first acknowledgement at once, as Linear expects one
   * within ten seconds; the same post on `session_started` then finds it and adds nothing.
   */
  delegated(
    input: { linearSessionId: string; issueId: string; createdAtMs: number | null },
    options?: IssueRequestOptions,
  ): Promise<void>;
  /** What a person did in a mirrored Linear session, from a verified webhook delivery. */
  fromWebhook(event: AcceptedLinearEvent): Promise<SessionMirrorInboundEvent[]>;
  /** What a person did in mirrored Linear sessions, from the catch-up read. */
  fromPoll(
    sighting: Pick<IntakeSighting, "activities" | "sessions"> &
      Partial<Pick<IntakeSighting, "comments">>,
  ): Promise<SessionMirrorInboundEvent[]>;
  /** Add a link to the issue's mirrored Linear session, such as its pull request. */
  addLink(issueId: string, link: SessionUrl, options?: IssueRequestOptions): Promise<void>;
  /**
   * The plugin's "Start Linear session" action: open a Linear agent session on the issue for a
   * Paws session that has none, and show the Paws session there from then on.
   */
  startSession(
    input: { sessionId: string; issueId: string },
    options?: IssueRequestOptions,
  ): Promise<{ linearSessionId: string }>;
};

/** Plugin storage kinds and keys. */
const SESSION_KIND = "agent-session";
const delegatedKey = (issueId: string) => `delegated:${issueId}`;
const issueSessionKey = (issueId: string) => `issue-session:${issueId}`;
const issueStartedKey = (issueId: string) => `issue-started:${issueId}`;
const openQuestionKey = (linearSessionId: string) => `open-question:${linearSessionId}`;
const answeredHereKey = (questionId: string) => `answered-in-linear:${questionId}`;

/** Linear sends one text as a comment and as the prompt made from it, so both are one event. */
const commentEventId = (commentId: string) => `comment:${commentId}`;
const promptEventId = (activityEventId: string, sourceCommentId: string | null) =>
  sourceCommentId === null ? activityEventId : commentEventId(sourceCommentId);

/** The note an answer given in Paws leaves on the Linear session, as before the plugin. */
export const answeredInPawsNote = (name: string, answer: string): string =>
  `Answered in Paws by ${name}: ${answer}`;

/** Linear's limit for a session summary: one line of at most 255 characters. */
function summaryLine(body: string): string | null {
  const line = body.replace(/\s+/g, " ").trim();
  if (line === "") return null;
  const chars = [...line];
  return chars.length <= 255 ? line : `${chars.slice(0, 254).join("")}…`;
}

/** Linear select options: 1 to 8 choices of at most 80 characters each. */
function selectOptions(
  options: readonly Readonly<{ value: string; label: string }>[],
): SelectOption[] | null {
  if (options.length < 1 || options.length > 8) return null;
  const fits = (text: string) => [...text].length <= 80;
  if (!options.every((option) => fits(option.value) && fits(option.label))) return null;
  return options.map((option) => ({ label: option.label, value: option.value }));
}

/**
 * The Linear plugin's session mirror: the Paws session shown in the Linear agent session a
 * delegation opened, and what people do there sent back to Paws. Each post has an id made from
 * the Paws event id and is reconciled with Linear before it is made, so a restart or a
 * redelivery never posts twice. The plugin keeps which Linear session shows which Paws session.
 */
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

  /** The Linear session that shows this Paws session, binding a pending delegation on first use. */
  async function linearSessionFor(event: SessionMirrorEvent): Promise<{
    id: string;
    createdAtMs: number | null;
  } | null> {
    const bound = await state.externalId(SESSION_KIND, event.sessionId);
    if (bound !== null) return { id: bound, createdAtMs: null };
    // A session the plugin has not seen start yet has nothing to show but its start.
    if (event.kind !== "session_started") return null;
    const pending = await state.get(delegatedKey(event.issue.externalId));
    if (typeof pending !== "object" || pending === null || Array.isArray(pending)) return null;
    const record = pending as Readonly<Record<string, JsonValue>>;
    const linearSessionId = record["linearSessionId"];
    if (typeof linearSessionId !== "string") return null;
    // A Linear session shows one Paws session; a later Paws session needs a new delegation.
    const taken = await state.localId(SESSION_KIND, linearSessionId);
    if (taken !== null && taken !== event.sessionId) return null;
    const createdAtMs = typeof record["createdAtMs"] === "number" ? record["createdAtMs"] : null;
    await bind(
      event.sessionId,
      linearSessionId,
      event.issue.externalId,
      createdAtMs ?? event.occurredAtMs,
    );
    await state.delete(delegatedKey(event.issue.externalId));
    return { id: linearSessionId, createdAtMs };
  }

  async function acknowledge(
    linearSessionId: string,
    createdAtMs: number | null,
    signal: IssueRequestOptions | undefined,
    link: SessionUrl | null,
  ) {
    await sessions.createActivity(
      {
        id: acknowledgementId(linearSessionId),
        sessionId: linearSessionId,
        kind: "thought",
        body: acknowledgementBody(createdAtMs, now()),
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
    const linear = await linearSessionFor(event);
    if (linear === null) return;
    const settings = await options.settings({
      itemId: event.itemId,
      issueExternalId: event.issue.externalId,
    });
    const id = activityId(linear.id, event.eventId);
    if (!settings.mirror) {
      // Switched off: the delegation still gets its answer, and one pointer to Paws.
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
      case "error":
        // What a person did in this Linear session already shows there.
        if (event.origin?.instance === instance) return;
        if (!shows(event.level ?? settings.detail, event.kind, event.eventId)) return;
        await sessions.createActivity(
          {
            id,
            sessionId: linear.id,
            // Linear completes a session at its response.
            kind: event.interim ? "thought" : event.kind,
            body: event.body,
          },
          request(signal),
        );
        return;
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
        if (options.mirrorQuestions && !(await options.mirrorQuestions())) return;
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
        // Answered in this Linear session: Linear shows the answer already.
        if (fromLinear === event.answer) return;
        if (options.mirrorQuestions && !(await options.mirrorQuestions())) return;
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
        // The question that made the work wait is the elicitation Linear shows.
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

  /** One prompt or stop from a Linear session, as Paws takes it. */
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
      journal(`linear mirror dropped ${input.eventId}: Linear did not say who acted`);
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

  /**
   * A person's comment on the issue, for the Paws session it shows. An edit is the same event, and
   * a comment is never the answer to a question.
   */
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
      stop: activity.signal === "stop",
      occurredAtMs: activity.activityCreatedAtMs ?? activity.updatedAtMs,
    });
  }

  return {
    deliver,

    async delegated(input, signal) {
      await state.set(delegatedKey(input.issueId), {
        linearSessionId: input.linearSessionId,
        createdAtMs: input.createdAtMs,
      });
      try {
        await acknowledge(input.linearSessionId, input.createdAtMs, signal, null);
      } catch (error) {
        // `session_started` posts the same acknowledgement again.
        journalCaught(error, "linearMirror.acknowledge", null);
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
        // A delegation the webhook missed: the next Paws session on the issue shows there.
        if ((await state.localId(SESSION_KIND, session.id)) === null)
          await state.set(delegatedKey(session.issueId), {
            linearSessionId: session.id,
            createdAtMs: session.createdAtMs,
          });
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

    async startSession(input, signal) {
      const existing = await state.externalId(SESSION_KIND, input.sessionId);
      if (existing !== null) return { linearSessionId: existing };
      const link = sessionLink(input.sessionId);
      const created = await sessions.createSessionOnIssue(
        { issueId: input.issueId, ...(link ? { externalUrls: [link] } : {}) },
        signal?.signal ? { signal: signal.signal } : undefined,
      );
      await bind(input.sessionId, created.id, input.issueId, now());
      return { linearSessionId: created.id };
    },
  };
}
