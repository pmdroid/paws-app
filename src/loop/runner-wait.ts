import { CLOSEOUT_WAITS, RETRY_NEW_VM, sameModel } from "../core";
import { vmRetryWarning } from "./vm-retry";
import type { AgentProfiles } from "../config";
import {
  answeredItemQuestionSteps,
  getWorkItemSteps,
  hasLiveIssueVm,
  latestItemIssueVmSteps,
  runRunnerAvailabilitySteps,
  runnerTestCapacitySteps,
  type Q,
  type RunnerAvailability,
} from "../db";

export const RUNNER_OFFLINE_MS = 60_000;
export const RUNNER_WAIT_ASK_MS = CLOSEOUT_WAITS.task_runner.deadlineAfter;
export const RUNNER_WAIT_POLL_MS = 5_000;
export const KEEP_WAITING = "Keep waiting";
export const AGENT_HUNG_REASON = "agent_hung";
export const AGENT_HUNG_RETRY = "Retry";
export const AGENT_HUNG_STOP = "Stop";

export const MISSING_MODEL_REASON = "missing_model:";
export const missingModelReason = (role: string, agent: string, model: string) =>
  `${MISSING_MODEL_REASON}${role}:${agent}:${model}`;

export function* applyModelAnswersSteps(q: Q, itemId: string, profiles: AgentProfiles) {
  for (const role of ["implementer", "reviewer"] as const) {
    const profile = profiles[role];
    let model = profile.model;
    const seen = new Set<string>();
    while (model && !seen.has(model)) {
      seen.add(model);
      const answer = yield* answeredItemQuestionSteps(
        q,
        itemId,
        missingModelReason(role, profile.agent, model),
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
      if (!["default", "auto"].includes(id) && !sameModel(implementation, id))
        choices.add(`${agent} ${id}`);
  return [...choices].filter((choice) => !refused.has(choice));
}

type WaitingRunner = RunnerAvailability & { issueVm?: boolean };

export function* closeoutRunnerSteps(q: Q, itemId: string, runId: string) {
  const runner = yield* runRunnerAvailabilitySteps(q, runId);
  if (!runner) return null;
  const vm = yield* latestItemIssueVmSteps(q, itemId);
  // Why: The work gets another machine, so nothing waits for the one that ran it.
  if (vm && (!hasLiveIssueVm(vm) || vm.runnerId !== runner.id)) return null;
  return { ...runner, issueVm: vm !== null };
}

export function* runnerWaitQuestionSteps(q: Q, itemId: string, runId: string, minutes: number) {
  const item = yield* getWorkItemSteps(q, itemId);
  const runner = yield* closeoutRunnerSteps(q, itemId, runId);
  const subject = runner?.issueVm
    ? "The issue VM's runner"
    : runner && !runner.revoked && runner.status !== "revoked"
      ? `Runner ${runner.name}`
      : "The removed runner";
  const body = `${subject} has been unavailable for ${minutes} minutes, so Closeout for ${item?.key} has not started.`;
  return {
    version: item?.version,
    body: runner?.issueVm
      ? `${body} Retry in a new VM, or keep waiting? ${vmRetryWarning(item?.checkpoint?.wipCommit)}`
      : `${body} Keep waiting?`,
    options: runner?.issueVm ? [RETRY_NEW_VM, KEEP_WAITING] : [KEEP_WAITING],
  };
}

export function runnerWaitReason(runner: WaitingRunner | null, now: number): string | null {
  if (runner === null) return null;
  if (runner.issueVm) {
    if (runner.revoked || runner.status === "revoked")
      return "Waiting: the issue VM's runner was removed.";
    if (runner.status === "paused") return "Waiting: the issue VM's runner is paused.";
    if (runner.lastSeenAt === null || runner.lastSeenAt <= now - RUNNER_OFFLINE_MS)
      return "Waiting: the issue VM's runner is offline.";
    return null;
  }
  if (runner.revoked || runner.status === "revoked")
    return "Waiting for a runner. The previous runner was removed.";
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
  candidates: readonly { id: string }[],
) {
  function* fits(id: string) {
    const capacity = yield* runnerTestCapacitySteps(q, id);
    return need.cpus <= capacity.cpus && need.memoryGb <= capacity.memoryGb;
  }
  if (yield* fits(runnerId)) return false;
  for (const { id } of candidates) if (id !== runnerId && (yield* fits(id))) return true;
  return false;
}

export type RunnerWaitQuestion = {
  answer(): string | null | Promise<string | null>;
  cancel(available: boolean): void | Promise<void>;
};

export async function waitForRunner(input: {
  runner(): WaitingRunner | null | Promise<WaitingRunner | null>;
  now(): number;
  sleep(ms: number): Promise<void>;
  waiting(reason: string | null): unknown;
  deadline?(reason: string, at: number): Promise<number>;
  notify(reason: string): void;
  ask(runner: RunnerAvailability, reason: string): RunnerWaitQuestion | Promise<RunnerWaitQuestion>;
  asked?(): Promise<RunnerWaitQuestion | null>;
  askAfterMs?: number;
  pollMs?: number;
}): Promise<"available" | "replaced"> {
  const askAfterMs = input.askAfterMs ?? RUNNER_WAIT_ASK_MS;
  const pollMs = input.pollMs ?? RUNNER_WAIT_POLL_MS;
  let shown: string | null = null;
  let deadline = 0;
  let available = false;
  let question = (await input.asked?.()) ?? undefined;
  try {
    for (;;) {
      const answer = (await question?.answer()) ?? null;
      if (answer === RETRY_NEW_VM) return "replaced";
      const runner = await input.runner();
      const reason = runnerWaitReason(runner, input.now());
      if (runner === null || reason === null) {
        available = true;
        return "available";
      }
      if (reason !== shown || answer !== null) {
        const at = shown === null || answer !== null ? input.now() + askAfterMs : deadline;
        deadline = input.deadline ? await input.deadline(reason, at) : at;
      }
      if (reason !== shown) {
        shown = reason;
        await input.waiting(reason);
        input.notify(reason);
      }
      if (answer !== null) {
        question = undefined;
      }
      if (question === undefined && input.now() >= deadline)
        question = await input.ask(runner, reason);
      await input.sleep(pollMs);
    }
  } finally {
    if (shown !== null) await input.waiting(null);
    if (question !== undefined && (await question.answer()) === null)
      await question.cancel(available);
  }
}
