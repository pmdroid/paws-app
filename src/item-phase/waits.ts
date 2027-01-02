import {
  mergeWaitFact,
  slotWait,
  type MergeWaitCode,
  type MergeWaitFact,
  type SlotWait,
  type WaitReason,
} from "../core";
import type { Who } from "./status";

/* Invariant: Who a wait of Paws speaks for. `step`: a step of the work says it itself. `core`: Paws holds the step back, for a
 * queue, a rule, a sign-in or a limit. `person`: somebody can act now. `setup`: an admin has to set something up first. */
export type WaitRule = "step" | "core" | "person" | "setup";

const step = { rule: "step", who: null } as const;
const core = { rule: "core", who: null } as const;
const outside = { rule: "person", who: "outside" } as const;
const starter = { rule: "person", who: "starter" } as const;
const setup = { rule: "setup", who: "admin" } as const;

/* Invariant: Every reason of `WAIT_REASONS`. The type check says when one is missing. */
export const WAITS: Readonly<
  Record<WaitReason, Readonly<{ rule: WaitRule; who: Who["kind"] | null }>>
> = {
  account_concurrency_limit: core,
  offline: core,
  installing: core,
  reviewer_paused: core,
  not_yours: core,
  not_signed_in: core,
  auth_expired: core,
  reviewer_unavailable: core,
  quota_cooldown: core,
  task_runner: core,
  no_runner: core,
  check_hold: step,
  model_not_offered: core,
  verification_runner_fault: core,
  no_free_capacity: core,
  github_unavailable: core,
  github_missing: setup,
  ci: step,
  github_queue: step,
  review: outside,
  review_unreadable: step,
  github_review: outside,
  merge_outcome: step,
  leaving_queue: step,
  dependencies: core,
  stopped_dependency: core,
  repository_config: core,
  merge_unavailable: core,
  merge_installation: core,
  merge_plugin: setup,
  ahead: step,
  policy: core,
  flow: core,
  branch_update: step,
  rate_limit: step,
  push_outage: core,
  start_request: starter,
  head_approval: starter,
  blocked: core,
  project_limit: core,
  project: core,
  cap: core,
  slot: core,
  workspace: core,
  overlap: core,
  paused: core,
  item_clock: core,
  capacity: core,
  model: core,
  runner_fault: core,
  issue_vm: core,
  usage_limit: core,
  usage_pause: core,
  runner_setup: setup,
  sign_in: core,
  code_host_missing: setup,
  admission_failed: core,
  policy_outage: core,
};

/* Why: Paws' merge lane keeps both under the reason `review`, and the agent or the work ahead acts on them, not a person. */
const NOT_A_PERSON = new Set<string>(["feedback", "lane"] satisfies MergeWaitCode[]);

/* Invariant: A wait that saved no code keeps what its reason says. */
export type WaitFact = MergeWaitFact | SlotWait;
export function waitFactOf(detail: Readonly<Record<string, unknown>>): WaitFact | null {
  return mergeWaitFact(detail) ?? slotWait(detail.slot) ?? null;
}

export function ruleOf(reason: WaitReason, fact: WaitFact | null) {
  return WAITS[reason].who === "outside" && fact && NOT_A_PERSON.has(fact.code)
    ? step
    : WAITS[reason];
}

/* Security: The codes of a phase whose text may leave Paws, as it reads for somebody who sees no runner and no issue by name.
 * Every other text stays inside, such as `profile_missing`, which can quote an error. */
const LEAVES_AS_SAID = new Set([
  ...["queued", "runner_queue", "runner_wait", "settings_unavailable", "admission_pending"],
  ...["session_missing", "issue_missing", "workspace_missing", "team_missing", "owner_missing"],
  ...["access_pending", "authority_changed", "unreported"],
  ...["placement", "start_commit", "prompt", "issue", "session_new", "session_restore"],
  ...["agent_working", "tool_wait", "runner_accept", "runner_preparing"],
  ...["running", "recovering", "verifying", "merge_queue", "paused", "manual", "failed"],
  ...["setup_no-runner", "setup_no-agent-account", "setup_sign-in-expired", "setup_workspace-key"],
]);
/* Why: A VM's words have no facts, and an admin read them before the install. */
export const leavesAsSaid = (code: string) =>
  code.startsWith("issue_vm_") || LEAVES_AS_SAID.has(code);
