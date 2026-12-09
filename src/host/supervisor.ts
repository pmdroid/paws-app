import {
  accrueAwakeSteps,
  emitJobReady,
  enqueueJobOnceSteps,
  listAwakeAccrualItemsSteps,
  recordWakeSteps,
  type Db,
} from "../db";
import {
  AWAKE_ACCRUAL_INTERVAL_MS,
  awakeCapReached,
  countsAwakeTime,
  JOB_KIND,
  journalCaught,
  sleep,
  type Clock,
} from "../core";
import { WakeDetector, type WakeSample } from "./wake";

export function restartDelayMs(failures: number): number {
  return Math.min(1000 * 2 ** (failures - 1), 30_000);
}

export class HostSupervisor {
  private stopped = false;
  private lastObservedMono = new Map<string, number>();

  constructor(
    readonly store: Db,
    readonly clock: Clock,
    readonly detector: WakeDetector,
    readonly pollMs = 250,
    /** Stops a live agent whose run ended at the time limit. */
    readonly stopAgent?: (itemId: string) => void,
  ) {}

  async tick(accrueNow = true): Promise<void> {
    if (this.stopped) return;
    const sample = this.detector.sample();
    if (sample && sample.gapMs > this.detector.thresholdMs) {
      await this.handleWake(sample);
    }
    if (sample) this.detector.commit(sample);
    if (accrueNow) await this.accrue();
  }

  stop(): void {
    this.stopped = true;
  }

  async run(
    signal: AbortSignal,
    sleeper: (ms: number, signal?: AbortSignal) => Promise<void> = sleep,
  ): Promise<void> {
    let failures = 0;
    let nextAccrualMono = -Infinity;
    while (!signal.aborted && !this.stopped) {
      try {
        const accrueNow = this.clock.mono() >= nextAccrualMono;
        await this.tick(accrueNow);
        if (accrueNow) nextAccrualMono = this.clock.mono() + AWAKE_ACCRUAL_INTERVAL_MS;
        failures = 0;
      } catch (error) {
        failures += 1;
        journalCaught(error, "host.supervisor.tick", null);
      }
      if (signal.aborted || this.stopped) break;
      await sleeper(failures ? restartDelayMs(failures) : this.pollMs, signal);
    }
  }

  private async accrue(): Promise<void> {
    const now = this.clock.now();
    const mono = this.clock.mono();
    const observed = new Map<string, number>();
    const stops: string[] = [];
    const lastObservedMono = this.lastObservedMono;
    const jobReady = await this.store.transaction(function* (q) {
      let ready = false;
      for (const item of yield* listAwakeAccrualItemsSteps(q)) {
        observed.set(item.id, mono);
        if (!countsAwakeTime(item.state, item.checkpoint, item.acceptedHead)) continue;
        // Skipped ticks still advance the baseline in memory, excluding parked time.
        const localBaseline = item.lastMonoInstance === q.instanceId ? item.lastMonoMs : null;
        const observedMono = lastObservedMono.get(item.id);
        const since = Math.max(localBaseline ?? observedMono ?? mono, observedMono ?? -Infinity);
        const foreignBaseline = localBaseline === null && item.lastMonoMs !== null;
        if (!foreignBaseline && mono <= since && !awakeCapReached(item)) continue;
        const accrued = yield* q.transaction((tx) =>
          accrueAwakeSteps(tx, item.id, mono, now, since),
        );
        ready ||= accrued.jobReady;
        if (accrued.outcome.stopAgent) stops.push(item.id);
      }
      return ready;
    });
    if (jobReady) emitJobReady(this.store);
    this.lastObservedMono = observed;
    for (const id of stops) this.stopAgent?.(id);
  }

  /**
   * A wall-clock gap is only an observation: it does not prove that a worker stopped, that a
   * candidate went stale, or that a person's hold or a parked wait ended. Each item keeps its
   * owner, accepted head, checkpoint and jobs; leases, generation fences, startup recovery and the
   * merge lane's own checks of head, verdict and policy decide what happens next. The gap is
   * recorded once and Linear is caught up.
   */
  private async handleWake(sample: WakeSample): Promise<void> {
    const now = this.clock.now();
    const enqueued = await this.store.transaction(function* (q) {
      const inserted = yield* recordWakeSteps(q, {
        fromWall: sample.fromWall,
        toWall: sample.toWall,
        sleptMs: sample.gapMs,
        now,
      });
      if (!inserted) return false;
      const job = yield* enqueueJobOnceSteps(q, {
        queue: JOB_KIND.catchup,
        jobKey: `catchup:${sample.fromWall}`,
        payload: { reason: "wake", sleptMs: sample.gapMs, at: sample.toWall },
        now,
      });
      return job.inserted;
    });
    if (enqueued) emitJobReady(this.store);
  }
}
