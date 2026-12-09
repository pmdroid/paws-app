import {
  accountQuotaMetricsSteps,
  inboxBacklogSteps,
  jobQueueDepthsSteps,
  outboxQueueDepthsSteps,
  runnerSlotMetricsSteps,
  RUNNER_ONLINE_MS,
  type Db,
  type QueueDepthRow,
} from "../db";
import { z } from "zod";
import { defaultRecorder, type MetricsRecorder } from "./recorder";

export const QUEUE_DEPTH_JOB = "metrics.queues";
export const QUEUE_DEPTH_EVERY_MS = 30_000;

const quotaReading = z.object({
  limits: z.array(z.object({ window: z.string(), usedPercent: z.number() })),
});

export async function recordQueueDepths(
  db: Db,
  options: { recorder?: MetricsRecorder; now?: number } = {},
): Promise<void> {
  const now = options.now ?? Date.now();
  const recorder = options.recorder ?? defaultRecorder;
  const jobs = await db.run((q) => jobQueueDepthsSteps(q, now));
  const outbox = await db.run((q) => outboxQueueDepthsSteps(q, now));
  const gauges = (prefix: string, label: string, rows: readonly QueueDepthRow[]) => {
    for (const row of rows) {
      recorder.setGauge(`${prefix}.depth`, { [label]: row.key }, row.depth);
      recorder.setGauge(`${prefix}.oldest_age_ms`, { [label]: row.key }, now - row.oldestAt);
    }
  };
  gauges("job", "queue", jobs);
  gauges("outbox", "kind", outbox);
  const inbox = await db.run((q) => inboxBacklogSteps(q, now));
  recorder.setGauge("intake.depth", {}, inbox.depth);
  recorder.setGauge("intake.oldest_age_ms", {}, now - inbox.oldestAt);

  const runners = await db
    .run(function* sampleRunners(q) {
      return yield* runnerSlotMetricsSteps(q, now);
    })
    .catch(() => []);
  for (const { name, lastSeenAt, capacity, occupied } of runners) {
    if (!name.trim() || (lastSeenAt !== null && !Number.isSafeInteger(lastSeenAt))) continue;
    if (
      capacity !== null &&
      (!Number.isSafeInteger(capacity) ||
        capacity < 1 ||
        !Number.isSafeInteger(occupied) ||
        occupied < 0)
    )
      continue;
    const labels = { runner: name };
    recorder.setGauge(
      "runner.online",
      labels,
      Number(lastSeenAt !== null && now - lastSeenAt < RUNNER_ONLINE_MS),
    );
    if (capacity === null) continue;
    recorder.setGauge("runner.slots.capacity", labels, capacity);
    recorder.setGauge("runner.slots.occupied", labels, occupied);
  }
  const accounts = await db.run(accountQuotaMetricsSteps).catch(() => []);
  for (const { id, agent, limitsJson } of accounts) {
    if (!limitsJson) continue;
    try {
      const { limits } = quotaReading.parse(JSON.parse(limitsJson));
      for (const { window, usedPercent } of limits)
        recorder.setGauge(
          "agent.account.used_percent",
          { agent, account: id, window },
          usedPercent,
        );
    } catch {
      continue;
    }
  }
}
