import { statesAt } from "../../core";
import type { StatusPlace, Where } from "../src/work-place";

const PLACES = {
  start: { state: "waiting", reason: "start", step: null },
  slot: { state: "open", reason: null, step: "implement", turnWaits: true },
  agent: { state: "open", reason: null, step: "implement" },
  interrupted: { state: "open", reason: null, step: "implement", interrupted: true },
  closeout: { state: "open", reason: null, step: "closeout" },
  delivery: { state: "open", reason: null, step: "merge" },
  nowhere: { state: "open", reason: null, step: null },
  answer: { state: "waiting", reason: "answer", step: "implement" },
  resume: { state: "waiting", reason: "resume", step: "implement" },
  retry: { state: "waiting", reason: "retry", step: "implement" },
  merged: { state: "done", reason: "merged", step: null },
  finished: { state: "done", reason: "finished", step: null },
  cancelled: { state: "cancelled", reason: null, step: null },
} as const satisfies Record<Where, StatusPlace>;

/* Invariant: What an answer of the dashboard says about work at this place. */
export const shown = (where: Where): StatusPlace => ({
  turnWaits: undefined,
  interrupted: undefined,
  ...PLACES[where],
});

/* Invariant: A move between two places as the history of the work saves it. */
export const savedMove = (from: Where, to: Where) => ({
  fromState: savedState(from),
  fromStep: shown(from).step,
  toState: savedState(to),
  toStep: shown(to).step,
});
const savedState = (where: Where) => statesAt(where)[0] ?? "running";
