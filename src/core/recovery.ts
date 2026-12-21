import { RESUME_AGAIN_AFTER_MS } from "./limits";
import type { WorkItemState } from "./states";
import type { Checkpoint } from "./types";

export const AWAKE_ITEM_STATES = [
  "running",
  "verifying",
  "recovering",
] as const satisfies readonly WorkItemState[];

const RESUMABLE: ReadonlySet<WorkItemState> = new Set([
  "running",
  "verifying",
  "recovering",
  "merge_queue",
]);

export function isAwakeItemState(state: WorkItemState): boolean {
  return (AWAKE_ITEM_STATES as readonly string[]).includes(state);
}

export type AwakeCategory = "agent" | "closeout" | "waiting" | "recheck";

export function awakeCategory(
  state: WorkItemState,
  checkpoint: Checkpoint | null,
  acceptedHead: string | null = null,
): AwakeCategory | null {
  if (state === "awaiting_input" || state === "paused") return "waiting";
  if (!isAwakeItemState(state)) return null;
  if (state === "running") return "agent";
  if (checkpoint?.phase === "merge_queue") return "recheck";
  if (acceptedHead !== null && checkpoint?.wipCommit === acceptedHead) return "recheck";
  return state === "verifying" ? "closeout" : "agent";
}

export function countsAwakeTime(
  state: WorkItemState,
  checkpoint: Checkpoint | null,
  acceptedHead: string | null = null,
): boolean {
  const category = awakeCategory(state, checkpoint, acceptedHead);
  return category === "agent" || category === "closeout";
}

export type StartupDecision =
  | { type: "none" }
  | { type: "resume"; freshSession: true; checkpoint: Checkpoint | null; reattach?: true }
  | { type: "ask_restart" }
  | { type: "reverify"; resumed?: true }
  | { type: "keep_place"; mergeCallInFlight: boolean };

export function hasVerificationCandidate(checkpoint: Checkpoint | null): boolean {
  return (
    checkpoint?.phase === "verifying" &&
    typeof checkpoint.wipCommit === "string" &&
    checkpoint.wipCommit !== ""
  );
}

function mergeWasInProgress(state: WorkItemState, checkpoint: Checkpoint | null): boolean {
  return state === "merge_queue" || checkpoint?.phase === "merge_queue";
}

export function decideStartup(input: {
  itemState: WorkItemState;
  recoveryAttempts: number;
  checkpoint: Checkpoint | null;
  runnerHoldsWork?: boolean;
  sinceResumeMs?: number;
  mergeCallInFlight?: boolean;
  runActive?: boolean;
}): StartupDecision {
  if (!RESUMABLE.has(input.itemState)) return { type: "none" };
  if (input.itemState === "merge_queue" && input.runActive !== true)
    return { type: "keep_place", mergeCallInFlight: input.mergeCallInFlight === true };
  if (mergeWasInProgress(input.itemState, input.checkpoint)) return { type: "reverify" };
  if (input.runnerHoldsWork && input.itemState === "verifying") return { type: "reverify" };
  if (input.runnerHoldsWork)
    return { type: "resume", freshSession: true, checkpoint: input.checkpoint, reattach: true };
  if (input.recoveryAttempts >= 1 && (input.sinceResumeMs ?? 0) < RESUME_AGAIN_AFTER_MS)
    return { type: "ask_restart" };
  if (input.itemState === "verifying" && hasVerificationCandidate(input.checkpoint))
    return { type: "reverify", resumed: true };
  return { type: "resume", freshSession: true, checkpoint: input.checkpoint };
}
