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
