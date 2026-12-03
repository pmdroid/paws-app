import type { RecoveryBudgetExhausted } from "../core";

export const RECOVERY_BUDGET_REASON = "recovery_budget";

export function recoveryBudgetQuestion(
  identifier: string,
  budget: RecoveryBudgetExhausted,
  wipCommit: string | null,
  branch: string,
): string {
  const why = budget.repeated
    ? "The same failure happened twice in a row on different runners, so Paws stopped early."
    : "That's as many as Paws tries on its own.";
  const attempts = budget.stops.map(
    (stop, index) => `${index + 1}. ${stop.where}: ${stop.reason.trim()}`,
  );
  const saved = wipCommit
    ? `The work is saved at WIP commit ${wipCommit.slice(0, 12)} on \`${branch}\`.`
    : `No WIP commit was saved yet; the branch is \`${branch}\`.`;
  return [
    `${identifier} stopped after ${budget.attempts} attempts. ${why}`,
    attempts.join("\n"),
    saved,
    "Choose Retry to try again with a fresh recovery budget, or Stop.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
