import { type RunnerRepositoryRefusal } from "../core";
import {
  applyWorkCommandSteps,
  getWorkItemSteps,
  pendingRestartHandoffSteps,
  type Q,
  type Steps,
} from "../db";
import type { StoredQuestion } from "../questions";
import { restartSteps } from "./operations";

export const RUNNER_REPOSITORY_RETRY = "Retry";
export const RUNNER_REPOSITORY_STOP = "Stop";
export const RUNNER_REPOSITORY_REASON = "repository_not_allowed";
export const RUNNER_HOST_CONFIG = "/etc/paws-runner/config.json";

export function runnerRepositoryQuestion(
  repository: string,
  refusals: readonly RunnerRepositoryRefusal[],
  runnersUrl: string,
): string {
  const lines = refusals.map((refusal) => {
    const allows = refusal.allowed.length
      ? `allows only ${refusal.allowed.join(", ")}`
      : "allows no repository";
    const page = `${runnersUrl.replace(/\/$/, "")}/${encodeURIComponent(refusal.runnerId)}`;
    return refusal.code === "repository_host"
      ? `${refusal.runnerName} ${allows} in its host config (\`${RUNNER_HOST_CONFIG}\`, \`allowedRepositories\`). Add ${repository} there, or remove \`allowedRepositories\` so the [runner's page](${page}) in Paws decides, then restart \`paws-runner.service\`.`
      : `${refusal.runnerName} ${allows} on its [runner's page](${page}) in Paws. Allow ${repository} there.`;
  });
  return [
    `No runner can run ${repository}.`,
    ...lines,
    `Then reply **${RUNNER_REPOSITORY_RETRY}**, or **${RUNNER_REPOSITORY_STOP}** to cancel.`,
  ].join("\n\n");
}

export function* answerRunnerRepositorySteps(
  q: Q,
  question: StoredQuestion,
  now: number,
  self: string | undefined,
  notifications: { ready: boolean },
): Steps<void> {
  const item = yield* getWorkItemSteps(q, question.itemId);
  if (!item || (item.state !== "awaiting_input" && item.state !== "queued") || item.cancelRequested)
    return;
  if (/^\s*stop\b/i.test(question.answer ?? "")) {
    yield* applyWorkCommandSteps(
      q,
      {
        ...{ type: "cancel", itemId: item.id, requestedAt: now },
        source: item.issue?.provider ?? "dashboard",
      },
      now,
      undefined,
      {},
      self,
      notifications,
    );
    return;
  }
  const { handoff, spendSplit } = yield* pendingRestartHandoffSteps(q, item.id);
  const restarted = yield* restartSteps(q, item, {
    reason: "follow_up",
    body: spendSplit && handoff ? handoff : "Retry runner placement.",
    ...(spendSplit ? { carried: { spendSplit } } : {}),
    jobKey: `runner-repository:${question.id}`,
    now,
  });
  if (restarted?.armed) notifications.ready = true;
}
