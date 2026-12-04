import { closeoutLatencyEventsSteps, type Db } from "../db";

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
  const events = await db.run((q) => closeoutLatencyEventsSteps(q, { ...window, to: until }));
  const pending = new Map<string, { eventId: number; turnEndedAt: number }[]>();
  const durations: number[] = [];
  for (const event of events) {
    if (event.event === "turn_ended") {
      const turns = pending.get(event.itemId) ?? [];
      turns.push({ eventId: event.id, turnEndedAt: event.at });
      pending.set(event.itemId, turns);
      continue;
    }
    if (event.event === "closeout_accepted" && event.at >= window.from) {
      for (const turn of pending.get(event.itemId) ?? []) {
        durations.push(event.at - turn.turnEndedAt);
      }
    }
    pending.delete(event.itemId);
  }
  durations.sort((a, b) => a - b);
  return {
    count: durations.length,
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    open: [...pending].flatMap(([itemId, turns]) =>
      turns.map((turn) => ({ itemId, ...turn, ageMs: until - turn.turnEndedAt })),
    ),
  };
}
