type WaitKind = "new" | "starting" | "leaving" | "other";

/* Why: `new` has no VM yet, `starting` has one that can't take work so far, and `leaving` waits for its old one to go. */
const VM_WAITS = {
  no_provider: "new",
  provider_held: "new",
  no_free_provider: "new",
  not_allowed: "new",
  refused: "new",
  member_limit: "new",
  workspace_limit: "new",
  host_offline: "new",
  host_full: "new",
  too_large: "new",
  reading_requirements: "new",
  unreadable_requirements: "new",
  listed_providers: "new",
  creating: "starting",
  installing_agent: "starting",
  finishing: "starting",
  starting: "starting",
  waking: "starting",
  replacing: "starting",
  provider_disabled: "starting",
  runner_inactive: "starting",
  runner_offline: "starting",
  deleting_old: "leaving",
  draining: "other",
  plugin_missing: "other",
} as const satisfies Record<string, WaitKind>;

export type IssueVmWaitCode = keyof typeof VM_WAITS;
type LimitCode = "member_limit" | "workspace_limit";

/* Invariant: Why an item waits for its issue VM, with its numbers. Code and pages read this and never the line beside it, which is only for people. */
export type IssueVmWait = Readonly<
  { code: Exclude<IssueVmWaitCode, LimitCode> } | { code: LimitCode; inUse: number; limit: number }
>;
/* Why: A slot hold without one waits for anything else, or is from before the codes. Both count as an ordinary wait. */
export type SlotWait = IssueVmWait | Readonly<{ code: "free_runner" }>;

export const ISSUE_VM_WAIT_CODES = Object.keys(VM_WAITS) as readonly IssueVmWaitCode[];
export const ISSUE_VM_WAIT = "Waiting for an issue VM: ";

export function slotWait(saved: unknown): SlotWait | undefined {
  const code = typeof saved === "object" && saved !== null && "code" in saved ? saved.code : null;
  return typeof code === "string" && (code === "free_runner" || Object.hasOwn(VM_WAITS, code))
    ? (saved as SlotWait)
    : undefined;
}

export function issueVmWaitOf(wait: SlotWait | undefined): IssueVmWait | undefined {
  return wait && wait.code !== "free_runner" ? wait : undefined;
}

export function issueVmWaitKind(wait: SlotWait | undefined): WaitKind | null {
  const vm = issueVmWaitOf(wait);
  return vm ? VM_WAITS[vm.code] : null;
}
