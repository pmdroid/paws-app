import { workAtPlace, type Work, type WorkItemState, type WorkStep } from "../src/core";

const STEP: Partial<Record<WorkItemState, WorkStep>> = {
  queued: "implement",
  running: "implement",
  recovering: "implement",
  verifying: "closeout",
  merge_queue: "merge",
};

/* Why: Work at the step where it usually is in this state, for tests without a database. */
export const workIn = (state: WorkItemState, step: WorkStep | null = STEP[state] ?? null): Work =>
  workAtPlace({ state, step });
