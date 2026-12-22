import type {
  StatusCheck,
  StatusCiRound,
  StatusCloseoutAttempt,
  StatusItem,
  StatusMergeEntry,
  StatusMergeOutcome,
  StatusQuestion,
  StatusVerdict,
} from "../contract";
import { attemptsOf } from "./closeout";
import { esc, safeHref, utcClock } from "./format";
import { detailGlyph } from "./issue-detail";

/** How the issue page reads one Closeout check of the shown attempt. */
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

/** Failed and inconclusive checks first, then what still runs, then the rest. */
const ORDER: Record<CheckProgressKind, number> = {
  failed: 0,
  inconclusive: 1,
  running: 2,
  pending: 3,
  stale: 4,
  passed: 5,
  skipped: 6,
};

/**
 * `stale` when the check ran on an older head or base than the one Paws now checks; a person's
 * rule approval or bypass reads as that decision, bound to its commit.
 */
export function checkProgress(check: StatusCheck, stale: boolean): CheckProgress {
  const decided = check.approval?.state;
  if (stale && check.state !== "pending" && check.state !== "running")
    return { kind: "stale", label: KIND_LABELS.stale };
  if (decided === "approved" || decided === "bypassed")
    return { kind: "passed", label: decided === "approved" ? "Approved" : "Bypassed" };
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

/** The head Paws now checks: the pull request's head when it is a commit, else the latest attempt's. */
export function currentHead(
  item: Pick<StatusItem, "pr">,
  verdict: StatusVerdict | undefined,
): string | null {
  const head = item.pr?.head;
  if (head && SHA.test(head)) return head;
  return verdict ? (attemptsOf(verdict).at(-1)?.headSha ?? verdict.headSha) : null;
}

/** The attempt ran on an older head or base than the latest attempt, or the pull request moved on. */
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

/** What the failed check lets Paws do next, from the verdict alone. */
export function failedCheckGuidance(
  verdict: StatusVerdict,
  check: StatusCheck,
  decisionHref: string,
): string {
  if (check.approval?.state === "waiting")
    return `Waiting for a decision on commit ${check.approval.head.slice(0, 7)}.`;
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

/** A person's commit-specific decision recorded on the verdict or the item. */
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

export type ProgressStepKind =
  | "verified"
  | "rechecking"
  | "ci_repair"
  | "queue"
  | "rebase"
  | "conflict"
  | "escalation"
  | "merged";

export type ProgressStepState = "done" | "current" | "waiting" | "failed";

export interface ProgressStep {
  kind: ProgressStepKind;
  state: ProgressStepState;
  title: string;
  detail: string;
  files?: string[];
  /** Only an anchor on this page: the reply path is the existing question below. */
  reply?: string;
  pr?: { number: number; url: string };
}

export interface MergeProgressInput {
  item: Pick<
    StatusItem,
    "state" | "pr" | "timeline" | "mergeQueue" | "githubQueue" | "mergePhase" | "held"
  >;
  verdict: StatusVerdict | undefined;
  entry: StatusMergeEntry | undefined;
  ciRounds: readonly StatusCiRound[];
  outcome: StatusMergeOutcome | undefined;
  /** The item's open question that is not a Closeout decision, if any. */
  question: StatusQuestion | undefined;
  /** Where that question is answered on this page. */
  questionHref: string;
}

const NEXT: Record<StatusMergeEntry["waitingFor"], string> = {
  ci: "Paws waits for GitHub CI, then merges automatically.",
  ahead: "Paws merges automatically when the pull requests ahead have merged.",
  review: "Paws merges automatically once the pull request review passes.",
  branch_update: "Paws updates the branch onto main, then merges automatically.",
  closeout: "Closeout re-checks the updated head, then Paws merges automatically.",
  rate_limit: "Paws merges automatically once GitHub's rate limit resets.",
};

function short(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : "";
}

function lastAt(item: MergeProgressInput["item"], match: (event: string) => boolean): number {
  const event = item.timeline?.findLast((entry) => match(entry.event));
  return event ? Date.parse(event.at) : Number.NaN;
}

function restarts(item: MergeProgressInput["item"], reason: string) {
  return (item.timeline ?? []).filter(
    (event) => event.kind === "restart" && event.reason === reason,
  );
}

/** The restart for `reason` is the newest restart, and no agent turn or Closeout ended after it. */
function fixing(item: MergeProgressInput["item"], reason: string): boolean {
  const events = item.timeline ?? [];
  const restart = events.findLastIndex((event) => event.kind === "restart");
  if (restart < 0 || events[restart]!.reason !== reason) return false;
  return (
    events.findLastIndex(
      (event) => event.event === "turn_ended" || event.event === "closeout_accepted",
    ) < restart
  );
}

/**
 * The automatic path after Closeout, oldest step first: the verified revision and what Paws does
 * next, a recheck after the head or base moved, CI repair, the merge queue, an automatic rebase,
 * conflict recovery, an escalation to a person, and the merged pull request. Each step appears
 * only when the item's live data shows it.
 */
export function mergeProgress(input: MergeProgressInput): ProgressStep[] {
  const { item, verdict, entry } = input;
  const steps: ProgressStep[] = [];
  const attempts = verdict ? attemptsOf(verdict) : [];
  const latest = attempts.at(-1);
  const accepted = attempts.findLast((attempt) => attempt.decision === "accepted");
  const merged = item.state === "merged";
  const pr = item.pr ? { number: item.pr.number, url: item.pr.url } : undefined;

  if (accepted) {
    const superseded = latest !== accepted;
    const queued = !superseded && item.state === "merge_queue";
    const next = merged
      ? "Paws merged it automatically."
      : superseded
        ? "A newer revision is being checked."
        : queued
          ? entry
            ? NEXT[entry.waitingFor]
            : item.mergePhase === "ci"
              ? NEXT.ci
              : "Paws merges automatically."
          : item.state === "completed"
            ? ""
            : "The work went back to the agent; Closeout checks the next revision.";
    steps.push({
      kind: "verified",
      state: queued ? "current" : "done",
      title: `Closeout verified ${short(accepted.headSha) || "the revision"}`,
      detail: `${accepted.baseSha ? `On base ${short(accepted.baseSha)}. ` : ""}${next}`.trim(),
    });
  }

  const recheck =
    !merged &&
    (item.mergeQueue?.rechecking === true ||
      entry?.waitingFor === "closeout" ||
      (item.state === "verifying" &&
        item.timeline?.findLast((event) => event.kind !== "ci_rerun")?.event ===
          "reverify_requested"));
  if (recheck) {
    const headMoved = accepted && latest && !sameCommit(accepted.headSha, latest.headSha);
    const baseMoved = accepted && latest && !sameCommit(accepted.baseSha, latest.baseSha);
    const why = headMoved
      ? `the head moved to ${short(latest!.headSha)}`
      : baseMoved
        ? `main moved to ${short(latest!.baseSha)}`
        : "the branch changed";
    steps.push({
      kind: "rechecking",
      state: "current",
      title: "Rechecking",
      detail: `Closeout runs again because ${why}.${item.mergeQueue?.rechecking ? " The item keeps its place in the queue." : ""}`,
    });
  }

  const round = input.ciRounds.at(-1);
  if (round) {
    const failed = round.checks.filter((check) => check.state === "failed").map((c) => c.name);
    const repaired = Date.parse(round.recordedAt) < lastAt(item, (e) => e === "closeout_accepted");
    const names = failed.length ? ` ${failed.join(", ")} failed on ${short(round.head)}.` : "";
    if (round.next === "agent")
      steps.push({
        kind: "ci_repair",
        state: merged || repaired ? "done" : "current",
        title: `CI repair${round.fix ? `: fix ${round.fix} of ${round.fixLimit}` : ""}`,
        detail:
          `${names.trim()} ${merged || repaired ? "The agent fixed it and Closeout accepted the fix." : "The agent has the failing log."}`.trim(),
      });
    else if (round.next === "failed")
      steps.push({
        kind: "ci_repair",
        state: "failed",
        title: "CI repair stopped",
        detail: `${names.trim()} No CI fixes are left (${round.fixLimit} allowed).`.trim(),
      });
  }

  if (!merged && item.state === "merge_queue" && item.mergeQueue) {
    const queue = item.mergeQueue;
    steps.push({
      kind: "queue",
      state: queue.position === 1 ? "current" : "waiting",
      title: `Queue position ${queue.position} of ${queue.total}`,
      detail: `${queue.repository}${queue.ahead ? ` · ${queue.ahead} merges first` : queue.position === 1 ? " · merges next" : ""}.${item.githubQueue ? ` ${item.githubQueue.line}` : ""}`,
    });
  }

  const rebase = entry?.steps.find((step) => /rebase|update/i.test(step.name));
  if (!merged && (rebase || entry?.waitingFor === "branch_update"))
    steps.push({
      kind: "rebase",
      state: rebase?.state === "done" ? "done" : rebase?.state === "wait" ? "waiting" : "current",
      title: "Automatic rebase",
      detail: rebase
        ? `${rebase.name}${rebase.detail ? `: ${rebase.detail}` : ""}.`
        : "Paws updates the branch onto main.",
    });

  const conflicts = restarts(item, "conflict");
  if (conflicts.length) {
    const active = !merged && fixing(item, "conflict");
    const files = entry?.after?.files.length
      ? entry.after.files
      : item.held?.reason === "overlap" && item.held.files?.length
        ? item.held.files
        : undefined;
    steps.push({
      kind: "conflict",
      state: active ? "current" : "done",
      title: `Conflict recovery: attempt ${conflicts.length}`,
      detail: active
        ? "The branch conflicted with main. The agent is rebasing and resolving the conflict."
        : "The branch conflicted with main and the agent resolved it.",
      ...(files ? { files: [...files] } : {}),
    });
  }

  const asked = input.question;
  if (
    asked &&
    !merged &&
    (round?.next === "asked" ||
      conflicts.length > 0 ||
      (item.timeline ?? []).some((event) => event.from === "merge_queue"))
  )
    steps.push({
      kind: "escalation",
      state: "failed",
      title: "Paws needs your guidance",
      detail: asked.title,
      reply: input.questionHref,
    });

  if (merged) {
    const sha = item.pr?.mergeSha;
    const at = item.pr?.mergedAt ?? input.outcome?.at;
    steps.push({
      kind: "merged",
      state: "done",
      title: pr ? `Merged PR #${pr.number}` : "Merged",
      detail: [sha ? `Squashed as ${short(sha)}` : "", at ? `at ${utcClock(at)} UTC` : ""]
        .filter(Boolean)
        .join(" "),
      ...(pr ? { pr } : {}),
    });
  }
  return steps;
}

const GLYPHS: Record<ProgressStepState, Parameters<typeof detailGlyph>[0]> = {
  done: "merged",
  current: "running",
  waiting: "queued",
  failed: "needs_human",
};

const STEP_STATE_LABELS: Record<ProgressStepState, string> = {
  done: "Done",
  current: "In progress",
  waiting: "Waiting",
  failed: "Needs you",
};

export type OutcomeKind = "ready" | "queue" | "conflict" | "merged";

/** The result block above the steering form once Closeout has accepted the work. */
export interface IssueOutcome {
  kind: OutcomeKind;
  glyph: Parameters<typeof detailGlyph>[0];
  /** Plain text. */
  title: string;
  /** Markup: escaped text with identifiers in code chips. */
  summary: string;
  evidence: string;
  queue: string;
}

export interface OutcomeInput {
  item: Pick<StatusItem, "id" | "title" | "state" | "pr" | "mergeQueue" | "githubQueue">;
  verdict: StatusVerdict | undefined;
  entry: StatusMergeEntry | undefined;
  steps: readonly ProgressStep[];
  outcome: StatusMergeOutcome | undefined;
}

const ORDINALS = ["First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth"];

function chip(text: string): string {
  return `<code>${esc(text)}</code>`;
}

function outcomeRow(
  position: string,
  glyph: Parameters<typeof detailGlyph>[0],
  body: string,
  end: string,
): string {
  return `<div class="issue-outcome-row" role="listitem"><small>${esc(position)}</small>${detailGlyph(glyph)}<span class="issue-outcome-row-text">${body}</span><small>${esc(end)}</small></div>`;
}

/**
 * The result of the work after Closeout, as the issue page states it: ready to queue, its place
 * in the merge queue, a conflict the agent is resolving, or the merge. Null before Closeout
 * accepts the work, and while Paws waits for a person: the question below says what it needs.
 */
export function issueOutcome(input: OutcomeInput): IssueOutcome | null {
  const { item, verdict, entry, steps } = input;
  if (steps.some((step) => step.kind === "escalation")) return null;
  const accepted = verdict
    ? attemptsOf(verdict).findLast((attempt) => attempt.decision === "accepted")
    : undefined;
  const pr = item.pr ? `PR #${item.pr.number}` : "";
  const prChip = item.pr ? chip(`#${item.pr.number}`) : "the branch";
  if (item.state === "merged") {
    const at = item.pr?.mergedAt ?? input.outcome?.at;
    const clock = at ? utcClock(at) : "";
    const sha = short(item.pr?.mergeSha);
    const verified = short(accepted?.headSha);
    return {
      kind: "merged",
      glyph: "merged",
      title: `Paws merged ${pr || "the work"} into main${clock ? ` at ${clock} UTC` : ""}`,
      summary: "",
      evidence: sha
        ? `Merge commit ${chip(sha)}${verified ? ` includes the verified changes from ${chip(verified)}` : ""}.`
        : verified
          ? `The merge includes the verified changes from ${chip(verified)}.`
          : "",
      queue: "",
    };
  }
  const conflict = steps.find((step) => step.kind === "conflict" && step.state === "current");
  if (conflict) {
    const files = conflict.files ?? [];
    return {
      kind: "conflict",
      glyph: "needs_human",
      title: files.length
        ? `Auto-merge paused for ${files.length === 1 ? "one conflicting file" : `${files.length} conflicting files`}`
        : "Auto-merge paused for a merge conflict",
      summary: `The agent is rebasing ${prChip} onto ${chip("main")} and resolving the conflict.`,
      evidence: "Closeout checks the fix before it goes back to the merge queue.",
      queue: files.length
        ? `<div class="issue-outcome-queue" role="list" aria-label="Conflicting files">${files
            .map((file) => outcomeRow("", "needs_human", chip(file), "Changed on both branches"))
            .join("")}</div>`
        : "",
    };
  }
  if (item.state !== "merge_queue" || !accepted) return null;
  const queue = item.mergeQueue;
  if (queue) {
    const position = queue.position;
    const ordinal = ORDINALS[position - 1];
    const rows: string[] = [];
    if (position > 2)
      rows.push(
        outcomeRow(
          position === 3 ? "1" : `1–${position - 2}`,
          "queued",
          esc(position === 3 ? "1 earlier pull request" : `${position - 2} earlier pull requests`),
          "Ahead",
        ),
      );
    if (position > 1)
      rows.push(
        outcomeRow(
          String(position - 1),
          "merge_queue",
          queue.ahead ? chip(queue.ahead) : esc("Next pull request"),
          "Merges first",
        ),
      );
    rows.push(
      outcomeRow(
        String(position),
        "merge_queue",
        `${item.pr ? `${chip(`#${item.pr.number}`)} ` : ""}<b>${esc(item.pr?.title ?? item.title)}</b>`,
        "This issue",
      ),
    );
    const summary = queue.rechecking
      ? `Closeout runs again on ${prChip}. It keeps its place in the queue.`
      : queue.ahead
        ? `Paws will merge ${prChip} automatically after ${chip(queue.ahead)} merges.`
        : esc(entry ? NEXT[entry.waitingFor] : "Paws merges automatically.");
    return {
      kind: "queue",
      glyph: "merge_queue",
      title: `${ordinal ? `${ordinal} in line` : `Number ${position} in line`} for main`,
      summary,
      evidence: item.githubQueue ? esc(item.githubQueue.line) : "",
      queue: `<div class="issue-outcome-queue" role="list" aria-label="Merge queue">${rows.join("")}</div>`,
    };
  }
  const total = accepted.checks.length;
  const passed = accepted.checks.filter(
    (check) => checkProgress(check, false).kind === "passed",
  ).length;
  const sha = short(accepted.headSha);
  const counted = total
    ? `${passed === total ? `All ${total} ${total === 1 ? "check" : "checks"}` : `${passed} of ${total} checks`} passed${sha ? ` on ${chip(sha)}` : ""}. `
    : "";
  return {
    kind: "ready",
    glyph: "merged",
    title: `Closeout passed. Paws is adding ${pr || "the work"} to the merge queue.`,
    summary: `${counted}${esc(
      entry
        ? NEXT[entry.waitingFor]
        : "Paws will merge automatically when the branch reaches the front and checks pass.",
    )}`,
    evidence: "",
    queue: "",
  };
}

export function outcomeSection(outcome: IssueOutcome | null): string {
  if (!outcome) return "";
  return `<section id="issue-outcome" class="issue-outcome" data-outcome="${outcome.kind}" aria-labelledby="issue-outcome-title"><h2 id="issue-outcome-title">${detailGlyph(outcome.glyph)}<span>${esc(outcome.title)}</span></h2>${outcome.summary ? `<p class="issue-outcome-summary">${outcome.summary}</p>` : ""}${outcome.evidence ? `<p class="issue-outcome-evidence">${outcome.evidence}</p>` : ""}${outcome.queue}</section>`;
}

/**
 * The rail's Merge group: what Paws does with the verified revision, one row per step, and the
 * merge blocked while Closeout has not accepted the work. `open` keeps the conflict fold open.
 */
export function mergeRailSection(
  steps: readonly ProgressStep[],
  input: { itemId: string; blocked: boolean; open: (key: string) => boolean },
): string {
  const rows = steps
    .filter((step) => step.kind !== "verified")
    .map((step) => {
      const end =
        step.kind === "merged"
          ? (/\bat (\d\d:\d\d UTC)$/.exec(step.detail)?.[1] ?? STEP_STATE_LABELS.done)
          : step.kind === "ci_repair" && step.state === "failed"
            ? "Stopped"
            : STEP_STATE_LABELS[step.state];
      const href = step.pr ? safeHref(step.pr.url) : null;
      const link = href
        ? ` <a class="issue-text-action" href="${esc(href)}" data-pr-link>Pull request #${step.pr!.number}</a>`
        : "";
      const reply = step.reply
        ? ` <a class="issue-text-action" href="${esc(step.reply)}">Reply</a>`
        : "";
      const note =
        step.kind === "merged"
          ? link
            ? `<p class="issue-fold-note">${link.trim()}</p>`
            : ""
          : step.detail || reply
            ? `<p class="issue-fold-note">${esc(step.detail)}${reply}</p>`
            : "";
      const attrs = `data-progress-step="${step.kind}" data-progress-state="${step.state}"${step.state === "current" ? ' aria-current="step"' : ""}`;
      if (step.kind === "conflict" && step.files?.length) {
        // Mock: a "Conflict check" fold with the files, then "Rebasing onto main" while it runs.
        const key = `conflict:${input.itemId}`;
        const open = input.open(key);
        const attempt = /attempt (\d+)$/.exec(step.title)?.[1];
        const count = `${step.files.length === 1 ? "1 file" : `${step.files.length} files`}${attempt && attempt !== "1" ? ` · attempt ${attempt}` : ""}`;
        const current = step.state === "current";
        const fold = `<details class="issue-fold" ${attrs}${open ? " open" : ""}><summary data-action="section-toggle" data-item="${esc(key)}" data-attempt="1" data-open="${open}">${detailGlyph(current ? "needs_human" : GLYPHS[step.state])}<span class="issue-fold-label">Conflict check</span><small>${esc(count)}</small></summary>${open ? `<pre aria-label="Conflicting files">${esc(step.files.join("\n"))}</pre>` : ""}</details>`;
        return current
          ? `${fold}<div class="issue-fold-row" data-progress-step="rebase" data-progress-state="current">${detailGlyph("running")}<span class="issue-fold-label">Rebasing onto main</span></div>`
          : `${fold}${note}`;
      }
      return `<div class="issue-fold-row" ${attrs}>${detailGlyph(GLYPHS[step.state])}<span class="issue-fold-label">${esc(step.title)}</span><small>${esc(end)}</small></div>${note}`;
    });
  if (input.blocked)
    rows.push(
      `<div class="issue-fold-row" data-progress-step="blocked">${detailGlyph("queued")}<span class="issue-fold-label">Merge</span><small>Blocked</small></div>`,
    );
  if (!rows.length) return "";
  return `<section id="issue-merge-progress" class="issue-checks-group" aria-labelledby="issue-merge-progress-heading"><h2 id="issue-merge-progress-heading">Merge</h2>${rows.join("")}</section>`;
}

/** The rail's Pull request group: its branch and the commit Paws verified or merged. */
export function pullRequestRailSection(
  item: Pick<StatusItem, "pr" | "branch" | "state">,
  verdict: StatusVerdict | undefined,
): string {
  const pr = item.pr;
  if (!pr) return "";
  const href = safeHref(pr.url);
  const number = `<code>#${pr.number}</code>`;
  const accepted = verdict
    ? attemptsOf(verdict).findLast((attempt) => attempt.decision === "accepted")
    : undefined;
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

/** A person's decisions bound to the shown revision, under the rail's Closeout group. */
export function keptDecisionsList(decisions: readonly KeptDecision[]): string {
  if (!decisions.length) return "";
  return `<div class="issue-kept-decisions"><h3>Decisions kept for this revision</h3><ul>${decisions
    .map((decision) => `<li data-kept-decision="${decision.kind}">${esc(decision.text)}</li>`)
    .join("")}</ul></div>`;
}
