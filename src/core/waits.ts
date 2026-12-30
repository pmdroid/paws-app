export const DEFAULT_QUEUE_START_TIMEOUT_HOURS = 24;
export const HOLD_REASONS = [
  "blocked",
  "project",
  "cap",
  "slot",
  "workspace",
  "overlap",
  "paused",
] as const;

export const SLOT_WAITS = ["issue_vm", "usage_limit", "capacity", "model", "runner_fault"] as const;
export const QUEUE_WAITS = [
  ...HOLD_REASONS,
  ...SLOT_WAITS,
  "project_limit",
  "admission_failed",
  "policy_outage",
  "code_host_missing",
  "sign_in",
  "runner_setup",
] as const;

export type DeadlineAction = "ask" | "retry" | "fail";
export const WAIT_INTERVAL = 60_000;
export const WAIT_QUESTION = "wait-deadline:";

function reminder(line: string) {
  return { ...wait(line), deadlineAfter: 24 * 60 * 60_000, atDeadline: "ask" as const };
}

function wait(line: string, shared = false) {
  return {
    line,
    shared,
    lookAfter: WAIT_INTERVAL,
    deadlineAfter: null as number | null,
    atDeadline: null as DeadlineAction | null,
    question: "What should Paws do?",
    answers: ["Keep waiting", "Stop"] as const,
  };
}

function queued(line: string, shared = false) {
  return { ...wait(line, shared), onQueueDeadline: "ask" as const };
}

function closeout(line: string, minutes: number, atDeadline: DeadlineAction = "ask") {
  return { ...wait(line), deadlineAfter: minutes * 60_000, atDeadline };
}

export const CLOSEOUT_WAITS = {
  account_concurrency_limit: closeout(
    "The reviewer’s account has reached its concurrency limit",
    60,
  ),
  offline: closeout("The reviewer’s runner is offline", 60),
  reviewer_paused: closeout("The reviewer’s runner is paused", 60),
  not_yours: closeout("The reviewer cannot use the available runners", 60),
  not_signed_in: closeout("The reviewer is not signed in", 60),
  auth_expired: closeout("The reviewer’s sign-in expired", 60),
  reviewer_unavailable: closeout("No runner can take the reviewer", 60),
  quota_cooldown: closeout("Waiting for the reviewer’s quota to reset", 5, "retry"),
  task_runner: closeout("The task’s runner is unavailable", 30),
  no_runner: closeout("No runner is available for this item's Closeout", 20),
  verification_owner: closeout("Waiting for the previous runner to release verification", 20),
  check_hold: closeout("A Closeout check is failing on several items", 120),
  model_not_offered: closeout("The requested model is unavailable", 60),
  verification_runner_fault: closeout("A runner fault is preventing verification", 60),
  no_free_capacity: closeout("All runners are busy", 240),
  github_unavailable: closeout("GitHub is unavailable", 60),
  github_missing: closeout("The GitHub plugin is missing", 60),
};

export type CloseoutWaitReason = keyof typeof CLOSEOUT_WAITS;

export const WAIT_REASONS = {
  ...CLOSEOUT_WAITS,
  start_request: reminder("Waiting for a person to start the work"),
  head_approval: reminder("Waiting for approval of the commit"),
  blocked: wait("blocked by another issue"),
  project_limit: queued("Waiting for a project slot"),
  project: queued("its project has not released it yet"),
  cap: queued("its owner already runs the most tasks at once"),
  slot: queued("no free slot on any runner"),
  workspace: queued("its workspace is not ready"),
  overlap: queued("waiting for other work that changes the same files to merge"),
  paused: queued("new starts in its repository are paused"),
  item_clock: wait("Waiting for work to start"),
  capacity: queued("Waiting for a runner"),
  model: queued("Waiting for a runner offering the selected model"),
  runner_fault: queued("Waiting for the runner to recover"),
  issue_vm: queued("Waiting for the issue VM to start"),
  usage_limit: queued("Waiting for the usage limit to reset"),
  runner_setup: queued("Waiting for runner setup"),
  sign_in: queued("Waiting for an agent sign in"),
  code_host_missing: queued("Waiting for the GitHub plugin"),
  admission_failed: queued("Paws could not check whether this work can start. It will try again"),
  policy_outage: queued("Waiting for repository policy", true),
};

export type WaitReason = keyof typeof WAIT_REASONS;
