export const RUNNER_FULL = "no free capacity";

export type PlacementRefusalCode =
  | "no_free_capacity"
  | "account_concurrency_limit"
  | "quota_cooldown"
  | "model_not_offered"
  | "not_yours"
  | "not_signed_in"
  | "auth_expired"
  | "offline"
  | "paused"
  | "upgrading"
  | "pinned_elsewhere"
  | "other";

export type ItemRunnerVerdict = {
  id: string;
  name: string;
  rejection: string | null;
  code?: PlacementRefusalCode;
  hostConfig: "repository" | "sign-in" | null;
  models?: string[];
  cooldown?: { account: string; until: number | null };
};

export type QueueWaitingFor = {
  kind: "slots" | "quota" | "runner";
  text: string;
  until?: number;
  agent?: string;
};

export type ItemRunnerVerdicts = {
  repository: string | null;
  agent: string;
  model?: string | null;
  runners: ItemRunnerVerdict[];
  pinnedRunnerId?: string;
  placementPinnedRunnerId?: string;
  awaitingModelAnswer?: true;
  waitingForMoreMemory?: string;
  noOwnRunner?: true;
  issueVmsOff?: true;
  runnerHold?: { text: string; reminderKey?: string };
};

export type RunnerVerdictsMissingCode =
  | "discard"
  | "settings_unavailable"
  | "admission_pending"
  | "profile_missing"
  | "vm_intake"
  | "vm_disabled_no_runner"
  | "session_missing"
  | "issue_missing"
  | "workspace_missing"
  | "team_missing"
  | "owner_missing"
  | "access_pending"
  | "authority_changed"
  | "unreported";

export type RunnerVerdictsMissing = {
  missing: RunnerVerdictsMissingCode;
  read?: "repository" | "labels";
  access?: "repository" | "workspace";
  denied?: true;
  vmDetail?: string;
};

export type ItemRunnerVerdictsOutcome = ItemRunnerVerdicts | RunnerVerdictsMissing;

export function isRunnerVerdictsMissing(
  outcome: ItemRunnerVerdictsOutcome | null | undefined,
): outcome is RunnerVerdictsMissing {
  return outcome != null && "missing" in outcome;
}

export function runnerVerdictsOnly(
  outcome: ItemRunnerVerdictsOutcome | null | undefined,
): ItemRunnerVerdicts | null {
  return outcome == null || isRunnerVerdictsMissing(outcome) ? null : outcome;
}

export function runnerVerdictsMissing(
  outcome: ItemRunnerVerdictsOutcome | null | undefined,
): RunnerVerdictsMissing | null {
  if (outcome == null) return { missing: "unreported" };
  return isRunnerVerdictsMissing(outcome) ? outcome : null;
}

export function runnerVerdictsMissingLine(
  missing: RunnerVerdictsMissing,
  audience: "full" | "restricted" = "full",
): string | null {
  switch (missing.missing) {
    case "discard":
      return null;
    case "settings_unavailable":
      return "Paws couldn’t load runner settings.";
    case "admission_pending":
      return missing.read === "labels"
        ? "Waiting for issue labels"
        : "Waiting for repository settings";
    case "profile_missing":
      return "The item has no implementer profile";
    case "vm_intake":
      return missing.vmDetail ?? "Waiting for issue VM admission";
    case "vm_disabled_no_runner":
      return "No eligible runner. Issue VMs are off. Pair a runner or ask an admin to enable them.";
    case "session_missing":
      return "Waiting for the issue’s Linear session.";
    case "issue_missing":
      return "The session has no linked issue.";
    case "workspace_missing":
      return "This issue has no linked workspace.";
    case "team_missing":
      return "The issue’s team isn’t linked to the workspace.";
    case "owner_missing":
      return "The issue owner isn’t linked to a workspace member.";
    case "access_pending":
      if (audience === "restricted" || !missing.access) return "Waiting for access";
      if (missing.access === "repository")
        return missing.denied ? "Repository access required" : "Waiting for repository access";
      return missing.denied
        ? "Active workspace membership required"
        : "Waiting for workspace access";
    case "authority_changed":
      return "Rechecking who can run this issue";
    case "unreported":
      return "Runner eligibility has not been reported for this item";
  }
}

export type RunnerHostRefusal = {
  runnerId: string;
  runnerName: string;
  repository: string;
  kind: "repository" | "sign-in";
  agent: string;
};

export function modelUnofferedReason(agent: string, model: string): string {
  return `${agent} doesn't offer ${model}`;
}

export function modelsNotProbedReason(agent: string): string {
  return `${agent} models are not probed yet on this runner`;
}

export function runnerRejectionsLine(details: readonly string[], subject = "this item"): string {
  const lines = [...new Set(details)];
  return `No runner can take ${subject}: ${[
    ...lines.slice(0, 3),
    ...(lines.length > 3 ? [`and ${lines.length - 3} more`] : []),
  ].join("; ")}`;
}

export function missingModelOptions(refusals: readonly { models?: string[] }[]): string[] | null {
  return refusals.length && refusals.every(({ models }) => models !== undefined)
    ? [...new Set(refusals.flatMap(({ models }) => models ?? []))]
    : null;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function quotaCooldownLine(verdicts: ItemRunnerVerdicts): string | null {
  const cooling = verdicts.runners
    .flatMap((runner) => (runner.cooldown ? [runner.cooldown] : []))
    .sort((a, b) => (a.until ?? Infinity) - (b.until ?? Infinity))[0];
  return cooling ? usageLimitLine(verdicts.agent, cooling.until) : null;
}

export function usageLimitLine(agent: string, until: number | null): string {
  const name = `${agent.charAt(0).toUpperCase()}${agent.slice(1)}`;
  if (until === null) return `${name} usage limit reached`;
  const at = new Date(until);
  const time = at.toISOString().slice(11, 16);
  return `${name} usage limit reached until ${DAYS[at.getUTCDay()]} ${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${time} UTC`;
}
