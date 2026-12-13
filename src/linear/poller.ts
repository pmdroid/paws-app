import { journal, journalCaught } from "../journal";
import { linearBudgetIsLow, type LinearCommand } from "../core";
import {
  issueHasItemOutside,
  openQuestionThreads,
  openStopTargets,
  persistStopJob,
  sessionHasWorkItem,
  type Db,
} from "../db";
import { CLOSED_ISSUE_EVENT, UNDELEGATED_ISSUE_EVENT } from "./administration";
import { budgetHoldMs, LinearRateLimitError, type LinearRateBudget } from "./budget";
import { LinearEntityNotFoundError } from "./graphql";
import type {
  IntakePollSource,
  IntakeSighting,
  PolledActivity,
  PolledComment,
  PolledIssue,
  PolledSession,
} from "./catchup";
import { polledCommentEvent } from "./comments";
import { activityKey, promptMetadata, sessionCreatedKey, type AcceptedLinearEvent } from "./events";
import { claimDelivery, flightsFor, isPawsStop } from "./event-dispatch";
import type { InboxStore } from "./inbox";
import type { IntakeQueue } from "./intake-queue";
import {
  lastVerifiedSessionWebhookMs,
  lastVerifiedWebhookMs,
  WEBHOOK_MISSED_CURSOR,
} from "./webhook";

/** Poll as a backstop while nothing says webhooks are failing. */
export const POLL_INTERVAL_WEBHOOK_MS = 12 * 60_000;

/** Poll while webhooks look broken. Never faster. */
export const POLL_INTERVAL_FAILING_MS = 60_000;

/** Poll while less than `LOW_BUDGET_FRACTION` of the Linear request budget is left. */
export const POLL_INTERVAL_LOW_BUDGET_MS = 5 * 60_000;

export { linearBudgetIsLow, LOW_BUDGET_FRACTION } from "../core";

/** Wall clock ahead of monotonic time by more than this is a laptop wake. */
export const WAKE_GAP_MS = 30_000;

export const CATCH_UP_CURSOR = "linear";
export const POLL_DUE_CURSOR = "linear.poll.due";
const INITIAL_LOOKBACK_MS = 60 * 60 * 1000;
const OVERLAP_MS = 5_000;
const MISSED_DELIVERY_GRACE_MS = 60_000;
const WEBHOOK_SKIP_MS = 15 * 60_000;
const EMPTY_SIGHTING: IntakeSighting = {
  sessions: [],
  issues: [],
  comments: [],
  activities: [],
  budget: null,
  caughtUp: true,
  queried: true,
};

export type PollSignals = {
  now: number;
  lastWebhookMs: number | null;
  lastSessionWebhookMs?: number | null;
  missedDeliveryMs?: number | null;
  budget?: LinearRateBudget | null;
};

/**
 * 12 minutes as a backstop, once a minute if none were verified yet or if the poll found
 * a session event newer than the last session webhook.
 * A request budget under 20% stretches it to 5 minutes until the budget resets.
 */
export function pollIntervalMs(signals: PollSignals): number {
  const interval = webhooksFailing(signals) ? POLL_INTERVAL_FAILING_MS : POLL_INTERVAL_WEBHOOK_MS;
  if (linearBudgetIsLow(signals.budget ?? null, signals.now)) {
    return Math.max(interval, POLL_INTERVAL_LOW_BUDGET_MS);
  }
  return interval;
}

function webhooksFailing(signals: PollSignals): boolean {
  if (signals.lastWebhookMs === null) return true;
  return sessionWebhooksMissing(signals.missedDeliveryMs ?? null, signals.lastSessionWebhookMs);
}

function sessionWebhooksMissing(missedMs: number | null, lastSessionMs?: number | null): boolean {
  return missedMs !== null && missedMs > (lastSessionMs ?? Number.NEGATIVE_INFINITY);
}

export function sleepGapMs(input: {
  previousWallMs: number;
  previousMonoMs: number;
  wallMs: number;
  monoMs: number;
}): number {
  return input.wallMs - input.previousWallMs - (input.monoMs - input.previousMonoMs);
}

export type Sleeper = {
  wait(ms: number): Promise<void>;
  wake(): void;
};

export type CatchUpPoller = {
  stop(): Promise<void>;
  noteWake(): void;
  pollNow(): Promise<void>;
  pollDue(): Promise<void>;
  replayUnhandled(): Promise<void>;
  budget(): LinearRateBudget | null;
  settled: Promise<void>;
};

export function createTimerSleeper(): Sleeper {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolveWait: (() => void) | null = null;
  return {
    wait(ms) {
      return new Promise((resolve) => {
        resolveWait = resolve;
        timer = setTimeout(() => {
          timer = null;
          resolveWait = null;
          resolve();
        }, ms);
        unref(timer);
      });
    },
    wake() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      const resolve = resolveWait;
      resolveWait = null;
      resolve?.();
    },
  };
}

/**
 * Intake poll. One tick asks Linear once, dedupes by id, and feeds the inbox. With an
 * intake queue, `created` and `prompted` events are only recorded and handed to its worker.
 * The first tick runs at start; later ticks wait `pollIntervalMs`. `RATELIMITED` waits
 * out the reset, then the next tick resumes. The cursor is the SQLite sync row.
 */
export function startCatchUpPoller(options: {
  source: IntakePollSource;
  store: InboxStore;
  onEvent: (event: AcceptedLinearEvent) => Promise<void | boolean> | void | boolean;
  /** Takes `created` and `prompted` events. The poller records them and wakes it. */
  intake?: IntakeQueue;
  submitCommand?: (command: LinearCommand) => Promise<void>;
  db?: Db;
  sleeper?: Sleeper;
  timer?: boolean;
  now?: () => number;
  mono?: () => number;
}): CatchUpPoller {
  const sleeper = options.sleeper ?? createTimerSleeper();
  const now = options.now ?? Date.now;
  const mono = options.mono ?? (() => performance.now());
  const control = { stopped: false };
  let wakeRequested = false;
  let active: Promise<void> | null = null;
  let pending = false;
  let latestBudget: LinearRateBudget | null = null;
  let cycleStartedMs: number | null = null;
  let sessionWebhooksBroken = false;
  const leaseOwner = `poller:${crypto.randomUUID()}`;

  function pollOnce(): Promise<void> {
    if (control.stopped) return Promise.resolve();
    if (active) {
      pending = true;
      return active;
    }
    active = Promise.resolve()
      .then(async () => {
        do {
          pending = false;
          await pollBody();
        } while (pending && !control.stopped);
      })
      .finally(() => {
        active = null;
      });
    return active;
  }

  const retryAfter = new Map<string, number>();
  let replaying: Promise<void> | null = null;
  let replayAgain = false;
  function replayUnhandled(): Promise<void> {
    if (control.stopped) return Promise.resolve();
    if (replaying) {
      replayAgain = true;
      return replaying;
    }
    replaying = (async () => {
      do {
        replayAgain = false;
        const unhandled = await options.store.listUnhandled();
        const keys = new Set(unhandled.map((event) => event.dedupeKey));
        for (const key of retryAfter.keys()) if (!keys.has(key)) retryAfter.delete(key);
        for (const event of unhandled) {
          if (control.stopped) return;
          if (options.intake?.accepts(event)) continue;
          if ((retryAfter.get(event.dedupeKey) ?? 0) > now()) continue;
          await deliverOrSkip(event);
        }
      } while (replayAgain && !control.stopped);
    })().finally(() => {
      replaying = null;
    });
    return replaying;
  }

  async function pollBody(): Promise<void> {
    await replayUnhandled();
    const saved = await options.store.getCursor(CATCH_UP_CURSOR);
    const since = saved === null ? now() - INITIAL_LOOKBACK_MS : Math.max(0, saved - OVERLAP_MS);
    cycleStartedMs ??= now();
    let sighting: IntakeSighting;
    do {
      sighting = await options.source.poll(since);
      if (sighting.budget !== null) latestBudget = sighting.budget;
      if (!sighting.queried) return;
      await record(sighting, since);
    } while (!sighting.caughtUp && !control.stopped);
    options.intake?.wake();
    if (sighting.caughtUp) {
      await options.store.setCursor(CATCH_UP_CURSOR, cycleStartedMs);
      cycleStartedMs = null;
      await rereadQuestionThreads();
    }
  }

  async function rereadQuestionThreads(): Promise<void> {
    const read = options.source.questionReplies;
    if (read === undefined || options.db === undefined) return;
    const threads = await openQuestionThreads(options.db);
    for (const thread of threads) {
      if (control.stopped) return;
      let replies: readonly PolledActivity[];
      try {
        replies = await read(thread.session_id, thread.created_at);
      } catch (error) {
        if (error instanceof LinearRateLimitError || control.stopped) throw error;
        journalCaught(error, "poller.rereadQuestionThreads.read", null);
        continue;
      }
      for (const reply of replies) {
        const event = activityEvent(reply);
        if (event !== null && (await options.store.get(event.dedupeKey)) === null)
          journal(
            `poll re-read found reply ${reply.id} in question thread ${thread.session_id} that no webhook delivered`,
          );
      }
      await record({ ...EMPTY_SIGHTING, activities: replies }, thread.created_at);
    }
  }

  async function record(sighting: IntakeSighting, since: number): Promise<void> {
    const sessionByIssue = new Map<string, string>();
    for (const activity of sighting.activities) {
      if (activity.issueId !== null && activity.sessionId !== null) {
        sessionByIssue.set(activity.issueId, activity.sessionId);
      }
    }
    const { db } = options;
    const sessionHasTask = async (sessionId: string) =>
      db !== undefined && (await sessionHasWorkItem(db, sessionId));
    const staleSessions = new Set<string>();
    for (const session of sighting.sessions) {
      if (session.stoppedAtMs) continue;
      if (
        session.stale &&
        db !== undefined &&
        !(await sessionHasWorkItem(db, session.id)) &&
        !(await issueHasItemOutside(db, session.issueId))
      ) {
        staleSessions.add(session.id);
        sessionByIssue.set(session.issueId, session.id);
      } else if (!session.endedAtMs) sessionByIssue.set(session.issueId, session.id);
    }
    const issueEvents: AcceptedLinearEvent[] = [];
    for (const issue of sighting.issues) {
      const event = await issueEvent(
        issue,
        sessionByIssue,
        options.store,
        sessionHasTask,
        staleSessions,
      );
      if (event !== null) issueEvents.push(event);
    }
    const closedEvents: AcceptedLinearEvent[] = [];
    for (const issue of sighting.issues)
      if (issue.closed && db !== undefined && (await issueHasItemOutside(db, issue.id)))
        closedEvents.push(closedIssueEvent(issue, sessionByIssue.get(issue.id) ?? null));
      else if (
        !issue.closed &&
        issue.undelegated &&
        !issue.labeled &&
        db !== undefined &&
        (await issueHasItemOutside(db, issue.id))
      )
        closedEvents.push(undelegatedIssueEvent(issue));
    const sessionEvents: (AcceptedLinearEvent | null)[] = [];
    for (const session of sighting.sessions)
      if (session.stoppedAtMs || !issueEvents.some((event) => event.sessionId === session.id))
        sessionEvents.push(
          await sessionEvent(
            session,
            since,
            options.store,
            sessionHasTask,
            staleSessions.has(session.id),
            now() - WEBHOOK_SKIP_MS,
          ),
        );
    const events = [
      ...issueEvents,
      ...closedEvents,
      ...sessionEvents,
      ...sighting.comments.map((comment) => commentEvent(comment)),
      ...sighting.activities.map((activity) => activityEvent(activity)),
    ].filter((event): event is AcceptedLinearEvent => event !== null);
    events.sort((left, right) => left.updatedAtMs - right.updatedAtMs || rank(left) - rank(right));
    for (const event of events) {
      const committed = await options.store.commit(event);
      if (committed.inserted && (await webhookMissed(event)))
        await options.store.setCursor(WEBHOOK_MISSED_CURSOR, now());
      if (!committed.inserted && committed.handled) continue;
      if (options.intake?.accepts(event)) {
        if (committed.inserted) options.intake.arrive(event);
        continue;
      }
      await deliverOrSkip(event);
    }
  }

  async function webhookMissed(event: AcceptedLinearEvent): Promise<boolean> {
    if ((await lastVerifiedWebhookMs(options.store)) === null) return false;
    const lastSessionMs = await lastVerifiedSessionWebhookMs(options.store);
    if (lastSessionMs !== null && event.updatedAtMs <= lastSessionMs) return false;
    if (event.updatedAtMs > now() - MISSED_DELIVERY_GRACE_MS) return false;
    if (event.signal === "stop") {
      return (
        event.activityId !== null &&
        event.dedupeKey === `${activityKey(event.activityId)}:stop` &&
        (await options.store.get(activityKey(event.activityId))) === null
      );
    }
    if (event.action === "created") {
      return event.sessionId !== null && event.dedupeKey === sessionCreatedKey(event.sessionId);
    }
    return (
      event.action === "prompted" &&
      event.sessionId !== null &&
      event.activityId !== null &&
      event.dedupeKey === activityKey(event.activityId) &&
      (await options.store.get(sessionCreatedKey(event.sessionId))) !== null
    );
  }

  const delivering = new Map<string, Promise<void>>();
  /** Waits for a delivery this poller already runs, so a catch-up returns after it lands. */
  async function deliverOrSkip(event: AcceptedLinearEvent): Promise<void> {
    const running = delivering.get(event.dedupeKey);
    if (running !== undefined) return await running.catch(() => undefined);
    const inFlight = flightsFor(options.store);
    if (inFlight.has(event.dedupeKey)) return;
    inFlight.add(event.dedupeKey);
    const delivery = claimAndDeliver(event).finally(() => {
      inFlight.delete(event.dedupeKey);
      delivering.delete(event.dedupeKey);
    });
    delivering.set(event.dedupeKey, delivery);
    await delivery;
  }

  async function claimAndDeliver(event: AcceptedLinearEvent): Promise<void> {
    const backOff = () => retryAfter.set(event.dedupeKey, now() + POLL_INTERVAL_FAILING_MS);
    const lease = await claimDelivery(
      options.store,
      event.dedupeKey,
      leaseOwner,
      now,
      "poller.deliverOrSkip",
      backOff,
    );
    if (lease === null) return;
    try {
      await deliver(event);
      retryAfter.delete(event.dedupeKey);
    } catch (error) {
      backOff();
      if (error instanceof LinearRateLimitError || control.stopped) throw error;
      journalCaught(error, "poller.deliverOrSkip.deliver", null);
    } finally {
      await lease.release();
    }
  }

  async function deliver(event: AcceptedLinearEvent): Promise<void> {
    let accepted: boolean | void;
    try {
      accepted = await options.onEvent(event);
    } catch (error) {
      if (!(error instanceof LinearEntityNotFoundError) || error.entity !== "AgentSession")
        throw error;
      journalCaught(error, "poller.deliver.onEvent", null);

      await options.store.markHandled(event.dedupeKey);
      return;
    }
    if (accepted !== false && event.signal === "stop") await submitStops(event);
    await options.store.markHandled(event.dedupeKey);
  }

  async function submitStops(event: AcceptedLinearEvent): Promise<void> {
    const submit = options.submitCommand;
    if (submit === undefined) return;
    const targets = await stopTargets(options.db, event.issueId, event.sessionId);
    const requestedAt = event.updatedAtMs > 0 ? event.updatedAtMs : now();
    for (const itemId of targets) {
      try {
        await submit({ type: "stop", itemId, source: "linear", requestedAt });
      } catch (error) {
        if (!isUnique(error)) throw error;
        journalCaught(error, "poller.submitStops.submit", itemId, "duplicate stop command");
      }
    }
  }

  async function tick(): Promise<number> {
    let delay = POLL_INTERVAL_FAILING_MS;
    try {
      await pollOnce();
      const lastSessionWebhookMs = await lastVerifiedSessionWebhookMs(options.store);
      const missedDeliveryMs = await options.store.getCursor(WEBHOOK_MISSED_CURSOR);
      noteSessionWebhooks(sessionWebhooksMissing(missedDeliveryMs, lastSessionWebhookMs));
      delay = Math.max(
        pollIntervalMs({
          now: now(),
          lastWebhookMs: await lastVerifiedWebhookMs(options.store),
          lastSessionWebhookMs,
          missedDeliveryMs,
          budget: latestBudget,
        }),
        budgetHoldMs(latestBudget, now()),
      );
    } catch (error) {
      if (error instanceof LinearRateLimitError) {
        latestBudget = error.budget;
        delay = Math.max(POLL_INTERVAL_FAILING_MS, error.retryAfterMs);
      }
      journalCaught(
        error,
        "poller.startCatchUpPoller.pollOnce",
        null,
        error instanceof LinearRateLimitError
          ? `rate limited; retrying in ${Math.ceil(delay / 1000)}s`
          : undefined,
      );
    }
    return delay;
  }

  function noteSessionWebhooks(broken: boolean): void {
    if (broken === sessionWebhooksBroken) return;
    sessionWebhooksBroken = broken;
    journal(
      broken
        ? "Linear session webhooks aren't arriving; Paws is polling every minute"
        : "Linear session webhooks are arriving again; Paws is back to polling every 12 minutes",
    );
  }

  async function pollDue(): Promise<void> {
    const due = await options.store.getCursor(POLL_DUE_CURSOR);
    if (control.stopped || (due !== null && now() < due)) return;
    const delay = await tick();
    if (!control.stopped) await options.store.setCursor(POLL_DUE_CURSOR, now() + delay);
  }

  const settled =
    options.timer === false
      ? Promise.resolve()
      : (async () => {
          while (!control.stopped) {
            const delay = await tick();
            if (control.stopped) return;
            if (wakeRequested) {
              wakeRequested = false;
              continue;
            }
            const previousWallMs = now();
            const previousMonoMs = mono();
            await sleeper.wait(delay);
            if (control.stopped) return;
            const gap = sleepGapMs({
              previousWallMs,
              previousMonoMs,
              wallMs: now(),
              monoMs: mono(),
            });
            if (gap > WAKE_GAP_MS || wakeRequested) wakeRequested = false;
          }
        })();

  return {
    async stop() {
      control.stopped = true;
      sleeper.wake();
      await Promise.allSettled([settled, active]);
    },
    noteWake() {
      wakeRequested = true;
      sleeper.wake();
    },
    pollNow: pollOnce,
    pollDue,
    replayUnhandled,
    budget: () => latestBudget,
    settled,
  };
}

async function sessionEvent(
  session: PolledSession,
  since: number,
  store: InboxStore,
  sessionHasTask: (sessionId: string) => Promise<boolean>,
  stale: boolean,
  webhookSinceMs: number,
): Promise<AcceptedLinearEvent | null> {
  const prior = await store.get(`issue:${session.issueId}:intake`);
  if (session.stoppedAtMs != null) {
    if (!(await store.get(`session:${session.id}:created`)) && prior?.sessionId !== session.id)
      return null;
    return inboxEvent({
      dedupeKey: `session:${session.id}:stop:${session.stoppedAtMs}`,
      action: "prompted",
      sessionId: session.id,
      issueId: session.issueId,
      body: null,
      signal: "stop",
      updatedAtMs: session.stoppedAtMs,
      payload: { kind: "stop", reason: "session" },
    });
  }
  if (stale)
    return inboxEvent({
      dedupeKey: sessionCreatedKey(session.id),
      action: "created",
      sessionId: session.id,
      issueId: session.issueId,
      body: null,
      signal: null,
      updatedAtMs: session.updatedAtMs,
      payload: { kind: "session", reason: "stale", createdAtMs: session.createdAtMs },
    });
  if (session.endedAtMs != null) return null;
  const delegatedAt = await store.getCursor(`delegated:${session.issueId}`);
  const redelegated =
    delegatedAt !== null &&
    delegatedAt > session.createdAtMs + REDELEGATION_MARGIN_MS &&
    !(await sessionHasTask(session.id));
  if (!redelegated && prior?.sessionId === session.id) return null;
  if (!redelegated && (await store.sessionWebhookSince(session.id, webhookSinceMs))) return null;
  if (!redelegated && prior === null && session.updatedAtMs < since) return null;
  return inboxEvent({
    dedupeKey: redelegated
      ? `session:${session.id}:created:${delegatedAt}`
      : `session:${session.id}:created`,
    action: "created",
    sessionId: session.id,
    issueId: session.issueId,
    body: null,
    signal: null,
    updatedAtMs: session.updatedAtMs,
    payload: { kind: "session", createdAtMs: session.createdAtMs },
  });
}

/** Queue a stop in the same shape `submitCommand` drains, without applying it here. */
export async function persistStopCommand(store: Db, command: LinearCommand): Promise<void> {
  await persistStopJob(store, command);
}

const REDELEGATION_MARGIN_MS = 60_000;

async function issueEvent(
  issue: PolledIssue,
  sessionByIssue: ReadonlyMap<string, string>,
  store: InboxStore,
  sessionHasTask: (sessionId: string) => Promise<boolean>,
  staleSessions: ReadonlySet<string>,
): Promise<AcceptedLinearEvent | null> {
  const sessionId = sessionByIssue.get(issue.id) ?? null;
  if (issue.labeled || issue.delegated) {
    const prior = await store.get(`issue:${issue.id}:intake`);
    const mode = issue.labeled && issue.delegated ? "both" : issue.labeled ? "label" : "delegate";
    const delegatedAt = await store.getCursor(`delegated:${issue.id}`);
    const redelegated =
      prior !== null &&
      sessionId !== null &&
      issue.delegated &&
      delegatedAt !== null &&
      delegatedAt > prior.updatedAtMs + REDELEGATION_MARGIN_MS &&
      !(await sessionHasTask(sessionId));
    return inboxEvent({
      dedupeKey:
        prior !== null &&
        sessionId !== null &&
        (prior.sessionId !== sessionId || staleSessions.has(sessionId))
          ? `session:${sessionId}:created`
          : redelegated
            ? `issue:${issue.id}:intake:${delegatedAt}`
            : `issue:${issue.id}:intake`,
      action: "created",
      sessionId,
      issueId: issue.id,
      body: null,
      signal: null,
      updatedAtMs: issue.updatedAtMs,
      payload: { kind: "intake", mode, identifier: issue.identifier },
    });
  }
  const prior = await store.get(`issue:${issue.id}:intake`);
  const mode = prior === null ? null : intakeMode(prior.payload);
  if (mode === null) return null;
  const reason = mode === "delegate" ? "delegate" : "label";
  return inboxEvent({
    dedupeKey: `issue:${issue.id}:un${reason}:${issue.updatedAtMs}`,
    action: "other",
    sessionId,
    issueId: issue.id,
    body: null,
    signal: "stop",
    updatedAtMs: issue.updatedAtMs,
    payload: { kind: "stop", reason },
  });
}

/** A closed issue the poll saw. Paws closes the issue's open tasks, as for the webhook. */
function closedIssueEvent(issue: PolledIssue, sessionId: string | null): AcceptedLinearEvent {
  const closed = issue.closed!;
  return inboxEvent({
    dedupeKey: `issue:${issue.id}:${CLOSED_ISSUE_EVENT}:${closed.stateType}:${closed.closedAtMs}`,
    action: "other",
    sessionId,
    issueId: issue.id,
    body: null,
    signal: null,
    updatedAtMs: issue.updatedAtMs,
    payload: {
      kind: CLOSED_ISSUE_EVENT,
      stateType: closed.stateType,
      closedAtMs: closed.closedAtMs,
      identifier: issue.identifier,
    },
  });
}

function undelegatedIssueEvent(issue: PolledIssue): AcceptedLinearEvent {
  return inboxEvent({
    dedupeKey: `issue:${issue.id}:${UNDELEGATED_ISSUE_EVENT}:${issue.updatedAtMs}`,
    action: "other",
    sessionId: null,
    issueId: issue.id,
    body: null,
    signal: null,
    updatedAtMs: issue.updatedAtMs,
    payload: { kind: UNDELEGATED_ISSUE_EVENT },
  });
}

function commentEvent(comment: PolledComment): AcceptedLinearEvent | null {
  if (!isPawsStop(comment.body)) return polledCommentEvent(comment);
  return inboxEvent({
    dedupeKey: `comment:${comment.id}`,
    action: "other",
    sessionId: null,
    issueId: comment.issueId,
    body: comment.body,
    signal: "stop",
    updatedAtMs: comment.updatedAtMs,
    payload: { kind: "stop", reason: "comment" },
  });
}

function activityEvent(activity: PolledActivity): AcceptedLinearEvent | null {
  const stop = activity.signal === "stop" || isPawsStop(activity.body);
  if (stop) {
    return inboxEvent({
      dedupeKey: `activity:${activity.id}:stop`,
      action: "prompted",
      sessionId: activity.sessionId,
      issueId: activity.issueId,
      activityId: activity.id,
      body: activity.body,
      signal: "stop",
      updatedAtMs: activity.updatedAtMs,
      payload: {
        kind: "stop",
        reason: "agent",
        actorId: activity.actorId ?? null,
        signalMetadata: activity.signalMetadata,
        activityCreatedAtMs: activity.activityCreatedAtMs ?? null,
        sourceCommentId: activity.sourceCommentId ?? null,
      },
    });
  }
  return inboxEvent({
    dedupeKey: activityKey(activity.id),
    action: "prompted",
    sessionId: activity.sessionId,
    issueId: activity.issueId,
    activityId: activity.id,
    body: activity.body,
    signal: activity.signal,
    updatedAtMs: activity.updatedAtMs,
    payload: {
      activityId: activity.id,
      actorId: activity.actorId ?? null,
      signalMetadata: activity.signalMetadata,
      activityCreatedAtMs: activity.activityCreatedAtMs ?? null,
      sessionId: activity.sessionId,
      body: activity.body,
      signal: activity.signal,
      sourceCommentId: activity.sourceCommentId ?? null,
    },
  });
}

function inboxEvent(input: {
  dedupeKey: string;
  action: AcceptedLinearEvent["action"];
  sessionId: string | null;
  issueId: string | null;
  activityId?: string | null;
  body: string | null;
  signal: string | null;
  updatedAtMs: number;
  payload: Record<string, unknown>;
}): AcceptedLinearEvent {
  return {
    dedupeKey: input.dedupeKey,
    deliveryId: null,
    source: "poll",
    action: input.action,
    sessionId: input.sessionId,
    issueId: input.issueId,
    activityId: input.activityId ?? null,
    body: input.body,
    signal: input.signal,
    updatedAtMs: input.updatedAtMs,
    payload: JSON.stringify(input.payload),
    ...promptMetadata(JSON.stringify(input.payload)),
  };
}

function intakeMode(payload: string): "label" | "delegate" | "both" | null {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (!isRecord(parsed)) return null;
    const mode = parsed["mode"];
    return mode === "label" || mode === "delegate" || mode === "both" ? mode : null;
  } catch (caughtError1) {
    journalCaught(caughtError1, "poller.intakeMode.parse", null);
    return null;
  }
}

function rank(eventRow: AcceptedLinearEvent): number {
  return eventRow.signal === "stop" ? 1 : 0;
}

async function stopTargets(
  db: Db | undefined,
  linearIssueId: string | null,
  sessionId: string | null,
): Promise<string[]> {
  if (db === undefined) return linearIssueId === null ? [] : [linearIssueId];
  const ids: string[] = [];
  try {
    ids.push(...(await openStopTargets(db, linearIssueId, sessionId)));
  } catch (caughtError2) {
    journalCaught(caughtError2, "poller.stopTargets.all", null);
    return linearIssueId === null || sessionId !== null ? [] : [linearIssueId];
  }
  if (ids.length === 0 && linearIssueId !== null && sessionId === null) ids.push(linearIssueId);
  return ids;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isUnique(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? String(error.code) : "";
  return code.includes("SQLITE_CONSTRAINT") || error.message.includes("UNIQUE constraint");
}

function unref(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    const unrefTimer = timer.unref;
    if (typeof unrefTimer === "function") unrefTimer.call(timer);
  }
}
