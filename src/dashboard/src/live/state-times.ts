import { isOverAt, type Where } from "../../../core";
import type { StatusMergedTimes, StatusStateTime, StatusStateTimes } from "../contract";

type Move = Readonly<{ at: number; from: Where; to: Where }>;

export interface StateTotals {
  start: number;
  end: number;
  current: Where | null;
  states: Map<Where, number>;
}

export function stateTotals(
  start: number,
  moves: readonly Move[],
  current: Where,
  now: number,
): StateTotals {
  const states = new Map<Where, number>();
  const add = (where: Where, ms: number) => states.set(where, (states.get(where) ?? 0) + ms);
  let where = moves[0]?.from ?? current;
  let cursor = start;
  for (const { at, to } of moves) {
    if (at > cursor) {
      add(where, at - cursor);
      cursor = at;
    }
    where = to;
  }
  if (isOverAt(where)) return { start, end: cursor, current: null, states };
  const end = Math.max(cursor, now);
  add(where, end - cursor);
  return { start, end, current: where, states };
}

export function toStateTimes(totals: StateTotals): StatusStateTimes {
  return {
    since: new Date(totals.start).toISOString(),
    until: new Date(totals.end).toISOString(),
    current: totals.current,
    states: [...totals.states].map(([state, ms]) => ({ state, ms })),
  };
}

export function mergedTimes(
  merged: readonly StateTotals[],
  since: number,
): StatusMergedTimes | null {
  if (merged.length === 0) return null;
  const ages = merged
    .map((totals) => totals.end - totals.start)
    .sort((left, right) => left - right);
  const middle = Math.floor(ages.length / 2);
  const median =
    ages.length % 2 === 1 ? ages[middle]! : Math.round((ages[middle - 1]! + ages[middle]!) / 2);
  const p90 = ages[Math.ceil(ages.length * 0.9) - 1]!;
  const sums = new Map<Where, number>();
  for (const totals of merged)
    for (const [state, ms] of totals.states) sums.set(state, (sums.get(state) ?? 0) + ms);
  const states: StatusStateTime[] = [...sums]
    .map(([state, ms]) => ({ state, ms: Math.round(ms / merged.length) }))
    .filter((entry) => entry.ms > 0)
    .sort((left, right) => right.ms - left.ms);
  return {
    since: new Date(since).toISOString(),
    merged: merged.length,
    medianMs: median,
    p90Ms: p90,
    states,
  };
}
