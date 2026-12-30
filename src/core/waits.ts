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

export const WAIT_REASONS = {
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
