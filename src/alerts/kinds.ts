export const ALERT_KINDS = [
  { id: "agent_quota_exhausted", label: "Agent usage limit reached" },
  { id: "closeout_check_hold", label: "Closeout check failures are holding fix rounds" },
  { id: "dead_outbox", label: "Outbox delivery failed permanently" },
  { id: "deploy_lag", label: "Paws deployment is behind" },
  { id: "fix_rounds_spent", label: "Repeated Closeout fix rounds" },
  { id: "github_budget_low", label: "GitHub API budget is low" },
  { id: "idle_capacity", label: "Runner slots are idle" },
  { id: "intake_backlog", label: "Linear intake is backed up" },
  { id: "issue_vm_oversize", label: "A repository requests an issue VM larger than available" },
  { id: "merge_stalled", label: "Merge queue is stalled" },
  { id: "orphaned_blocker", label: "A blocker has no active Paws item" },
  { id: "overlap_hold_stuck", label: "File overlap blocker has stalled" },
  { id: "paws_overloaded", label: "Paws is overloaded" },
  { id: "question_burst", label: "Several open questions have the same reason" },
  { id: "question_infra", label: "An open question reports an infrastructure fault" },
  { id: "repeated_failure", label: "An item repeatedly failed with the same error" },
  { id: "resume_waiting", label: "Work waited over five minutes for a runner slot" },
  { id: "reviewer_failure", label: "Reviews are repeatedly failing" },
  { id: "runner_behind", label: "Runner is behind the latest release" },
  { id: "runner_disk_low", label: "Runner filesystem is low on space or inodes" },
  { id: "runner_http_4xx", label: "Runner route is returning client errors" },
  { id: "runner_pinned_backlog", label: "Queued items are waiting for a pinned runner" },
  { id: "running_over_capacity", label: "Running items exceed runner capacity" },
  { id: "running_without_runner", label: "Running items lack a runner lease or progress" },
  { id: "shared_check_failure", label: "The same test failed on multiple items" },
  { id: "shared_failure_cause", label: "The same error affected multiple items" },
  { id: "startup_pause", label: "New starts are paused for a repository" },
  { id: "test_timeouts", label: "Closeout tests repeatedly timed out" },
] as const;

export function alertKind(id: string): string {
  return id.split(":", 1)[0]!;
}
