import { randomUUID } from "node:crypto";
import { idleBackstopMs, LINEAR_INTAKE_RETRY_MS, listenForNotify, type Db } from "../db";
import { linearCommentOf } from "./comments";
import { journal, journalCaught } from "../journal";
import { defaultRecorder, type MetricsRecorder } from "../metrics";
import { acknowledgeNewSession } from "./acknowledge";
import type { TrackerAdapter, TrackerRequestOptions } from "./adapter";
import { linearCaller, linearItem, LinearRateLimitError, type LinearLedger } from "./budget";
import type { AcceptedLinearEvent } from "./events";
import { LinearForeignInstallationError } from "./access";
import { LinearEntityNotFoundError } from "./graphql";
import type { InboxStore, QueuedLinearEvent } from "./inbox";

/** Intakes that run at once. The rest wait in `inbox_event`, oldest first. */
export const INTAKE_CONCURRENCY = 6;

export const INTAKE_DEADLINE_MS = 45_000;

export const INTAKE_LEASE_MS = 2 * 60_000;

export const INTAKE_POLL_MS = 1_000;

export function intakePollMs(store: Db): number {
  return idleBackstopMs(store, INTAKE_POLL_MS);
}

export function wakeIntakeOnInsert(
  store: Db,
  queue: IntakeQueue,
  also?: () => void,
): () => Promise<void> {
  const wake = () => {
    queue.wake();
    also?.();
  };
  return listenForNotify(store, "paws_inbox_ready", wake, "linear.intake", wake);
}

export const INTAKE_RETRY_MS = LINEAR_INTAKE_RETRY_MS;

/** Wait before retrying an event that has failed `attempts` times. */
export function intakeRetryMs(attempts: number): number {
  const index = Math.min(Math.max(attempts, 1), INTAKE_RETRY_MS.length) - 1;
  return INTAKE_RETRY_MS[index]!;
}

/** `created` and `prompted` events go through the intake queue. Stops stay immediate. */
export function isQueuedIntake(event: AcceptedLinearEvent): boolean {
  return (event.action === "created" || event.action === "prompted") && event.signal !== "stop";
}

export type IntakeQueue = {
  accepts(event: AcceptedLinearEvent): boolean;
  /** A newly recorded event: post the first activity now, then let the worker take it. */
  arrive(event: AcceptedLinearEvent): void;
  wake(): void;
  /** Resolves when no arrival or intake is running. */
  idle(): Promise<void>;
  stop(): Promise<void>;
};

/**
 * One worker over the durable inbox. Runs up to `concurrency` intakes at once, oldest first,
 * and keeps each session's events in order. A failed event waits out its own retry schedule
 * (`intakeRetryMs`) without blocking the others. The worker starts an intake only while the
 * shared Linear ledger admits it, and pauses the whole queue during a rate-limit hold.
 */
export function createIntakeQueue(options: {
  store: InboxStore;
  arrive: (event: AcceptedLinearEvent) => Promise<void | boolean>;
  deliver: (
    event: AcceptedLinearEvent,
    attempts: number,
    signal: AbortSignal,
  ) => Promise<void | boolean>;
  acknowledge?: (event: AcceptedLinearEvent, signal: AbortSignal) => Promise<void | boolean>;
  sessionFinished?: (sessionId: string) => Promise<boolean>;
  ledger?: LinearLedger;
  concurrency?: number;
  deadline?: (ms: number) => AbortSignal;
  metrics?: MetricsRecorder;
  owner?: string;
  leaseMs?: number;
  pollMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}): IntakeQueue {
  const store = options.store;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.error(line));
  const concurrency = options.concurrency ?? INTAKE_CONCURRENCY;
  const owner = options.owner ?? `paws:${randomUUID()}`;
  const leaseMs = options.leaseMs ?? INTAKE_LEASE_MS;
  const pollMs = options.pollMs ?? INTAKE_POLL_MS;
  const deadline = options.deadline ?? ((ms: number) => AbortSignal.timeout(ms));
  const metrics = options.metrics ?? defaultRecorder;
  const arrivals = new Set<Promise<void>>();
  const finishing = new Set<string>();
  const finish = (dedupeKey: string) => {
    finishing.add(dedupeKey);
    return store;
  };
  const intakes = new Set<Promise<void>>();
  let pausedUntil = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let pumping: Promise<void> | null = null;
  let pumpAgain = false;

  const lease = () => ({ owner, now: now(), leaseMs });

  const arm = (delayMs: number) => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(
      () => {
        timer = null;
        pump();
      },
      Math.max(0, delayMs),
    );
    timer.unref?.();
  };

  const held = (dedupeKey: string, work: () => Promise<void>, into: Set<Promise<void>>) => {
    let released = false;
    const renewal = setInterval(() => {
      void guarded("intake-queue.createIntakeQueue.renew", async () => {
        if (!(await store.renew(dedupeKey, lease())) && !released && !finishing.has(dedupeKey))
          log(`linear intake ${dedupeKey} lost its lease to another instance`);
      });
    }, leaseMs / 4);
    renewal.unref?.();
    const release = async () => {
      released = true;
      clearInterval(renewal);
      finishing.delete(dedupeKey);
      into.delete(running);
      await guarded("intake-queue.createIntakeQueue.release", async () => {
        await store.release(dedupeKey, owner);
        pump();
      });
    };
    const running: Promise<void> = work().then(release, async (error: unknown) => {
      await release();
      throw error;
    });
    into.add(running);
  };

  const pump = () => {
    if (pumping !== null) {
      pumpAgain = true;
      return;
    }
    pumping = guarded("intake-queue.createIntakeQueue.pump", drain).finally(() => {
      pumping = null;
      if (!pumpAgain) return;
      pumpAgain = false;
      pump();
    });
  };

  const drain = async () => {
    if (stopped) return;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const at = now();
    if (pausedUntil > at) return arm(pausedUntil - at);
    for (;;) {
      const acknowledge = intakes.size >= concurrency ? options.acknowledge : undefined;
      if (intakes.size >= concurrency && (!acknowledge || arrivals.size >= concurrency)) break;
      const queued = await store.claimNext(
        { owner, now: at, leaseMs },
        acknowledge ? true : undefined,
      );
      if (queued === null) break;
      const hold = options.ledger?.admit("intake", "normal") ?? null;
      if (hold !== null) {
        await store.release(queued.event.dedupeKey, owner);
        pausedUntil = at + hold.retryAfterMs;
        return arm(hold.retryAfterMs);
      }
      start(queued, acknowledge);
    }
    arm(pollMs);
  };

  const start = (queued: QueuedLinearEvent, acknowledge?: typeof options.acknowledge) => {
    const event = queued.event;
    held(
      event.dedupeKey,
      async () => {
        const started = now();
        let outcome = "handled";
        try {
          if (
            queued.nextAttemptAt !== null &&
            event.sessionId !== null &&
            (await options.sessionFinished?.(event.sessionId))
          ) {
            await finish(event.dedupeKey).markHandled(event.dedupeKey);
            return;
          }
          const duplicate = await store.duplicateOf(event.dedupeKey);
          if (duplicate !== null) {
            outcome = "coalesced";
            journal(
              `merged duplicate ${event.source} ${event.action} for session ${event.sessionId ?? "unknown"} into ${duplicate}`,
            );
            await store.markHandled(event.dedupeKey);
            return;
          }
          const newer =
            event.action === "prompted"
              ? await store.newerDuplicatePrompt(
                  event.dedupeKey,
                  event.activityCreatedAtMs ?? event.updatedAtMs,
                )
              : null;
          if (newer !== null) {
            outcome = "coalesced";
            journal(`linear intake ${event.dedupeKey} coalesced into ${newer}`);
            await finish(event.dedupeKey).markHandled(event.dedupeKey);
            return;
          }
          const signal = deadline(INTAKE_DEADLINE_MS);
          const current = (await store.get(event.dedupeKey)) ?? event;
          const accepted = await untilAborted(
            signal,
            acknowledge
              ? acknowledge(current, signal)
              : options.deliver(current, queued.attempts, signal),
          );
          if (!acknowledge || accepted === false)
            await finish(event.dedupeKey).markHandled(event.dedupeKey);
        } catch (error) {
          outcome = "failed";
          journalCaught(error, "intake-queue.createIntakeQueue.deliver", null);
          if (stopped) return;
          if (error instanceof LinearEntityNotFoundError && error.entity === "AgentSession") {
            log(`linear session ${event.sessionId ?? "unknown"} no longer exists; skipped`);
            await finish(event.dedupeKey).markHandled(event.dedupeKey);
            return;
          }
          if (error instanceof LinearForeignInstallationError) {
            log(
              `linear session ${event.sessionId ?? "unknown"} belongs to another installation; skipped`,
            );
            await finish(event.dedupeKey).markHandled(event.dedupeKey);
            return;
          }
          const at = now();
          const message = error instanceof Error ? error.message : "intake failed";
          if (error instanceof LinearRateLimitError) {
            pausedUntil = Math.max(pausedUntil, at + error.retryAfterMs);
            await finish(event.dedupeKey).markFailed(event.dedupeKey, {
              error: message,
              nextAttemptAt: at + Math.max(error.retryAfterMs, INTAKE_RETRY_MS[0]),
              counted: false,
            });
            return;
          }
          const attempts = queued.attempts + 1;
          const waitMs = intakeRetryMs(attempts);
          await finish(event.dedupeKey).markFailed(event.dedupeKey, {
            error: message,
            nextAttemptAt: at + waitMs,
            counted: true,
          });
          log(
            `linear intake ${event.dedupeKey} failed (attempt ${attempts}), retrying in ${Math.round(waitMs / 1000)}s: ${message}`,
          );
        } finally {
          metrics.recordDuration("intake.duration", { outcome }, now() - started);
        }
      },
      acknowledge ? arrivals : intakes,
    );
  };

  const idle = async () => {
    for (;;) {
      const busy = [...arrivals, ...intakes, ...(pumping === null ? [] : [pumping])];
      if (busy.length === 0) return;
      await Promise.allSettled(busy);
    }
  };

  return {
    accepts: isQueuedIntake,
    arrive(event) {
      if (stopped) return;
      const claiming: Promise<void> = guarded("intake-queue.arrive.claim", async () => {
        if ((await store.claim(event.dedupeKey, lease())) === null) return;
        held(
          event.dedupeKey,
          () =>
            options
              .arrive(event)
              .then(async (accepted) => {
                if (accepted === false) await finish(event.dedupeKey).markHandled(event.dedupeKey);
              })
              .catch((error: unknown) => {
                journalCaught(error, "intake-queue.arrive.then", null);
                const message = error instanceof Error ? error.message : "first activity failed";
                log(`linear first activity for ${event.dedupeKey} failed: ${message}`);
              }),
          arrivals,
        );
      }).finally(() => arrivals.delete(claiming));
      arrivals.add(claiming);
    },
    wake: pump,
    idle,
    async stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      await idle();
    },
  };
}

export type LinearEventDelivery = ((event: AcceptedLinearEvent) => Promise<void | boolean>) & {
  close(): Promise<void>;
};

/**
 * Delivery of accepted Linear events (`onEvent`) plus the intake queue over the same inbox.
 * `onEvent` runs an event end to end now. The queue posts the first activity on arrival and
 * leaves the rest of intake to its worker.
 */
export function createLinearIntake(options: {
  store: InboxStore;
  tracker: TrackerAdapter | null;
  followUp?: (
    event: AcceptedLinearEvent,
    tracker: TrackerAdapter | null,
    enriched?: true,
  ) => Promise<void | boolean>;
  cancelWebhookIntake?: (sessionId: string) => Promise<void>;
  beforeAcknowledgement?: (
    event: AcceptedLinearEvent,
    request?: TrackerRequestOptions,
  ) => Promise<boolean>;
  beforeEvent?: (
    event: AcceptedLinearEvent,
    request?: TrackerRequestOptions,
    enrich?: true,
  ) => Promise<boolean>;
  progressReporter?: (event: AcceptedLinearEvent) => TrackerAdapter["postProgress"];
  /** True when another path owns the event, so this one leaves it alone. */
  ownedElsewhere?: (event: AcceptedLinearEvent) => Promise<boolean>;
  /** The session already has an item in flight, so a failed follow-up retries quietly. */
  sessionBusy?: (sessionId: string) => Promise<boolean>;
  sessionFinished?: (sessionId: string) => Promise<boolean>;
  signal: AbortSignal;
  ledger?: LinearLedger;
  concurrency?: number;
  deadline?: (ms: number) => AbortSignal;
  owner?: string;
  pollMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}): { onEvent: LinearEventDelivery; queue: IntakeQueue } {
  const { tracker, followUp, beforeEvent, progressReporter } = options;
  const inflight = new Map<string, Promise<void | boolean>>();
  const acknowledged = new Set<string>();
  const arrived = new Set<string>();
  let closed = false;

  const run = (
    event: AcceptedLinearEvent,
    mode: { phase: "all" | "arrive" | "intake"; attempts: number; deadline?: AbortSignal },
  ) => {
    const signal =
      mode.deadline === undefined
        ? options.signal
        : AbortSignal.any([options.signal, mode.deadline]);
    if (closed) return Promise.reject(new Error("Linear event delivery is shutting down"));
    const key = mode.phase === "arrive" ? `arrive:${event.dedupeKey}` : event.dedupeKey;
    const existing = inflight.get(key);
    if (existing !== undefined) return existing;
    const early =
      options.beforeAcknowledgement && event.action === "created" && event.signal !== "stop";
    const checked = mode.phase === "intake" && mode.attempts === 0 && arrived.has(event.dedupeKey);
    if (mode.phase === "intake") arrived.delete(event.dedupeKey);
    const request = checked ? undefined : initialActivityRequest(event, signal);
    const reportProgress = progressReporter?.(event);
    const identifier = eventIssueIdentifier(event);
    const forIssue = <T>(task: () => T): T => (identifier ? linearItem(identifier, task) : task());
    const task = forIssue(() =>
      linearCaller("events", async () => {
        signal.throwIfAborted();
        if (options.ownedElsewhere !== undefined && (await options.ownedElsewhere(event)))
          return false;
        if (mode.phase !== "arrive" && linearCommentOf(event) !== null)
          return followUp?.(event, tracker);
        if (!early && !checked && beforeEvent !== undefined && !(await beforeEvent(event, request)))
          return false;
        signal.throwIfAborted();
        request?.signal?.throwIfAborted();
        if (early && !checked && !(await options.beforeAcknowledgement!(event, request)))
          return false;
        if (tracker === null) {
          if (mode.phase === "arrive") return true;
          if (event.signal === "stop") {
            return followUp?.(event, null);
          }
          throw new Error("Linear is not connected.");
        }
        const acknowledger = reportProgress
          ? { ...tracker, postProgress: reportProgress }
          : tracker;
        if (mode.phase === "arrive" || (early && !checked)) {
          const activityRequest = initialActivityRequest(event, signal);
          const accepted = await acknowledgeNewSession(
            acknowledger,
            event,
            undefined,
            activityRequest,
            {
              acknowledged,
              now: options.now,
              signal,
            },
          );
          if (accepted === false) return false;
          if (mode.phase === "arrive") {
            arrived.add(event.dedupeKey);
            return true;
          }
        }
        const outcome = await acknowledgeNewSession(
          acknowledger,
          event,
          (accepted) =>
            linearCaller("intake", async () => {
              if (
                early &&
                (await beforeEvent?.(
                  event,
                  {
                    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
                  },
                  true,
                )) === false
              )
                return false;
              signal.throwIfAborted();
              return followUp?.(accepted, tracker, early ? true : undefined);
            }),
          request,
          {
            acknowledged,
            signal,
            acknowledgedOnArrival: checked || Boolean(early),
            now: options.now,
            reportFailure: mode.attempts === 0,
            sessionBusy: options.sessionBusy,
          },
        );
        if (early && outcome === false) await options.cancelWebhookIntake?.(event.sessionId!);
        return outcome;
      }),
    );
    const work = (mode.deadline === undefined ? task : untilAborted(mode.deadline, task)).finally(
      () => {
        inflight.delete(key);
      },
    );
    inflight.set(key, work);
    return work;
  };

  const onEvent = Object.assign(
    (event: AcceptedLinearEvent) => run(event, { phase: "all", attempts: 0 }),
    {
      async close() {
        closed = true;
        await Promise.allSettled([...inflight.values()]);
      },
    },
  );
  const queue = createIntakeQueue({
    store: options.store,
    arrive: (event) => run(event, { phase: "arrive", attempts: 0 }),
    ...(options.beforeAcknowledgement && progressReporter
      ? { acknowledge: (event, deadline) => run(event, { phase: "arrive", attempts: 0, deadline }) }
      : {}),
    deliver: (event, attempts, deadline) => run(event, { phase: "intake", attempts, deadline }),
    sessionFinished: options.sessionFinished,
    ledger: options.ledger,
    concurrency: options.concurrency,
    deadline: options.deadline,
    owner: options.owner,
    pollMs: options.pollMs,
    now: options.now,
    log: options.log,
  });
  if (options.beforeAcknowledgement) queue.arrive = queue.wake;
  return { onEvent, queue };
}

function untilAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  ]);
}

async function guarded(site: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    journalCaught(error, site, null);
  }
}

function initialActivityRequest(
  event: AcceptedLinearEvent,
  signal: AbortSignal,
): TrackerRequestOptions | undefined {
  return event.action === "created" && event.sessionId !== null && event.signal !== "stop"
    ? { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }
    : undefined;
}

/**
 * The issue identifier from the webhook payload, so the requests an event makes before its work
 * item exists still count toward that issue under `/health` `linear.items`.
 */
function eventIssueIdentifier(event: AcceptedLinearEvent): string | null {
  try {
    const parsed = JSON.parse(event.payload) as {
      agentSession?: { issue?: { identifier?: unknown } };
    };
    const identifier = parsed?.agentSession?.issue?.identifier;
    return typeof identifier === "string" && identifier.trim() !== "" ? identifier : null;
  } catch (caughtError1) {
    journalCaught(caughtError1, "intake-queue.eventIssueIdentifier.parse", null);
    return null;
  }
}
