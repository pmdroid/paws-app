export const TASK_MODES = ["code", "answer", "artifact", "plan"] as const;
export type TaskMode = (typeof TASK_MODES)[number];

export type ResponseTaskMode = Exclude<TaskMode, "code">;

export function isResponseTaskMode(mode: TaskMode | null | undefined): mode is ResponseTaskMode {
  return mode === "answer" || mode === "artifact" || mode === "plan";
}

export function isReadOnlyTaskMode(mode: TaskMode | null | undefined): boolean {
  return mode === "answer" || mode === "plan";
}
