export const TASK_MODES = ["code", "answer", "artifact", "plan"] as const;
export type TaskMode = (typeof TASK_MODES)[number];

export const CODE_NEEDS_REPOSITORY =
  "Changing code needs a repository, and this Paws has none yet. Add a Git folder of this computer, or ask a question, make a file or write a plan instead.";

export const PROPOSED_PRIORITIES = ["high", "normal", "low"] as const;
export type ProposedPriority = (typeof PROPOSED_PRIORITIES)[number];

/* Why: Modes that end in one Linear response instead of a pull request. */
export type ResponseTaskMode = Exclude<TaskMode, "code">;

export function isResponseTaskMode(mode: TaskMode | null | undefined): mode is ResponseTaskMode {
  return mode === "answer" || mode === "artifact" || mode === "plan";
}

export function isReadOnlyTaskMode(mode: TaskMode | null | undefined): boolean {
  return mode === "answer" || mode === "plan";
}
