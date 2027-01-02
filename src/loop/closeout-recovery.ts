import {
  getLinkAskSteps,
  humanRetryBaselineSteps,
  listCloseoutBypassChecksSteps,
  listCloseoutRecoveriesSteps,
  type CloseoutRecovery,
  type Db,
} from "../db";
import type { CloseoutBypass } from "../closeout";
import { COMMIT_LOOKUP_UNREACHABLE } from "../closeout-spec";
import type { SavedWorkRewritten } from "../core";
import { getQuestionSteps, type StoredQuestion } from "../questions";

export const RETRY_CLOSEOUT = "Retry Closeout";
export const RETRY_REVIEW = "Retry review";

export const NO_SESSION_MODEL =
  "Candidate has no recorded ACP session model; restart implementation";

export const RESTART_IMPLEMENTATION = "Restart implementation";

export const POLICY_LOADS_ANSWER = "Answered by Paws: the policy on main loads again at";

export function githubUnreachable(help: { summary: string }, error?: string): boolean {
  return [help.summary, error ?? ""].some((text) => text.includes(COMMIT_LOOKUP_UNREACHABLE));
}

export function retriesCloseout(question: Pick<StoredQuestion, "options" | "answer">): boolean {
  const answer = (question.answer ?? "").trim().toLowerCase();
  if (question.options.includes(RETRY_REVIEW))
    return answer === "retry" || answer === RETRY_REVIEW.toLowerCase();
  return (
    question.options.includes(RETRY_CLOSEOUT) &&
    (answer === "retry" ||
      answer === RETRY_CLOSEOUT.toLowerCase() ||
      answer.startsWith(POLICY_LOADS_ANSWER.toLowerCase()))
  );
}

export async function recoveryOptions(
  store: Db,
  itemId: string,
): Promise<{
  retryBaseline: readonly string[];
  bypasses: CloseoutBypass[];
  /* Invariant: The commits at which a person let a broken rule pass. */
  rulesAllowedAt: readonly string[];
}> {
  const rulesAllowedAt = new Set<string>();
  const retryBaseline = new Set<string>(await store.run((q) => humanRetryBaselineSteps(q, itemId)));
  const bypasses: CloseoutBypass[] = [];
  // Security: Only a person authorizes fresh check attempts or a bypass. Rebases retain failures.
  for (const recovery of await store.run((q) => listCloseoutRecoveriesSteps(q, itemId))) {
    const linkAsk = await store.run((q) => getLinkAskSteps(q, recovery.questionId));
    if (linkAsk === null) {
      // Security: A reply in Linear is guidance, whatever it says. It never bypasses a check.
      const question =
        recovery.answer === null
          ? null
          : await store.run((q) => getQuestionSteps(q, recovery.questionId));
      if (recovery.answeredBy !== null && question !== null && !retriesCloseout(question))
        for (const key of recovery.retryBaseline) retryBaseline.add(key);
      continue;
    }
    if (
      linkAsk.decision === "changes" ||
      linkAsk.decision === "rethink" ||
      (linkAsk.decision === "continue" && !linkAsk.rounds?.early) ||
      linkAsk.decision === "split" ||
      linkAsk.closedReason === "guidance"
    )
      for (const key of recovery.retryBaseline) retryBaseline.add(key);
    if (linkAsk.decision !== "approve") continue;
    const answeredAt = (await store.run((q) => getQuestionSteps(q, recovery.questionId)))
      ?.answeredAt;
    for (const check of await store.run((q) =>
      listCloseoutBypassChecksSteps(q, recovery.questionId),
    ))
      if (check.approvedBy !== null && check.reason !== null && check.approvedAt !== null) {
        // Why: A check that was saved without its kind can be a rule.
        if (check.kind === "rule" || check.kind === "") rulesAllowedAt.add(recovery.head);
        bypasses.push({
          questionId: recovery.questionId,
          taskId: recovery.taskId,
          base: recovery.base,
          head: recovery.head,
          policyDigest: recovery.policyDigest,
          checkIds: [check.checkId],
          actor: check.approvedBy,
          ...(check.approvedByName ? { actorName: check.approvedByName } : {}),
          reason: check.reason,
          at: answeredAt ?? check.approvedAt,
        });
      }
  }
  return {
    retryBaseline: [...retryBaseline],
    bypasses,
    rulesAllowedAt: [...rulesAllowedAt],
  };
}

export const PREPARATION_FAILED = "Agent preparation failed";

export const START_OVER_FROM_MAIN = "Start over from main";

const REWRITTEN = new RegExp(
  `^${PREPARATION_FAILED}: the saved work branch was rewritten at ([a-f0-9]{40})`,
);

export function rewrittenSummary(error: SavedWorkRewritten): string {
  return `${PREPARATION_FAILED}: the saved work branch was rewritten at ${error.tip}.\n${error.message}`;
}

export function rewrittenOptions(summary: string): string[] | undefined {
  const tip = REWRITTEN.exec(summary)?.[1];
  return tip ? [`Continue from ${tip.slice(0, 7)}`, START_OVER_FROM_MAIN] : undefined;
}

export function rewrittenRestart(summary: string, answer: string | null) {
  const [cont, main] = rewrittenOptions(summary) ?? [];
  const choice = (answer ?? "").trim().toLowerCase();
  const tip = REWRITTEN.exec(summary)?.[1];
  if (tip && choice === cont?.toLowerCase()) return { tip };
  return choice === main?.toLowerCase() ? ("main" as const) : undefined;
}

export function recoveryQuestion(
  recovery: Omit<CloseoutRecovery, "questionId" | "answer" | "answeredBy">,
  error?: string,
): string {
  const unsupported =
    /\.ya?ml: \S* ?must NOT have additional properties \('([^']+)' was unexpected\)/.exec(
      recovery.summary,
    )?.[1];
  const rewritten = rewrittenOptions(recovery.summary);
  if (rewritten)
    return [
      "The saved work branch was rewritten.",
      recovery.summary.slice(recovery.summary.indexOf("\n") + 1),
      `Choose **${rewritten[0]}** to keep the branch as it is now, or **${START_OVER_FROM_MAIN}** to reset it to main and start the task again.`,
    ].join("\n\n");
  if (recovery.summary.startsWith(PREPARATION_FAILED))
    return [
      "Agent preparation needs your help.",
      ...(error ? [error] : []),
      recovery.summary,
      "Paws could not prepare the agent before it started, so there is no candidate to verify yet.",
      "Reply retry or with guidance to start the task again on its configured agent.",
    ].join("\n\n");
  return [
    "Closeout needs your help.",
    ...(unsupported
      ? [
          `The Closeout policy on origin/main uses \`${unsupported}\`, which this version of Paws does not support. Update Paws, then reply retry.`,
        ]
      : []),
    ...(error ? [error] : []),
    recovery.summary,
    `Base: ${recovery.base}. Head: ${recovery.head}. Policy: ${recovery.policyDigest || "unavailable"}.`,
    githubUnreachable(recovery, error)
      ? "Waiting can fix this and the agent can't: retry Closeout once GitHub answers, or stop."
      : "Reply with guidance to send the task back to its configured agent and authorize a new round with the same Closeout retry limit.",
    ...(recovery.failedChecks.length
      ? [
          `A failed check (${recovery.failedChecks.join(", ")}) is bypassed only on the item page in Paws, which needs PAWS_PUBLIC_URL. A reply here cannot bypass a check.`,
        ]
      : []),
  ].join("\n\n");
}
