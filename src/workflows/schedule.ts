import { nextOccurrence, type Occurrence, type Recurrence } from "../core";

const DAY = 86_400_000;
/* Why: A Paws that was off for longer than a day doesn't write a report that nobody waits for any more. */
const LATE_MS = DAY;
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

export type Schedule = Readonly<{ every: "day" | "week"; at: string; day: string; zone: string }>;

function lastBefore(rule: Recurrence, from: number, to: number): Occurrence | null {
  let last: Occurrence | null = null;
  for (let after = from; ;) {
    const next = nextOccurrence({ ...rule, after });
    if (!next || next.at > to) return last;
    last = next;
    after = next.at;
  }
}

/* Invariant: The newest time that has come and since when it counts. Every control plane gets the same answer. */
export function due({ every, at, day, zone }: Schedule, since: number, now: number) {
  const rule: Recurrence = {
    frequency: every === "day" ? "daily" : "weekly",
    ...{ localTime: at, timeZone: zone, weekday: DAYS.indexOf(day) },
  };
  const found = lastBefore(rule, Math.max(since, now - LATE_MS), now);
  if (!found) return null;
  /* Why: The change to summer time can skip one time, so look past it for the one before. */
  const length = (every === "day" ? 3 : 15) * DAY;
  const before = lastBefore(rule, found.at - length, found.at - 1);
  return { key: found.localDate, from: before?.at ?? found.at - length, to: found.at };
}
