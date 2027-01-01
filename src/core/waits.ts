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

export const DEADLINE_ACTIONS = ["ask", "retry", "fail"] as const;
export type DeadlineAction = (typeof DEADLINE_ACTIONS)[number];
export const WAIT_INTERVAL = 60_000;
export const WAIT_QUESTION = "wait-deadline:";

function reminder(line: string) {
  return { ...wait(line), deadlineAfter: 24 * 60 * 60_000, atDeadline: "ask" as const };
}

function wait(
  line: string,
  shared = false,
  deadlineAfter: number | null = null,
  atDeadline: DeadlineAction | null = deadlineAfter === null ? null : "ask",
) {
  return {
    line,
    shared,
    lookAfter: WAIT_INTERVAL,
    deadlineAfter,
    atDeadline,
    question: "What should Paws do?",
    answers: ["Keep waiting", "Stop"] as const,
  };
}

const hour = 60 * 60_000;
export const MERGE_WAITS = {
  ci: wait("Waiting for CI", false, 6 * hour),
  github_queue: wait("Waiting in the GitHub merge queue", false, 24 * hour, "retry"),
  review: wait("Waiting for an approving review", false, 24 * hour),
  review_unreadable: wait("Could not read reviews", false, hour),
  github_review: wait("Waiting for GitHub review", false, 24 * hour),
  merge_outcome: wait("Waiting for confirmation of the merge", false, hour),
  leaving_queue: wait("Waiting until GitHub takes the pull request out of its merge queue"),
  dependencies: wait("Waiting for dependencies", false, 24 * hour),
  stopped_dependency: wait("A blocker stopped", false, 0),
  repository_config: wait("Cannot read pull request settings", false, 0),
  merge_unavailable: wait("GitHub is unavailable", true, hour),
  merge_installation: wait("The GitHub App installation is unavailable", true, hour),
  merge_plugin: wait("The GitHub plugin is missing", true, hour),
  ahead: wait("Waiting for the item ahead", false, 15 * 60_000, "retry"),
  policy: wait("Waiting for policy on main"),
  flow: wait("Waiting for its workflow"),
  branch_update: wait("Waiting for the branch update"),
  rate_limit: wait("Waiting for GitHub quota"),
  push_outage: wait("Waiting to push"),
};
export type MergeReason = keyof typeof MERGE_WAITS;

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
  installing: closeout("The reviewer is being installed", 30),
  reviewer_paused: closeout("The reviewer’s runner is paused", 60),
  not_yours: closeout("The reviewer cannot use the available runners", 60),
  not_signed_in: closeout("The reviewer is not signed in", 60),
  auth_expired: closeout("The reviewer’s sign-in expired", 60),
  reviewer_unavailable: closeout("No runner can take the reviewer", 60),
  quota_cooldown: closeout("Waiting for the reviewer’s quota to reset", 5, "retry"),
  task_runner: closeout("The task’s runner is unavailable", 30),
  no_runner: closeout("No runner is available for this item's Closeout", 20),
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
  ...MERGE_WAITS,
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
  usage_pause: wait("Waiting for agent quota", false, null, "retry"),
  runner_setup: queued("Waiting for runner setup"),
  sign_in: queued("Waiting for an agent sign in"),
  code_host_missing: queued("Waiting for the GitHub plugin"),
  admission_failed: queued("Paws could not check whether this work can start. It will try again"),
  policy_outage: queued("Waiting for repository policy", true),
};

export type WaitReason = keyof typeof WAIT_REASONS;
