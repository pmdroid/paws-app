import { isImplementer } from "../config";
import type { StoredQuestion } from "../questions";
import type { RecoveryBudgetExhausted } from "../core";

export const RETRY_ANOTHER_AGENT = "Retry on another agent";
export const RECOVERY_BUDGET_REASON = "recovery_budget";

export function recoveryRetryAgent(question: StoredQuestion) {
  const option = question.options.find(
    (entry) => typeof entry !== "string" && entry.label === RETRY_ANOTHER_AGENT,
  );
  if (!option || typeof option === "string") return undefined;
  const answer = question.answer?.trim().toLowerCase();
  if (answer !== option.value.toLowerCase() && answer !== RETRY_ANOTHER_AGENT.toLowerCase())
    return undefined;
  const agent = option.value.slice(RETRY_ANOTHER_AGENT.length + 2, -1);
  return isImplementer(agent) ? agent : undefined;
}

export function recoveryBudgetQuestion(
  identifier: string,
  budget: RecoveryBudgetExhausted,
  wipCommit: string | null,
  branch: string,
  anotherAgent?: string,
): string {
  const why = budget.repeated
    ? "The same failure happened twice in a row on different runners or accounts, so Paws stopped early."
    : "That's as many as Paws tries on its own.";
  const attempts = budget.stops.map(
    (stop, index) => `${index + 1}. ${stop.where}: ${stop.reason.trim()}`,
  );
  const saved = wipCommit
    ? `The work is saved at WIP commit ${wipCommit} on \`${branch}\`.`
    : `No WIP commit was saved yet; the branch is \`${branch}\`.`;
  return [
    `${identifier} stopped after ${budget.attempts} attempts. ${why}`,
    attempts.join("\n"),
    saved,
    anotherAgent
      ? `Choose Retry, Retry on another agent (${anotherAgent}), or Stop.`
      : "Choose Retry to try again with a fresh recovery budget, or Stop.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
