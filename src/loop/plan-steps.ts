import type { UpdatePlanHook } from "../acp";
import { getRunSteps, markRunSteps, type Db, type Q, type Steps, type WorkItemRecord } from "../db";
import type { LinearSessionProgress } from "./session-progress";

export type PlanStepState = {
  readonly store: Db;
  readonly now: () => number;
  readonly flush: () => Promise<void>;
  readonly stopped: (itemId: string) => Promise<boolean>;
  readonly assertJobCurrent: (itemId: string) => Promise<void>;
  readonly delegationIssueId: (item: WorkItemRecord) => Promise<string | null>;
};

export function planHook(
  state: PlanStepState,
  item: WorkItemRecord,
  progress: LinearSessionProgress | null,
): UpdatePlanHook | undefined {
  if (!progress) return undefined;
  return {
    update: async (steps) => {
      if (await state.stopped(item.id)) throw new Error("Plan updates are closed for this run");
      await progress.plan(steps);
      await state.flush();
    },
  };
}

export function* closeActiveRunSteps(
  q: Q,
  runId: string,
  now: number,
  status: "ended" | "lost" = "ended",
): Steps<void> {
  const run = yield* getRunSteps(q, runId);
  if (run && run.status === "active") yield* markRunSteps(q, runId, status, now);
}
