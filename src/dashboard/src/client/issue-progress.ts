import type {
  StatusCheck,
  StatusCloseoutAttempt,
  StatusItem,
  StatusMergeOutcome,
  StatusVerdict,
} from "../contract";
import { attemptsOf } from "./closeout";
import { esc, safeHref, utcClock } from "./format";
import { detailGlyph } from "./issue-detail";

export type CheckProgressKind =
  | "pending"
  | "running"
  | "passed"
  | "failed"
  | "inconclusive"
  | "stale"
  | "skipped";

export interface CheckProgress {
  kind: CheckProgressKind;
  label: string;
}

const KIND_LABELS: Record<CheckProgressKind, string> = {
  pending: "Pending",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  inconclusive: "Inconclusive",
  stale: "Stale",
  skipped: "Skipped",
};

const ORDER: Record<CheckProgressKind, number> = {
  failed: 0,
  inconclusive: 1,
  running: 2,
  pending: 3,
  stale: 4,
  passed: 5,
  skipped: 6,
};

export function checkProgress(check: StatusCheck, stale: boolean): CheckProgress {
  const decided = check.approval?.state;
  if (stale && check.state !== "pending" && check.state !== "running")
    return { kind: "stale", label: KIND_LABELS.stale };
  if (decided === "approved" || decided === "bypassed")
    return { kind: "passed", label: decided === "approved" ? "Approved" : "Bypassed" };
  if (check.kind === "verify" && (check.state === "blocked" || check.state === "exhausted"))
    return { kind: "inconclusive", label: check.state === "blocked" ? "Blocked" : "Exhausted" };
  switch (check.state) {
    case "pending":
    case "running":
    case "passed":
    case "skipped":
    case "failed":
      return { kind: check.state, label: KIND_LABELS[check.state] };
    case "blocked":
    case "exhausted":
    case "stopped":
      return { kind: "inconclusive", label: KIND_LABELS.inconclusive };
  }
}

export function orderChecks<T extends { progress: CheckProgress }>(rows: readonly T[]): T[] {
  return rows
    .map((row, index) => ({ row, index }))
    .sort(
      (left, right) =>
        ORDER[left.row.progress.kind] - ORDER[right.row.progress.kind] || left.index - right.index,
    )
    .map(({ row }) => row);
}

const SHA = /^[0-9a-f]{7,40}$/i;

function sameCommit(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return true;
  const length = Math.min(left.length, right.length);
  return left.slice(0, length).toLowerCase() === right.slice(0, length).toLowerCase();
}

export function currentHead(
  item: Pick<StatusItem, "pr">,
  verdict: StatusVerdict | undefined,
): string | null {
  const head = item.pr?.head;
  if (head && SHA.test(head)) return head;
  return verdict ? (attemptsOf(verdict).at(-1)?.headSha ?? verdict.headSha) : null;
}

export function attemptStale(
  verdict: StatusVerdict,
  attempt: StatusCloseoutAttempt,
  head: string | null,
): boolean {
  const latest = attemptsOf(verdict).at(-1);
  if (latest && latest !== attempt) {
    if (!sameCommit(latest.headSha, attempt.headSha)) return true;
    if (!sameCommit(latest.baseSha, attempt.baseSha)) return true;
  }
  return !sameCommit(head, attempt.headSha);
}

export function failedCheckGuidance(
  verdict: StatusVerdict,
  check: StatusCheck,
  decisionHref: string,
): string {
  if (check.approval?.state === "waiting")
    return `Waiting for a decision on commit ${check.approval.head.slice(0, 7)}.`;
  if (check.kind === "verify" && check.state === "blocked")
    return "This stage is blocked. It does not count as a failed round.";
  if (verdict.decision === "blocked" || verdict.decision === "exhausted")
    return decisionHref
      ? "No automatic retry is left. Your decision is below."
      : "No automatic retry is left.";
  if (verdict.decision === "rejected")
    return verdict.attempt < verdict.maxAttempts
      ? `Paws sends the findings to the agent and checks again: round ${verdict.attempt} of ${verdict.maxAttempts}.`
      : `Closeout used all ${verdict.maxAttempts} rounds.`;
  if (verdict.decision === "running")
    return "Closeout is still running other checks; the agent gets the findings when it ends.";
  return "";
}

export interface KeptDecision {
  kind: "rule" | "bypass" | "risk" | "visual";
  text: string;
}

export function keptDecisions(
  item: Pick<StatusItem, "riskCarryOver" | "visualReviews">,
  attempt: StatusCloseoutAttempt | undefined,
): KeptDecision[] {
  const decisions: KeptDecision[] = [];
  for (const check of attempt?.checks ?? []) {
    const approval = check.approval;
    if (!approval || approval.state === "waiting") continue;
    const who = approval.by ? ` by ${approval.by}` : "";
    const why = approval.reason ? `: ${approval.reason}` : "";
    decisions.push({
      kind: approval.state === "bypassed" ? "bypass" : "rule",
      text: `${approval.state === "bypassed" ? "Bypassed" : "Approved"} ${check.id}${who} for commit ${approval.head.slice(0, 7)}${why}`,
    });
  }
  const carry = item.riskCarryOver;
  if (carry)
    decisions.push({
      kind: "risk",
      text: `High-risk approval of ${carry.approvedHead.slice(0, 7)} kept for ${carry.head.slice(0, 7)}`,
    });
  for (const review of item.visualReviews ?? []) {
    if (review.state !== "accepted" && review.state !== "changes_requested") continue;
    const who = review.answeredBy ? ` by ${review.answeredBy}` : "";
    const commit = review.commit ? ` for commit ${review.commit.slice(0, 7)}` : "";
    decisions.push({
      kind: "visual",
      text: `Visual review round ${review.round} ${review.state === "accepted" ? "accepted" : "sent back"}${who}${commit}`,
    });
  }
  return decisions;
}

function short(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : "";
}

const acceptedAttempt = (verdict: StatusVerdict | undefined) =>
  verdict && attemptsOf(verdict).findLast((attempt) => attempt.decision === "accepted");

/* Invariant: Once Closeout accepted it, the merge queue page has the checks of a pull request and its place. */
export const inMergeQueue = (
  item: Pick<StatusItem, "state">,
  verdict: StatusVerdict | undefined,
): boolean => item.state === "merge_queue" && acceptedAttempt(verdict) !== undefined;

/* Invariant: The facts of the merge that the status line does not have: when, as which commit, with which verified changes. */
export function mergedSection(
  item: Pick<StatusItem, "state" | "pr">,
  verdict: StatusVerdict | undefined,
  outcome: StatusMergeOutcome | undefined,
): string {
  if (item.state !== "merged") return "";
  const chip = (sha: string) => `<code>${esc(sha)}</code>`;
  const at = item.pr?.mergedAt ?? outcome?.at;
  const clock = at ? utcClock(at) : "";
  const sha = short(item.pr?.mergeSha);
  const verified = short(acceptedAttempt(verdict)?.headSha);
  const title = `Paws merged ${item.pr ? `PR #${item.pr.number}` : "the work"} into main${clock ? ` at ${clock} UTC` : ""}`;
  const evidence = sha
    ? `Merge commit ${chip(sha)}${verified ? ` includes the verified changes from ${chip(verified)}` : ""}.`
    : verified
      ? `The merge includes the verified changes from ${chip(verified)}.`
      : "";
  return `<section id="issue-outcome" class="issue-outcome" data-outcome="merged" aria-labelledby="issue-outcome-title"><h2 id="issue-outcome-title">${detailGlyph("merged")}<span>${esc(title)}</span></h2>${evidence ? `<p class="issue-outcome-evidence">${evidence}</p>` : ""}</section>`;
}

export function pullRequestRailSection(
  item: Pick<StatusItem, "pr" | "branch" | "state">,
  verdict: StatusVerdict | undefined,
): string {
  const pr = item.pr;
  if (!pr) return "";
  const href = safeHref(pr.url);
  const number = `<code>#${pr.number}</code>`;
  const accepted = acceptedAttempt(verdict);
  const merged = item.state === "merged" && pr.mergeSha;
  const commit = merged
    ? (["Merge commit", pr.mergeSha] as const)
    : accepted?.headSha
      ? (["Verified commit", accepted.headSha] as const)
      : pr.head
        ? (["Head commit", pr.head] as const)
        : null;
  const facts: [string, string][] = [];
  if (item.branch)
    facts.push([
      "Source",
      `<code>${esc(item.branch.replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, "…"))}</code>`,
    ]);
  if (commit) facts.push([commit[0], `<code>${esc(short(commit[1]))}</code>`]);
  return `<section class="issue-checks-group" aria-labelledby="issue-pr-heading"><h2 id="issue-pr-heading">Pull request ${href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer" data-pr-link>${number}</a>` : number}</h2>${facts.length ? `<dl class="issue-pr-facts">${facts.map(([term, value]) => `<dt>${esc(term)}</dt><dd>${value}</dd>`).join("")}</dl>` : ""}</section>`;
}

export function keptDecisionsList(decisions: readonly KeptDecision[]): string {
  if (!decisions.length) return "";
  return `<div class="issue-kept-decisions"><h3>Decisions kept for this revision</h3><ul>${decisions
    .map((decision) => `<li data-kept-decision="${decision.kind}">${esc(decision.text)}</li>`)
    .join("")}</ul></div>`;
}
