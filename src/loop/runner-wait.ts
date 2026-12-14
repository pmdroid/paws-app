import type { AgentProfiles } from "../config";
import {
  answeredItemQuestionSteps,
  getRunnerSteps,
  onlineMemberRunnersSteps,
  runnerTestCapacitySteps,
  type Q,
  type RunnerAvailability,
} from "../db";

/** A runner that has not reported for this long is offline, as in placement. */
export const RUNNER_OFFLINE_MS = 60_000;
export const RUNNER_WAIT_ASK_MS = 30 * 60_000;
export const RUNNER_WAIT_POLL_MS = 5_000;
export const MOVE_TO_ANOTHER_RUNNER = "Move to another runner";
export const KEEP_WAITING = "Keep waiting";
export const AGENT_HUNG_REASON = "agent_hung";
export const AGENT_HUNG_RETRY = "Retry";
export const AGENT_HUNG_STOP = "Stop";
export const REVIEWER_MODEL_REASON = "reviewer_model_conflict";

export const MISSING_MODEL_REASON = "missing_model:";
export const missingModelReason = (role: string, agent: string, model: string) =>
  `${MISSING_MODEL_REASON}${role}:${agent}:${model}`;

export function* applyModelAnswersSteps(q: Q, itemId: string, profiles: AgentProfiles) {
  for (const role of ["implementer", "reviewer", "reviewerFallback"] as const) {
    const profile = profiles[role];
    if (!profile) continue;
    let model = profile.model;
    const seen = new Set<string>();
    while (model && !seen.has(model)) {
      seen.add(model);
      const answer = yield* answeredItemQuestionSteps(
        q,
        itemId,
        missingModelReason(role === "implementer" ? role : "reviewer", profile.agent, model),
      );
      if (!answer || answer === "Retry") break;
      model = answer;
    }
    if (model !== profile.model) profiles[role] = { ...profile, model };
  }
  return profiles;
}

export type ReviewerRunner = { agent: string; catalog: string | null };

export function reviewerModelAlternatives(
  implementation: string,
  runners: readonly ReviewerRunner[],
  unsupported: readonly { agent: string; model: string }[],
): string[] {
  const refused = new Set(unsupported.map(({ agent, model }) => `${agent} ${model}`));
  const choices = new Set<string>();
  for (const { agent, catalog } of runners)
    for (const { id } of (JSON.parse(catalog ?? "{}") as { models?: { id: string }[] }).models ??
      [])
      if (![implementation, "default", "auto"].includes(id)) choices.add(`${agent} ${id}`);
  return [...choices].filter((choice) => !refused.has(choice));
}

export function runnerWaitReason(runner: RunnerAvailability | null, now: number): string | null {
  if (runner === null) return null;
  if (runner.revoked || runner.status === "revoked")
    return `Waiting: runner ${runner.name} is revoked. Pair it again on the Runners page.`;
  if (runner.status === "paused")
    return `Waiting: runner ${runner.name} is paused. Resume it on the Runners page.`;
  if (runner.lastSeenAt === null || runner.lastSeenAt <= now - RUNNER_OFFLINE_MS)
    return `Waiting: runner ${runner.name} is offline. Start it again so it reconnects.`;
  return null;
}

export function* checksFitElsewhereSteps(
  q: Q,
  runnerId: string,
  need: { cpus: number; memoryGb: number },
  now: number,
) {
  const fits = (capacity: { cpus: number; memoryGb: number }) =>
    need.cpus <= capacity.cpus && need.memoryGb <= capacity.memoryGb;
  const workspaceId = (yield* getRunnerSteps(q, runnerId))?.workspaceId;
  if (fits(yield* runnerTestCapacitySteps(q, runnerId))) return false;
  for (const runner of yield* onlineMemberRunnersSteps(q, now - RUNNER_OFFLINE_MS))
    if (runner.workspaceId === workspaceId && fits(yield* runnerTestCapacitySteps(q, runner.id)))
      return true;
  return false;
}

export function movesToAnotherRunner(answer: string): boolean {
  return /\b(move|another runner)\b/i.test(answer);
}

export type RunnerWaitQuestion = {
  answer(): string | null | Promise<string | null>;
  cancel(): void | Promise<void>;
};

/**
 * Holds Closeout before it sends work to a paused, revoked or offline runner.
 * Waiting is not an attempt. The reason is shown once per change, and after
 * `askAfterMs` the team is asked whether to move the task or keep waiting.
 */
export async function waitForRunner(input: {
  runner(): RunnerAvailability | null | Promise<RunnerAvailability | null>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** The reason to show on the waiting step, or null once the wait ends. */
  waiting(reason: string | null): unknown;
  notify(reason: string): void;
  ask(runner: RunnerAvailability, reason: string): RunnerWaitQuestion | Promise<RunnerWaitQuestion>;
  asked?(): Promise<RunnerWaitQuestion | null>;
  askAfterMs?: number;
  pollMs?: number;
}): Promise<"available" | "move"> {
  const askAfterMs = input.askAfterMs ?? RUNNER_WAIT_ASK_MS;
  const pollMs = input.pollMs ?? RUNNER_WAIT_POLL_MS;
  let shown: string | null = null;
  let since = 0;
  let question = (await input.asked?.()) ?? undefined;
  try {
    for (;;) {
      const runner = await input.runner();
      const reason = runnerWaitReason(runner, input.now());
      if (runner === null || reason === null) return "available";
      if (shown === null) since = input.now();
      if (reason !== shown) {
        shown = reason;
        await input.waiting(reason);
        input.notify(reason);
      }
      const answer = (await question?.answer()) ?? null;
      if (answer !== null) {
        if (movesToAnotherRunner(answer)) return "move";
        question = undefined;
        since = input.now();
      }
      if (question === undefined && input.now() - since >= askAfterMs)
        question = await input.ask(runner, reason);
      await input.sleep(pollMs);
    }
  } finally {
    if (shown !== null) await input.waiting(null);
    if (question !== undefined && (await question.answer()) === null) await question.cancel();
  }
}
