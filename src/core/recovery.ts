import { RESUME_AGAIN_AFTER_MS } from "./limits";
import { isAt, type Work } from "./states";
import type { Checkpoint } from "./types";

/* Invariant: Something works on it, or was lost while it did. */
export const isAwake = (work: Work): boolean => isAt(work, "agent", "closeout", "interrupted");

export type AwakeCategory = "agent" | "closeout" | "waiting" | "recheck";

export function awakeCategory(
  work: Work,
  checkpoint: Checkpoint | null,
  acceptedHead: string | null = null,
): AwakeCategory | null {
  if (isAt(work, "answer", "resume")) return "waiting";
  if (!isAwake(work)) return null;
  if (isAt(work, "agent")) return "agent";
  if (checkpoint?.phase === "merge_queue") return "recheck";
  if (acceptedHead !== null && checkpoint?.wipCommit === acceptedHead) return "recheck";
  return isAt(work, "closeout") ? "closeout" : "agent";
}

export function countsAwakeTime(
  work: Work,
  checkpoint: Checkpoint | null,
  acceptedHead: string | null = null,
): boolean {
  const category = awakeCategory(work, checkpoint, acceptedHead);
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

export function decideStartup(input: {
  work: Work;
  recoveryAttempts: number;
  checkpoint: Checkpoint | null;
  runnerHoldsWork?: boolean;
  sinceResumeMs?: number;
  mergeCallInFlight?: boolean;
  runActive?: boolean;
}): StartupDecision {
  const { work } = input;
  const delivering = isAt(work, "delivery");
  if (!delivering && !isAwake(work)) return { type: "none" };
  if (delivering && input.runActive !== true)
    return { type: "keep_place", mergeCallInFlight: input.mergeCallInFlight === true };
  if (delivering || input.checkpoint?.phase === "merge_queue") return { type: "reverify" };
  if (input.runnerHoldsWork && isAt(work, "closeout")) return { type: "reverify" };
  if (input.runnerHoldsWork)
    return { type: "resume", freshSession: true, checkpoint: input.checkpoint, reattach: true };
  if (isAt(work, "closeout") && hasVerificationCandidate(input.checkpoint))
    return { type: "reverify", resumed: true };
  if (input.recoveryAttempts >= 1 && (input.sinceResumeMs ?? 0) < RESUME_AGAIN_AFTER_MS)
    return { type: "ask_restart" };
  return { type: "resume", freshSession: true, checkpoint: input.checkpoint };
}
