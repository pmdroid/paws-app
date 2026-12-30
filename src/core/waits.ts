export const HOLD_REASONS = [
  "blocked",
  "project",
  "cap",
  "slot",
  "workspace",
  "overlap",
  "paused",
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

export const WAIT_REASONS = {
  start_request: reminder("Waiting for a person to start the work"),
  head_approval: reminder("Waiting for approval of the commit"),
  blocked: wait("blocked by another issue"),
  project: wait("its project has not released it yet"),
  cap: wait("its owner already runs the most tasks at once"),
  slot: wait("no free slot on any runner"),
  workspace: wait("its workspace is not ready"),
  overlap: wait("waiting for other work that changes the same files to merge"),
  paused: wait("new starts in its repository are paused"),
  item_clock: wait("Waiting for work to start"),
  queue_clock: wait("Waiting in the queue"),
  capacity: wait("Waiting for a runner"),
  policy_outage: wait("Waiting for repository policy", true),
};

export type WaitReason = keyof typeof WAIT_REASONS;
