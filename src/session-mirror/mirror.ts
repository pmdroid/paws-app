import {
  activeWorkspaceMemberByEmailSteps,
  addSessionMirrorProviderSteps,
  claimNextSessionMirrorEventSteps,
  claimNextSessionMirrorInboundSteps,
  commitSessionMirrorInboundSteps,
  issueStartInstanceSteps,
  itemTrackerSessionSteps,
  isCurrentWorkSteps,
  mirroredSessionItemSteps,
  mirrorStatusPlace,
  nextStatusSteps,
  onSessionMirrorEvent,
  pawsWorkInWorkspaceSteps,
  postponeSessionMirrorEventSteps,
  questionAnswererNameSteps,
  retryFailedQuestionsSteps,
  retrySessionMirrorEventSteps,
  retrySessionMirrorInboundSteps,
  sessionShownSteps,
  settleSessionMirrorEventSteps,
  startedFreshSteps,
  statusAnswerSteps,
  settleSessionMirrorInboundSteps,
  syncSessionMirrorProvidersSteps,
  lookAtStatusesSteps,
  type Db,
  type OutsideStatuses,
  type SessionMirrorEventRecord,
  type StatusPlace,
  type Steps,
  type Q,
  emitSessionMirrorEventSteps,
  type SessionMirrorInboundRecord,
} from "../db";
import { getQuestionSteps } from "../questions";
import { journal, journalCaught } from "../journal";
import { MESSAGE_FINISHED, MESSAGE_STOPPED } from "../session-controls";
import {
  isIssueSourceRateLimit,
  sessionMirrorInboundProblem,
  type IssueProviderInstance,
  type ResolvedIssueActor,
  type SessionMirror,
  type SessionMirrorEvent,
  type SessionMirrorInboundEvent,
  type SessionMirrorLevel,
  type SessionMirrorStatus,
} from "../plugins";

/* Invariant: A failing delivery to a mirror is tried this many times before Paws moves on. */
export const MAX_MIRROR_DELIVERY_ATTEMPTS = 10;

/* Invariant: A status that failed is tried this often with the newest words, while the work is open and for a day after. */
export const STATUS_RETRY_MS = 10 * 60_000;

/* Invariant: A failing act from a mirror is tried this many times before Paws stops. */
export const MAX_MIRROR_ACT_ATTEMPTS = 5;

export const MAX_MIRROR_BODY = 10_000;

const CLAIM_LEASE_MS = 2 * 60_000;
const RETRY_BASE_MS = 5_000;
const RETRY_CAP_MS = 10 * 60_000;
const DEFAULT_DELIVERY_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_MS = 5_000;

export type SessionMirrorPerson = { workspaceId: string; userId: string };

const REPLIES = {
  queued: "Paws saved your message for the agent’s next turn.",
  queued_decision:
    "Paws saved your message for the agent’s next turn. Answer the open question in Paws to continue.",
  not_member: "Only workspace members can steer this work.",
  too_long: "Your text is too long. Send up to 10,000 characters at a time.",
  finished: MESSAGE_FINISHED,
  stopped: MESSAGE_STOPPED,
  message_denied: "You can’t send messages to this work.",
  message_stale: "Paws couldn’t send your message. Check the current session in Paws.",
  question_missing: "This question isn’t part of this session. Check the current question in Paws.",
  answered: "This question was already answered.",
  closed: "This question is closed. Check the current question in Paws.",
  decision: "Answer this question in Paws to continue.",
  answer_denied: "You can’t answer this question.",
  stop_denied: "You don’t have permission to stop this work.",
  stop_stale: "This work can’t be stopped now.",
  failed: "Paws couldn’t apply your reply after five tries. Please send it again.",
} as const;

type QueuedReply = "queued" | "queued_decision";
export type SessionMirrorActOutcome =
  | { outcome: "applied"; reason?: QueuedReply }
  | {
      outcome: "refused";
      reason: Exclude<keyof typeof REPLIES, QueuedReply | "failed"> | "wrong_session";
    };

type Act = { itemId: string; person: SessionMirrorPerson; at: number };

export type SessionMirrorActs = {
  /* Why: `key` is stable for the message, so a replay sends it once. */
  message(input: Act & { body: string; key: string }): Promise<SessionMirrorActOutcome>;
  answer(input: Act & { questionId: string; body: string }): Promise<SessionMirrorActOutcome>;
  stop(input: Act): Promise<SessionMirrorActOutcome>;
};

export type SessionMirrorInstallHooks = {
  authorize?: (actor: ResolvedIssueActor) => Promise<SessionMirrorPerson | null>;
  workspaceId?: string;
};

export type SessionMirrorOptions = {
  db: Db;
  providers: readonly IssueProviderInstance[];
  acts: SessionMirrorActs;
  /* Security: What may leave Paws about a piece of work. Without it the mirror shows no status. */
  statuses?: OutsideStatuses<SessionMirrorStatus>;
  works?: boolean;
  authorize?: (actor: ResolvedIssueActor) => Promise<SessionMirrorPerson | null>;
  now?: () => number;
  owner?: string;
  deliveryTimeoutMs?: number;
  pollMs?: number;
};

const MIRROR_ACT_MARKER = ":mirror:";

/* Why: The key of a message a mirror sent in. The session page records the message under it, so the timeline line it adds names the instance and event it came from. */
function mirrorActKey(input: {
  itemId: string;
  userId: string;
  instance: string;
  eventId: string;
}): string {
  return `${input.itemId}:${input.userId}${MIRROR_ACT_MARKER}${input.instance}:${input.eventId}`;
}

function mirrorActOrigin(
  eventId: string,
  instances: readonly string[],
): { instance: string; eventId: string } | null {
  if (!eventId.startsWith("activity:")) return null;
  const at = eventId.indexOf(MIRROR_ACT_MARKER);
  if (at === -1) return null;
  const rest = eventId.slice(at + MIRROR_ACT_MARKER.length);
  for (const instance of [...instances].sort((a, b) => b.length - a.length))
    if (rest.startsWith(`${instance}:`) && rest.length > instance.length + 1)
      return { instance, eventId: rest.slice(instance.length + 1) };
  return null;
}

function eventOf(
  record: SessionMirrorEventRecord,
  context: {
    instances: readonly string[];
    answeredByName?: string | null;
    level?: SessionMirrorLevel;
    startedInPaws?: boolean;
  } = { instances: [] },
): SessionMirrorEvent {
  const payload = record.payload;
  const text = (key: string): string => {
    const value = payload[key];
    return typeof value === "string" ? value : "";
  };
  const base = {
    eventId: record.eventId,
    sessionId: record.sessionId,
    itemId: record.itemId,
    issue: { externalId: record.issueExternalId, key: record.issueKey },
    sequence: record.id,
    occurredAtMs: record.occurredAt,
    ...(context.level === undefined ? {} : { level: context.level }),
  };
  switch (record.kind) {
    case "session_started":
      return {
        ...base,
        kind: record.kind,
        ...(context.startedInPaws ? { startedInPaws: true } : {}),
      };
    case "thought":
    case "action":
    case "response":
    case "error": {
      const origin = mirrorActOrigin(record.eventId, context.instances);
      return {
        ...base,
        kind: record.kind,
        body: text("body"),
        ...(origin ? { origin } : {}),
        ...(payload["interim"] === true ? { interim: true } : {}),
        ...(payload["temporary"] === true ? { temporary: true } : {}),
        ...(payload["pawsLinks"] === true ? { pawsLinks: true } : {}),
      };
    }
    case "question_opened": {
      const options = Array.isArray(payload["options"]) ? payload["options"] : [];
      return {
        ...base,
        kind: record.kind,
        questionId: text("questionId"),
        body: text("body"),
        options: options.flatMap((option: unknown) => {
          if (typeof option === "string") return [{ value: option, label: option }];
          const { value, label } = (option ?? {}) as { value?: unknown; label?: unknown };
          return typeof value === "string"
            ? [{ value, label: typeof label === "string" ? label : value }]
            : [];
        }),
        answerable: payload["answerable"] === true,
      };
    }
    case "question_answered":
      return {
        ...base,
        kind: record.kind,
        questionId: text("questionId"),
        answer: text("answer"),
        ...(context.answeredByName === undefined ? {} : { answeredByName: context.answeredByName }),
      };
    case "session_ended":
      return {
        ...base,
        kind: record.kind,
        outcome: text("outcome") as "completed" | "merged" | "cancelled" | "failed",
      };
    default:
      throw new Error(`Paws no longer sends ${record.kind}.`);
  }
}

function retryAt(now: number, attempts: number): number {
  return now + Math.min(RETRY_BASE_MS * 2 ** attempts, RETRY_CAP_MS);
}

/* Invariant: Runs `drain` until nothing is left; a wake during a pass makes one more pass. */
function drainer(label: string, drain: () => Promise<void>, stopped: () => boolean) {
  let running: Promise<void> | null = null;
  let again = false;
  return {
    wake(): Promise<void> {
      if (running) {
        again = true;
        return running;
      }
      running = (async () => {
        for (;;) {
          again = false;
          await drain().catch((error: unknown) => journalCaught(error, label, null));
          if (!again || stopped()) break;
        }
      })().finally(() => {
        running = null;
      });
      return running;
    },
    idle: async () => {
      await running;
    },
  };
}

/* Invariant: The session mirror of issue provider plugins. Outward, a worker hands each stored session event to the mirror of the work's source, one session at a time and in order, away from the work: a mirror that fails is retried and then passed over, and the work never waits for it. Inward, it stores the verified events a mirror sends back and applies each as the same act on the Paws session page. The Paws session stays the record, and Paws stores no outside session id. */
export function createSessionMirror(options: SessionMirrorOptions) {
  const now = options.now ?? Date.now;
  const db = options.db;
  const owner = options.owner ?? `session-mirror:${crypto.randomUUID()}`;
  const works = options.works ?? true;
  const timeoutMs = options.deliveryTimeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
  const instances = new Map<string, IssueProviderInstance>();
  const hooks = new Map<string, SessionMirrorInstallHooks>();
  const knownProviders = new Set<string>();
  const knownInstances = new Set<string>();
  function add(entry: IssueProviderInstance, installHooks: SessionMirrorInstallHooks = {}) {
    instances.set(entry.instance, entry);
    hooks.set(entry.instance, installHooks);
    knownProviders.add(entry.definition.name);
    knownInstances.add(entry.instance);
  }
  for (const entry of options.providers) if (entry.sessionMirror !== undefined) add(entry);
  const authorize =
    options.authorize ??
    (async (actor: ResolvedIssueActor) => {
      const email = actor.email?.trim() ?? "";
      if (email === "") return null;
      const member = await db.run((q) => activeWorkspaceMemberByEmailSteps(q, email));
      return member === null ? null : { workspaceId: member.workspaceId, userId: member.userId };
    });
  let stopped = false;
  let started = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe: (() => void) | null = null;

  async function serves(entry: IssueProviderInstance, itemId: string): Promise<boolean> {
    const workspaceId = hooks.get(entry.instance)?.workspaceId;
    if (workspaceId === undefined) return true;
    return db.run((q) => pawsWorkInWorkspaceSteps(q, itemId, workspaceId));
  }

  async function instanceFor(
    record: Pick<SessionMirrorEventRecord, "provider" | "issueExternalId" | "itemId">,
  ): Promise<IssueProviderInstance | null> {
    const candidates: IssueProviderInstance[] = [];
    for (const entry of instances.values())
      if (entry.definition.name === record.provider && (await serves(entry, record.itemId)))
        candidates.push(entry);
    if (candidates.length <= 1) return candidates[0] ?? null;
    const instance = await db.run((q) =>
      issueStartInstanceSteps(q, {
        externalId: record.issueExternalId,
        instances: candidates.map((entry) => entry.instance),
      }),
    );
    return candidates.find((entry) => entry.instance === instance) ?? null;
  }

  async function hand(
    mirror: SessionMirror,
    event: SessionMirrorEvent,
  ): Promise<void | "not_started"> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    try {
      return await Promise.race([
        mirror.deliver(event, { signal: abort.signal }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            abort.abort();
            reject(new Error(`The mirror took longer than ${timeoutMs} ms.`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  async function deliverOne(record: SessionMirrorEventRecord): Promise<void> {
    const entry = await instanceFor(record);
    if (entry?.sessionMirror === undefined) {
      await db.transaction((q) =>
        settleSessionMirrorEventSteps(q, record.id, {
          owner,
          outcome: "skipped",
          now: now(),
          error: "No installed plugin mirrors this session.",
        }),
      );
      return;
    }
    try {
      const settings = await db.run((q) => itemTrackerSessionSteps(q, record.itemId));
      const answeredBy = record.payload["answeredBy"];
      const event = eventOf(record, {
        instances: [...instances.keys()],
        level: settings.updates,
        ...(record.kind === "session_started"
          ? { startedInPaws: await db.run((q) => startedFreshSteps(q, record.itemId)) }
          : {}),
        ...(record.kind === "question_answered" && typeof answeredBy === "string"
          ? { answeredByName: await db.run((q) => questionAnswererNameSteps(q, answeredBy)) }
          : {}),
      });
      if (event.kind === "question_opened") {
        const question = await db.run((q) => getQuestionSteps(q, event.questionId));
        if (
          !settings.mirrorQuestions ||
          question?.status !== "open" ||
          question.cancelledAt !== null ||
          question.itemId !== record.itemId
        ) {
          await db.transaction((q) =>
            settleSessionMirrorEventSteps(q, record.id, { owner, outcome: "skipped", now: now() }),
          );
          return;
        }
      }
      await hand(entry.sessionMirror, event);
      await db.transaction(function* (q) {
        const delivered = { owner, outcome: "delivered", now: now() } as const;
        const settled = yield* settleSessionMirrorEventSteps(q, record.id, delivered);
        if (settled && options.statuses && record.kind === "session_started")
          yield* sessionShownSteps(q, record, now());
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result = await db.transaction((q) =>
        retrySessionMirrorEventSteps(q, record.id, {
          owner,
          error: message,
          nextAttemptAt: retryAt(now(), record.attempts),
          maxAttempts: MAX_MIRROR_DELIVERY_ATTEMPTS,
          now: now(),
        }),
      );
      if (result === "failed")
        journal(
          `session mirror delivery failed for ${record.kind} ${record.eventId} for ${entry.instance}: ${message}`,
        );
    }
  }

  /* Invariant: Once the work is over for a day, a status that still can't be sent is given up. */
  function* laterSteps(
    q: Q,
    record: SessionMirrorEventRecord,
    failed: { error: string } | null,
  ): Steps<void> {
    const at = now() + STATUS_RETRY_MS;
    if (!(yield* isCurrentWorkSteps(q, record.itemId, now()))) {
      const outcome = failed ? "failed" : "skipped";
      yield* settleSessionMirrorEventSteps(q, record.id, { ...failed, owner, outcome, now: now() });
    } else if (failed)
      yield* retrySessionMirrorEventSteps(q, record.id, {
        ...{ ...failed, owner, nextAttemptAt: at, maxAttempts: Infinity, now: now() },
      });
    else yield* postponeSessionMirrorEventSteps(q, record.id, { owner, at });
  }

  /* Invariant: The row only says that a status is due. Its words and the admin's switch are read right before it is sent. */
  async function sendStatus(
    record: SessionMirrorEventRecord,
    statuses: OutsideStatuses<SessionMirrorStatus>,
  ): Promise<void> {
    const entry = await instanceFor(record);
    const mirror = entry?.sessionMirror;
    if (!mirror) {
      const error = "No installed plugin mirrors this session.";
      await db.transaction((q) => laterSteps(q, record, { error }));
      return;
    }
    const place = mirrorStatusPlace(record.provider);
    const found = await db.transaction(function* (q) {
      const ready = yield* nextStatusSteps(q, record.itemId, place, statuses, now());
      if (ready.next) return ready;
      if (ready.at === null)
        yield* settleSessionMirrorEventSteps(q, record.id, {
          ...{ owner, outcome: "skipped", now: now() },
        });
      else yield* postponeSessionMirrorEventSteps(q, record.id, { owner, at: ready.at });
      return null;
    });
    if (!found) return;
    const { status, ask, number } = found.next;
    const event: SessionMirrorEvent = {
      ...{ kind: "status", status, plan: ask.plan ?? [], eventId: `${record.eventId}:${number}` },
      ...{ sessionId: record.sessionId, itemId: record.itemId, sequence: record.id },
      issue: { externalId: record.issueExternalId, key: record.issueKey },
      occurredAtMs: now(),
    };
    try {
      const answer = await hand(mirror, event);
      await db.transaction(function* (q) {
        if (answer === "not_started") {
          yield* statusAnswerSteps(q, found.before, "not_sent", now());
          yield* laterSteps(q, record, null);
          return;
        }
        yield* statusAnswerSteps(q, found.before, "sent", now());
        const delivered = { owner, outcome: "delivered", now: now() } as const;
        yield* settleSessionMirrorEventSteps(q, record.id, delivered);
        /* Why: The work can have changed during the send, and the last status may have to go out once more. */
        yield* lookAtStatusesSteps(q, [record.itemId], [place], statuses, now());
      });
    } catch (error) {
      const refused = isIssueSourceRateLimit(error);
      const message = error instanceof Error ? error.message : String(error);
      await db.transaction(function* (q) {
        if (refused) yield* statusAnswerSteps(q, found.before, "not_sent", now());
        yield* laterSteps(q, record, { error: message });
      });
    }
  }

  const claimNext = (claim: { statuses?: boolean }) =>
    db.transaction((q) =>
      claimNextSessionMirrorEventSteps(q, {
        ...{ owner, now: now(), leaseMs: CLAIM_LEASE_MS, providers: [...knownProviders] },
        ...claim,
      }),
    );

  /* Why: Apart from the other events, so a status that fails or takes long never holds up a question, an answer or the end. */
  const outboundStatuses = drainer(
    "sessionMirror.status",
    async () => {
      const { statuses } = options;
      if (!statuses) return;
      for (;;) {
        const record = await claimNext({ statuses: true });
        if (record === null || stopped) return;
        await sendStatus(record, statuses);
      }
    },
    () => stopped,
  );

  const outbound = drainer(
    "sessionMirror.deliver",
    async () => {
      await db.transaction((q) =>
        retryFailedQuestionsSteps(q, now() - RETRY_CAP_MS, MAX_MIRROR_DELIVERY_ATTEMPTS, [
          ...knownProviders,
        ]),
      );
      for (;;) {
        const record = await claimNext({});
        if (record === null || stopped) return;
        await deliverOne(record);
      }
    },
    () => stopped,
  );

  async function apply(
    entry: IssueProviderInstance,
    record: SessionMirrorInboundRecord,
    itemId: string,
  ): Promise<SessionMirrorActOutcome> {
    const actor = await entry.provider.resolveActor({ id: record.actorId });
    const person = actor && (await (hooks.get(entry.instance)?.authorize ?? authorize)(actor));
    if (person === null) return { outcome: "refused", reason: "not_member" };
    const body = record.body ?? "";
    if (body.length > MAX_MIRROR_BODY) return { outcome: "refused", reason: "too_long" };
    const act = { itemId, person, at: record.occurredAtMs };
    if (record.kind === "stop") return await options.acts.stop(act);
    if (record.kind === "answer")
      return record.questionId === null
        ? { outcome: "refused", reason: "question_missing" }
        : await options.acts.answer({ ...act, questionId: record.questionId, body });
    return await options.acts.message({
      ...act,
      body,
      key: mirrorActKey({
        itemId,
        userId: person.userId,
        instance: record.instance,
        eventId: record.eventId,
      }),
    });
  }

  async function handleOne(record: SessionMirrorInboundRecord): Promise<void> {
    let itemId: string | null = null;
    function* reply(q: Q, reason: keyof typeof REPLIES) {
      if (itemId === null) return;
      yield* emitSessionMirrorEventSteps(q, {
        itemId,
        kind: "response",
        eventId:
          reason === "not_member"
            ? `act:not-member:${itemId}:${record.actorId}`
            : `act:${record.dedupeKey}`,
        payload: { body: REPLIES[reason], interim: true },
        now: now(),
      });
    }
    try {
      const entry = instances.get(record.instance);
      const item =
        entry &&
        (await db.run((q) =>
          mirroredSessionItemSteps(q, {
            sessionId: record.sessionId,
            provider: entry.definition.name,
          }),
        ));
      if (item && (await instanceFor(item)) === entry) itemId = item.itemId;
      const result: SessionMirrorActOutcome =
        entry && itemId
          ? await apply(entry, record, itemId)
          : { outcome: "refused", reason: "wrong_session" };
      if (result.outcome === "refused")
        journal(`session mirror refused ${record.kind} ${record.dedupeKey}: ${result.reason}`);
      await db.transaction(function* (q) {
        const settled = yield* settleSessionMirrorInboundSteps(q, record.dedupeKey, {
          owner,
          outcome: result.outcome,
          now: now(),
          ...(result.outcome === "refused" ? { error: result.reason } : {}),
        });
        if (settled && result.reason && result.reason !== "wrong_session")
          yield* reply(q, result.reason);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      journalCaught(error, "sessionMirror.apply", null);
      const result = await db.transaction(function* (q) {
        const status = yield* retrySessionMirrorInboundSteps(q, record.dedupeKey, {
          owner,
          error: message,
          nextAttemptAt: retryAt(now(), record.attempts),
          maxAttempts: MAX_MIRROR_ACT_ATTEMPTS,
          now: now(),
        });
        if (status === "failed") yield* reply(q, "failed");
        return status;
      });
      if (result === "failed")
        journal(
          `session mirror delivery failed for ${record.kind} ${record.dedupeKey}: ${message}`,
        );
    }
  }

  const inbound = drainer(
    "sessionMirror.apply",
    async () => {
      for (;;) {
        const record = await db.transaction((q) =>
          claimNextSessionMirrorInboundSteps(q, {
            owner,
            now: now(),
            leaseMs: CLAIM_LEASE_MS,
            instances: [...knownInstances],
          }),
        );
        if (record === null || stopped) return;
        await handleOne(record);
      }
    },
    () => stopped,
  );

  async function receive(
    instance: string,
    events: readonly SessionMirrorInboundEvent[],
  ): Promise<number> {
    if (!instances.has(instance)) {
      journal(`session mirror dropped ${events.length} event(s): ${instance} mirrors no sessions`);
      return 0;
    }
    const own = events.filter((event) => sessionMirrorInboundProblem(event, instance) === null);
    if (own.length < events.length)
      journal(
        `session mirror dropped ${events.length - own.length} malformed event(s) from ${instance}`,
      );
    const added = await db.transaction((q) =>
      commitSessionMirrorInboundSteps(
        q,
        own.map((event) => ({
          instance,
          eventId: event.eventId,
          sessionId: event.sessionId,
          kind: event.kind,
          actorId: event.actor.id,
          questionId: event.kind === "answer" ? event.questionId : null,
          body: event.kind === "stop" ? null : event.body,
          occurredAtMs: event.occurredAtMs,
        })),
        now(),
      ),
    );
    if (added.length > 0 && works && !stopped)
      inbound.wake().catch((error: unknown) => journalCaught(error, "sessionMirror.apply", null));
    return added.length;
  }

  function schedule(delayMs: number) {
    if (stopped) return;
    timer = setTimeout(() => {
      Promise.all([outbound.wake(), outboundStatuses.wake(), inbound.wake()])
        .catch((error: unknown) => journalCaught(error, "sessionMirror.poll", null))
        .finally(() => schedule(delayMs));
    }, delayMs);
    timer.unref?.();
  }

  const sync = () =>
    db.transaction((q) =>
      syncSessionMirrorProvidersSteps(
        q,
        [...instances.values()].map((entry) => entry.definition.name),
        now(),
      ),
    );

  const wakeOutbound = () => {
    for (const drain of [outbound, outboundStatuses])
      drain.wake().catch((error: unknown) => journalCaught(error, "sessionMirror.deliver", null));
  };

  function run() {
    if (!started || stopped || !works || instances.size === 0) return;
    if (unsubscribe === null) {
      unsubscribe = onSessionMirrorEvent(wakeOutbound);
      schedule(options.pollMs ?? DEFAULT_POLL_MS);
    }
    wakeOutbound();
    inbound.wake().catch((error: unknown) => journalCaught(error, "sessionMirror.apply", null));
  }

  return {
    instances: () => [...instances.keys()],
    sync,
    async register(entry: IssueProviderInstance, installHooks: SessionMirrorInstallHooks = {}) {
      if (entry.sessionMirror === undefined) return;
      add(entry, installHooks);
      await db.transaction((q) => addSessionMirrorProviderSteps(q, entry.definition.name, now()));
      run();
    },
    unregister(instance: string) {
      instances.delete(instance);
      hooks.delete(instance);
    },
    receive,
    statusPlaces: (): StatusPlace[] => [...knownProviders].map(mirrorStatusPlace),
    /* Invariant: What waits, in order, and then the statuses that are due. */
    async deliver() {
      await outbound.wake();
      await outboundStatuses.wake();
    },
    apply: () => inbound.wake(),
    async start() {
      stopped = false;
      await sync();
      started = true;
      run();
    },
    async stop() {
      stopped = true;
      started = false;
      unsubscribe?.();
      unsubscribe = null;
      if (timer) clearTimeout(timer);
      timer = null;
      await Promise.all([outbound.idle(), outboundStatuses.idle(), inbound.idle()]);
    },
  };
}
