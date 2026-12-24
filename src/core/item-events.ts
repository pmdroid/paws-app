export const WORK_ITEM_EVENT_KINDS = ["transition", "restart", "ask"] as const;
export type WorkItemEventKind = (typeof WORK_ITEM_EVENT_KINDS)[number];

export const RESTART_REASONS = [
  "findings",
  "ci",
  "review",
  "conflict",
  "follow_up",
  "answer",
] as const;
export type RestartReason = (typeof RESTART_REASONS)[number];
