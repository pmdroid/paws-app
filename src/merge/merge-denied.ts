import { WAIT_QUESTION } from "../core";
import type { StoredQuestion } from "../questions";
import type { SerialMergeResult } from "./result";

export const RETRY_MERGE = "Retry merge";

export const MERGE_DENIAL_LIMIT = 3;

export const MERGE_REVIEW_REASON = WAIT_QUESTION + "github_review";

export function retriesMerge(question: Pick<StoredQuestion, "options" | "answer">): boolean {
  const answer = (question.answer ?? "").trim().toLowerCase();
  return (
    question.options.includes(RETRY_MERGE) &&
    (answer === "retry" || answer === RETRY_MERGE.toLowerCase())
  );
}

export function refusedForPendingCheck(
  result: Pick<SerialMergeResult, "outcome" | "reason"> | null,
): boolean {
  return (
    result?.outcome === "merge_denied" &&
    /required status check "[^"]*" is (?:queued|in progress|expected)/i.test(result.reason ?? "")
  );
}

export function mergeDeniedQuestion(denial: {
  reason: string | undefined;
  head: string;
  pullUrl: string | null;
}): string {
  return [
    "GitHub refused to merge the pull request.",
    denial.reason ? `GitHub says: ${denial.reason}` : "GitHub gave no reason.",
    ...(denial.pullUrl ? [`Pull request: ${denial.pullUrl}`] : []),
    `Head: ${denial.head}.`,
    "This is usually fixed on GitHub: approve the required review, or change the branch protection or the allowed merge methods.",
    `Then choose ${RETRY_MERGE}, or reply retry, to merge this head again without the agent. Reply with guidance to send the task back to its agent.`,
  ].join("\n\n");
}
