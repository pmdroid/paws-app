export const RUNNER_FULL = "no free capacity";

export type ItemRunnerVerdict = {
  id: string;
  name: string;
  rejection: string | null;
  hostConfig: "repository" | "sign-in" | null;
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
};

export type RunnerHostRefusal = {
  runnerId: string;
  runnerName: string;
  repository: string;
  kind: "repository" | "sign-in";
  agent: string;
};

export function heldPinRunnerId(verdicts: ItemRunnerVerdicts | null): string | undefined {
  if (!verdicts) return undefined;
  if (verdicts.pinnedRunnerId) return verdicts.pinnedRunnerId;
  return verdicts.runners.find((pin) =>
    verdicts.runners.some((other) => other.rejection === `run pinned to ${pin.name}`),
  )?.id;
}

export function modelUnofferedReason(agent: string, model: string): string {
  return `${agent} does not offer ${model}`;
}

export function noRunnerOffersLine(verdicts: ItemRunnerVerdicts): string | null {
  const { agent, model, runners } = verdicts;
  return model &&
    runners.some((runner) => runner.rejection === modelUnofferedReason(agent, model)) &&
    !runners.some((runner) => runner.rejection === null || runner.rejection === RUNNER_FULL)
    ? `No runner offers ${agent} ${model}`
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
