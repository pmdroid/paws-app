import type { Readiness } from "../plugins";
import type { WaitRecord } from "../db";
import { githubQueueLine, mergeWaitFact } from "../core";
import type { MergeDecision, UnreadPart } from "./decide";
import type { MergeWait } from "./wait";

/* Why: A question, a limit and a failed merge reach somebody who sees no status, so they say in full
 * what Paws waited for. This is the only place that words it, and no decision reads it.
 */
const UNSHOWN = {
  rules: "Waiting for GitHub to show the merge rules.",
  behind: "Waiting for GitHub to show whether the branch is behind.",
  merges: "Waiting for GitHub to say whether the pull request merges.",
} satisfies Record<NonNullable<Readiness["unshown"]>, string>;

const UNREAD: Record<UnreadPart | "queue" | "main", string> = {
  checks: "GitHub CI and review threads",
  missingRuns: "its workflow runs",
  baseChecks: "the checks of its base branch",
  openThreads: "its review threads",
  rules: "the rules of its base branch",
  review: "its reviews",
  behindBase: "whether its branch is behind",
  queue: "the GitHub merge queue",
  main: "main to check the merge result's Closeout policy. Trying again",
};

const list = (names: readonly string[]) => names.join(", ");
const namesOf = (checks: readonly { name: string }[] = []) => list(checks.map(({ name }) => name));

function besideWords({ skipped, failed, running }: NonNullable<Readiness["beside"]>): string {
  return [
    skipped > 0
      ? ` ${skipped} skipped ${skipped === 1 ? "check counts" : "checks count"} as passed.`
      : "",
    failed.length > 0
      ? ` ${list(failed)} failed and ${failed.length === 1 ? "isn't" : "aren't"} required.`
      : "",
    running.length > 0
      ? ` ${list(running)} ${running.length === 1 ? "is" : "are"} still running and ${running.length === 1 ? "isn't" : "aren't"} required.`
      : "",
  ].join("");
}

const threadWords = (open: number, links: readonly string[]) =>
  `Waiting for ${open} unresolved review thread${open === 1 ? "" : "s"}${links.length ? `: ${links.join(" ")}` : ""}`;

export function ciWords(ci: Readiness): string {
  if (ci.outcome === "sha_moved") return "pull request head changed before merge";
  if (ci.outcome === "blocked")
    return {
      unreadable: "could not read GitHub CI and review threads",
      closed: "pull request is no longer open",
      cancelled: "merge cancelled",
    }[ci.why];
  if (ci.failedChecks)
    return ci.waitingChecks?.length
      ? `CI failed: ${namesOf(ci.failedChecks)}; waiting for ${namesOf(ci.waitingChecks)} to finish (up to 20 min)`
      : "CI failed on the candidate commit";
  if (ci.pullRunMissing) {
    const { workflows, head } = ci.pullRunMissing;
    return `CI didn't report: GitHub started no pull_request run of ${list(workflows)} for ${head.slice(0, 7)} within 10 min. Push again or re-run CI.`;
  }
  if (ci.unshown) return UNSHOWN[ci.unshown];
  if (ci.threads) return threadWords(ci.threads.length, ci.threads);
  return ci.waitingFor?.length
    ? `Waiting for checks: ${list(ci.waitingFor)}.${ci.beside ? besideWords(ci.beside) : ""}`
    : "Waiting for CI on the candidate commit.";
}

export function decisionWords(
  decision: Exclude<MergeDecision<"merge" | "queue">, { outcome: "ready" }>,
): string {
  if (decision.outcome !== "blocked") return ciWords(decision.ci);
  switch (decision.why) {
    case "draft":
      return "Pull request is still a draft.";
    case "closed":
      return "pull request is no longer open";
    case "unreadable":
      return `could not read ${UNREAD[decision.unread ?? "checks"]}`;
    case "review":
      return decision.changesRequested
        ? "Changes were requested on the pull request."
        : "Waiting for an approving review on the pull request.";
    case "conflict":
      return "GitHub reports the pull request conflicts";
    case "queue_required":
      return "Changes must be made through the merge queue.";
    case "behind":
      return "GitHub refused the merge: the branch is behind main";
  }
}

/* Invariant: What the question about a slow CI and the end of a merge that took too long say. */
export function slowWords(wait: MergeWait, repository: string): string {
  const { line, githubQueue, unread, checkPending, head } = wait;
  if (line !== undefined) return line;
  if (githubQueue?.queued) return githubQueueLine(repository, githubQueue.position ?? null);
  if (unread) return `Could not read ${UNREAD[unread]}.`;
  if (checkPending && head)
    return `GitHub refused the merge because a required check has not finished. Waiting for CI on ${head.slice(0, 7)}.`;
  return ciWords(wait.ci ?? { outcome: "pending", noChecks: true });
}

/* Why: Only the question after the deadline names these, so they are kept beside the fact that the status reads. */
export type ReviewAsks = Readonly<{
  threads?: readonly string[];
  comment?: true;
  checks?: Readonly<{ head: string; names: readonly string[] }>;
}>;

/* Invariant: What the question about a review that nobody gave says. A wait that only Paws can word has its own line. */
export function reviewWords(
  { line, reason, detail }: Pick<WaitRecord, "line" | "reason" | "detail">,
  pull: { number: number; repository: string } | null,
): string {
  if (line) return line;
  if (reason === "review_unreadable") return "Could not read the pull request's reviews.";
  const fact = mergeWaitFact(detail);
  const { threads = [], comment, checks } = (detail.asks ?? {}) as ReviewAsks;
  switch (fact?.code) {
    case "threads":
      return threadWords(fact.open, threads);
    case "by_hand":
      return "Checks passed. Waiting for a person to merge this pull request in GitHub.";
    case "feedback":
      return comment
        ? "A comment on the issue goes to the agent before this pull request merges."
        : checks
          ? `Waiting for review checks on ${checks.head.slice(0, 7)}: ${list(checks.names)}.`
          : "Requested changes go back to the agent before this pull request merges.";
  }
  const changes = fact?.code === "changes_requested";
  const what = changes ? "Changes were requested" : "Waiting for an approving review";
  if (fact && "queue" in fact && pull && reason !== "github_review")
    return `${what} on pull request #${pull.number}. It joins the ${pull.repository} merge queue once approved.`;
  return `${what} on the pull request.${changes && reason !== "github_review" ? " It merges once approved." : ""}`;
}
