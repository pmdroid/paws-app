import type { WaitReason } from "../core";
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
  check_hold: core,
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
  dependencies: step,
  stopped_dependency: step,
  repository_config: core,
  merge_unavailable: core,
  merge_installation: core,
  merge_plugin: setup,
  ahead: step,
  policy: core,
  flow: step,
  branch_update: step,
  rate_limit: core,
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
const NOT_A_PERSON = new Set(["feedback", "lane"]);

/* Invariant: A code and its numbers, as PAS-5134 saves them beside a wait: `MergeWaitFact` as `fact`, `SlotWait` as `slot`. A wait
 * without one keeps what its reason says. */
export type WaitFact = Readonly<{ code: string; [name: string]: unknown }>;
export function waitFactOf({ fact, slot }: Readonly<Record<string, unknown>>): WaitFact | null {
  const saved = fact ?? slot;
  const code = typeof saved === "object" && saved !== null && "code" in saved ? saved.code : null;
  return typeof code === "string" ? (saved as WaitFact) : null;
}

export function ruleOf(reason: WaitReason, fact: WaitFact | null) {
  return WAITS[reason].who === "outside" && fact && NOT_A_PERSON.has(fact.code)
    ? step
    : WAITS[reason];
}
