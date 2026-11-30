import { journalCaught, journalItemId } from "../journal";
import { DEFAULT_LEASE_MS, sleep, type Clock } from "../core";
import { type Db, type Q, type Steps } from "./db";
import { type QueueObserver } from "./loop";
import {
  claimOutboxHeadsSteps,
  coalesceOutbox,
  completeOutboxSteps,
  currentOutboxIdsSteps,
  isOutboxCurrentSteps,
  onOutboxReady,
  retryOutbox,
  releaseOutboxLeaseSteps,
  renewOutboxLeaseSteps,
  type OutboxRow,
} from "./outbox";

export const OUTBOX_IDLE_CLAIM_MS = 5_000;

export type OutboxDeliveryContext = {
  signal: AbortSignal;
  isCurrent(): Promise<boolean>;
  isCurrentSteps?(q: Q): Steps<boolean>;
};
export type OutboxHandler = (
  message: OutboxRow,
  context: OutboxDeliveryContext,
) => Promise<void> | void;

function kindOf(row: OutboxRow): string {
  return row.delivery ?? "ordered";
}

/**
 * Delivers the head of every ready session at once. A session whose head is
 * in flight, backing off, or dead is left alone, and other sessions still move.
 */
export class OutboxDispatcher {
  private handler: OutboxHandler | null = null;
  private readonly targets = new Map<string, OutboxHandler>();
  private readonly pending = new Map<Promise<void>, OutboxRow>();
  /** Ticks still claiming. `idle()` waits for them so it covers what they claim. */
  private readonly claiming = new Set<Promise<unknown>>();
  private running: Promise<OutboxRow[]> | null = null;
  private again: Promise<OutboxRow[]> | null = null;
  private readonly active = new Map<number, { row: OutboxRow; controller: AbortController }>();
  private readonly settlements = new Map<number, () => Promise<void>>();
  private readonly wakes = new Set<number>();
  private waker: (() => void) | null = null;
  /** The async `Db` for converted code: `sqliteDb(db)` unless startup passes one. */
  readonly store: Db;

  constructor(
    readonly db: Db,
    readonly clock: Clock,
    readonly options: {
      store?: Db;
      workerId?: string;
      claims?: boolean;
      pollMs?: number;
      batchSize?: number;
      backoffBaseMs?: number;
      progressIntervalMs?: number;
      observe?: QueueObserver;
    } = {},
  ) {
    this.store = options.store ?? db;
  }

  get pollMs(): number {
    return this.options.pollMs ?? OUTBOX_IDLE_CLAIM_MS;
  }

  setHandler(handler: OutboxHandler): void {
    this.handler = handler;
  }

  setTargetHandler(target: string, handler: OutboxHandler): void {
    this.targets.set(target, handler);
  }

  tick(): Promise<OutboxRow[]> {
    if (this.running === null) return this.watch(this.start());
    if (this.again === null) {
      const next = () => this.start();
      this.again = this.watch(this.running.then(next, next));
    }
    return this.again;
  }

  private start(): Promise<OutboxRow[]> {
    this.again = null;
    const claim = this.claim();
    this.running = claim;
    void claim
      .catch(() => undefined)
      .finally(() => {
        if (this.running === claim) this.running = null;
      });
    return claim;
  }

  private watch(claim: Promise<OutboxRow[]>): Promise<OutboxRow[]> {
    const settled = claim.catch(() => undefined);
    this.claiming.add(settled);
    void settled.finally(() => this.claiming.delete(settled));
    return claim;
  }

  private async claim(): Promise<OutboxRow[]> {
    for (const settle of [...this.settlements.values()]) await settle();
    if ((this.handler === null && this.targets.size === 0) || this.options.claims === false)
      return [];
    const active = [...this.active.values()];
    if (active.length > 0) {
      const rows = active.map(({ row }) => row);
      const current = await this.store.run((q) => currentOutboxIdsSteps(q, rows));
      for (const { row, controller } of active)
        if (!current.has(row.id))
          controller.abort(new Error("Delivery superseded by a session fence."));
    }
    const options = {
      blockedKeys: [...this.active.values()].flatMap(({ row }) =>
        row.orderingKey === null ? [] : [`${row.target}:${row.orderingKey}`],
      ),
      workerId: this.options.workerId ?? "outbox",
      now: this.clock.now(),
      limit: this.options.batchSize ?? 32,
      progressIntervalMs: this.options.progressIntervalMs,
    };
    const claimed = await this.store.transaction((q) => claimOutboxHeadsSteps(q, options));
    for (const message of claimed) {
      const waitedMs = options.now - Math.max(message.createdAt, message.notBefore);
      this.options.observe?.("outbox.wait", { kind: kindOf(message) }, waitedMs);
      const controller = new AbortController();
      this.active.set(message.id, { row: message, controller });
      this.track(message, this.deliver(message, controller));
    }
    return claimed;
  }

  async idle(match: (row: OutboxRow) => boolean = () => true): Promise<void> {
    await Promise.all(this.claiming);
    await Promise.all([...this.pending].flatMap(([task, row]) => (match(row) ? [task] : [])));
  }

  async run(
    signal: AbortSignal,
    sleeper: (ms: number, signal?: AbortSignal) => Promise<void> = sleep,
  ): Promise<void> {
    const stopWake = onOutboxReady((at) => this.wake(at));
    while (!signal.aborted) {
      const now = this.clock.now();
      for (const at of this.wakes) if (at <= now) this.wakes.delete(at);
      try {
        await this.tick();
      } catch (error) {
        // Same failure as the job loop: one locked database must not end delivery for good.
        journalCaught(error, "dispatcher.run.tick", null);
      }
      if (signal.aborted) break;
      await this.pause(signal, sleeper);
    }
    stopWake();
    await this.idle();
    for (const settle of [...this.settlements.values()]) await settle();
  }

  private wake(at: number): void {
    this.wakes.add(at);
    this.waker?.();
  }

  private async pause(
    signal: AbortSignal,
    sleeper: (ms: number, signal?: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const until = this.clock.now() + this.pollMs;
    while (!signal.aborted) {
      const waitMs = Math.min(...this.wakes, until) - this.clock.now();
      if (waitMs <= 0) return;
      const woken = new AbortController();
      this.waker = () => woken.abort();
      await sleeper(waitMs, AbortSignal.any([signal, woken.signal]));
      this.waker = null;
      if (!woken.signal.aborted) return;
    }
  }

  private track(row: OutboxRow, task: Promise<void>): void {
    this.pending.set(task, row);
    void task.finally(() => {
      this.pending.delete(task);
    });
  }

  private async deliver(message: OutboxRow, controller: AbortController): Promise<void> {
    const handler = this.targets.get(message.target) ?? this.handler;
    if (handler === null) return;
    const startedAt = this.clock.now();
    let outcome = "superseded";
    let failure: { error: unknown } | null = null;
    try {
      const claimed = message;
      if (await this.store.run((q) => isOutboxCurrentSteps(q, claimed))) {
        const options = {
          now: this.clock.now(),
          thoughts: Boolean(this.options.progressIntervalMs),
        };
        message = await coalesceOutbox(this.store, claimed, options);
        const delivered = message;
        await handler(delivered, {
          signal: controller.signal,
          isCurrent: () => this.store.run((q) => isOutboxCurrentSteps(q, delivered)),
          isCurrentSteps: (q) => isOutboxCurrentSteps(q, delivered),
        });
        outcome = "delivered";
      }
    } catch (error) {
      outcome = "failed";
      failure = { error };
      journalCaught(error, "dispatcher.deliver", journalItemId(message.payload));
    }
    const labels = { kind: kindOf(message), outcome };
    this.options.observe?.("outbox.deliver", labels, this.clock.now() - startedAt);
    const settled = message;
    const settle = async (): Promise<void> => {
      try {
        const now = this.clock.now();
        if (outcome === "delivered")
          await this.store.transaction((q) => completeOutboxSteps(q, settled, now));
        if (failure !== null)
          await retryOutbox(this.store, settled, failure.error, {
            now,
            baseMs: this.options.backoffBaseMs,
          });
        if (outcome !== "delivered")
          await this.store.run((q) => releaseOutboxLeaseSteps(q, settled));
      } catch (error) {
        journalCaught(error, "dispatcher.deliver.settle", journalItemId(settled.payload));
        this.settlements.set(settled.id, settle);
        const until = this.clock.now() + DEFAULT_LEASE_MS;
        await this.store
          .run((q) => renewOutboxLeaseSteps(q, settled, until))
          .catch((renewal: unknown) =>
            journalCaught(renewal, "dispatcher.deliver.renewLease", journalItemId(settled.payload)),
          );
        return;
      }
      this.settlements.delete(settled.id);
      this.active.delete(settled.id);
      this.wake(0);
    };
    await settle();
  }
}
