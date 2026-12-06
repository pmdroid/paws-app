import { closeoutLatencyEpisodesSteps, type Db } from "../db";

function percentile(sorted: number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  return sorted[lower]! + (sorted[Math.ceil(position)]! - sorted[lower]!) * (position - lower);
}

export async function readCloseoutLatency(
  db: Db,
  window: { from: number; to: number; now: number; repository?: { owner: string; repo: string } },
) {
  const until = Math.min(window.to, window.now);
  const episodes = await db.run((q) => closeoutLatencyEpisodesSteps(q, { ...window, to: until }));
  const durations: number[] = [];
  const overheads: number[] = [];
  const checks: number[] = [];
  const open = [];
  for (const { itemId, eventId, turnEndedAt, acceptedAt, executing, checkMs } of episodes) {
    if (acceptedAt === null) {
      open.push({ itemId, eventId, turnEndedAt, ageMs: until - turnEndedAt, executing });
    } else {
      const duration = acceptedAt - turnEndedAt;
      durations.push(duration);
      overheads.push(duration - checkMs);
      checks.push(checkMs);
    }
  }
  durations.sort((a, b) => a - b);
  return {
    count: durations.length,
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    overheadP50Ms: percentile(
      overheads.sort((a, b) => a - b),
      0.5,
    ),
    checkP50Ms: percentile(
      checks.sort((a, b) => a - b),
      0.5,
    ),
    open,
  };
}
