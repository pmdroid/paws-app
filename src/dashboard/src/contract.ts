export { holdsExecution, isBlockerSatisfied } from "../../core";

import { journalCaught } from "./journal";
import { readTimeCost, type StatusTimeCost } from "./time-cost-contract";

export * from "./time-cost-contract";
/**
 * Dashboard resource responses served by the local Paws engine. Each page reads its own
 * resource (`/api/overview`, `/api/issues`, `/api/questions`, `/api/merge-queue`,
 * `/api/evidence`); `source` is `"live"` because the body comes from the serving process.
 */

export const ITEM_STATES = [
  "queued",
  "planning",
  "running",
  "awaiting_input",
  "verifying",
  "merge_queue",
  "merged",
  "completed",
  "stopped",
  "needs_human",
] as const;

export const RUN_STATES = [
  "running",
  "awaiting_input",
  "verifying",
  "paused",
  "done",
  "stopped",
] as const;

export const QUESTION_KINDS = ["decision", "exhausted"] as const;
export const URGENCIES = ["blocking", "normal"] as const;
export const VERDICT_DECISIONS = [
  "accepted",
  "rejected",
  "exhausted",
  "running",
  "blocked",
] as const;
export const CHECK_STATES = [
  "passed",
  "failed",
  "running",
  "pending",
  "skipped",
  "blocked",
  "exhausted",
  "stopped",
] as const;
/** A `rule` is a repository rule's probe from the Closeout policy, shown apart from the checks. */
export const CHECK_KINDS = ["setup", "command", "review", "evidence", "rule"] as const;
/**
 * A failed rule a person decides on: `waiting` for Approve or Send back, `approved` (a rule set
 * to `onFail: approve` whose break was accepted) or `bypassed` for one commit.
 */
export const RULE_APPROVAL_STATES = ["waiting", "approved", "bypassed"] as const;
export const STEP_STATES = ["done", "run", "wait"] as const;
export const ACTIVITY_KINDS = [
  "thought",
  "action",
  "tool",
  "elicitation",
  "system",
  "ok",
  "err",
  "prompt",
] as const;
export const ITEM_EVENT_KINDS = ["transition", "restart", "ask", "ci_rerun"] as const;
export const SOURCES = ["live"] as const;

export type ItemState = (typeof ITEM_STATES)[number];
export type RunState = (typeof RUN_STATES)[number];
export type QuestionKind = (typeof QUESTION_KINDS)[number];
export type Urgency = (typeof URGENCIES)[number];
export type VerdictDecision = (typeof VERDICT_DECISIONS)[number];
export type CheckState = (typeof CHECK_STATES)[number];
export type CheckKind = (typeof CHECK_KINDS)[number];
export type RuleApprovalState = (typeof RULE_APPROVAL_STATES)[number];
export type StepState = (typeof STEP_STATES)[number];
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
export type ItemEventKind = (typeof ITEM_EVENT_KINDS)[number];
export type StatusSource = (typeof SOURCES)[number];

export interface StatusLink {
  label: string;
  href: string;
}

export type PullState = "open" | "merged" | "closed";

export interface StatusPullCi {
  state: "pending" | "passed" | "failed";
  failed: string[];
  at: string;
}

export interface StatusPullSize {
  files: number;
  additions: number;
  deletions: number;
}

export interface StatusPullRequest {
  number: number;
  url: string;
  title?: string;
  state?: PullState;
  openedAt?: string;
  head?: string;
  mergeSha?: string;
  mergedAt?: string;
  ci?: StatusPullCi;
  size?: StatusPullSize;
}

const MERGE_PHASES = ["ci", "queued", "merging"] as const;

export interface StatusItem {
  id: string;
  title: string;
  state: ItemState;
  mergePhase?: (typeof MERGE_PHASES)[number];
  agent: string;
  assignee: string;
  owner: string | null;
  ownerId?: string;
  project: { id: string; name: string } | null;
  /** Unresolved blockers, evaluated by core before rendering. */
  blockers: string[];
  attempts: number;
  branch: string | null;
  runId: string | null;
  pr: StatusPullRequest | null;
  links: StatusLink[];
  /** `work_item.version`, which changes with every change of the item. */
  version?: number;
  archivedAt?: string;
  archivable?: boolean;
  /** `work_item.id`: one delegation of the issue, which `id` names across delegations. */
  workItemId?: string;
  /** Completed, merged, cancelled or failed with no stuck agent: no execution controls to ask for. */
  noControls?: boolean;
  /** A queued item's place among the items waiting for a runner slot. */
  queue?: StatusQueuePosition;
  held?: StatusHeld;
  /** A task's place in its repository's merge queue. 1 merges next. */
  mergeQueue?: StatusMergeQueue;
  /** The item's pull request waits in its repository's GitHub merge queue. */
  githubQueue?: StatusGitHubQueue;
  linearRequests?: number;
  visualReviews?: StatusVisualReview[];
  /** The latest head kept a person's high-risk approval of an earlier head. */
  riskCarryOver?: StatusRiskCarryOver;
  /** The Linear session this work belongs to. Sub-issues delegated together share one. */
  session?: StatusItemSession;
  /** Set on an earlier attempt that a newer Linear session on the same issue replaced. */
  endedAt?: string;
  /**
   * Every state change of the item from `work_item_event`, and every CI re-run the agent
   * requested from `ci_rerun`, oldest first.
   */
  timeline?: StatusItemEvent[];
  /** How long the item spent in each state since it was delegated. */
  stateTimes?: StatusStateTimes;
  doing?: StatusDoing;
  activeMs?: number;
  stageTimes?: StatusStageTimes;
  hostDiskFull?: string;
  usageWait?: StatusUsageWait;
  currentPhase?: StatusCurrentPhase;
  /** How work added from outside Paws's own pages came in. Absent for any other work. */
  origin?: StatusItemOrigin;
  /** Where a start asked for work added through MCP stands. Absent for any other work. */
  start?: StatusItemStart;
  relations?: StatusWorkRelations;
}

export interface StatusWorkRelations {
  version: number;
  dependsOn: string[];
  parentKey: string | null;
  parentManaged: boolean;
  readiness: "ready" | "blocked" | "finished" | "cancelled";
  blocking: string[];
  canEdit: boolean;
  reason: string | null;
}

export const ORIGIN_VIAS = ["mcp"] as const;
export type OriginVia = (typeof ORIGIN_VIAS)[number];

/**
 * Who added a work item and through which client. Holds no connection id, token or hash.
 * `client` is the client's own name: untrusted text that pages show as text.
 */
export interface StatusItemOrigin {
  via: OriginVia;
  /** The proposer's GitHub login, or their name in Paws when they linked no GitHub account. */
  proposedBy: string;
  client: string;
}

export const START_STATES = ["requested", "started"] as const;

/** `requested` while a start asked through MCP waits for a person; `started` names the owner. */
export type StatusItemStart =
  | { state: "requested"; requestedAt: string }
  | { state: "started"; owner: string; startedAt: string };

export const PHASE_KINDS = ["working", "waiting", "attention", "inactive", "unknown"] as const;
export type PhaseKind = (typeof PHASE_KINDS)[number];

export interface StatusCurrentPhase {
  code: string;
  text: string;
  kind: PhaseKind;
  since: string | null;
  lastSignalAt: string | null;
}

export interface StatusUsageWait {
  agent: string;
  until: string | null;
  checkedAt: string | null;
}

export const TIME_STAGES = ["implementation", "fixes", "closeout"] as const;
export type TimeStage = (typeof TIME_STAGES)[number];
export type StatusStageTimes = Record<TimeStage, { ms: number; limitMs: number }>;

export const DOING_KINDS = ["running", "slot", "paused", "person", "idle"] as const;
export type DoingKind = (typeof DOING_KINDS)[number];
export const DOING_PHASES = ["preparing", "agent"] as const;
/** Live runner work: `preparing` until the runner reports its first agent activity. */
export type DoingPhase = (typeof DOING_PHASES)[number];

export interface StatusDoing {
  kind: DoingKind;
  runners: string[];
  since: string | null;
  until?: string;
  agent?: string;
  question?: string;
  stalled?: boolean;
  phase?: DoingPhase;
}

/**
 * The time an item spent in each engine state, from its creation and `work_item_event`.
 * `states` add up to `until - since`. An open item's `current` state counts up to `until`, the
 * time the body was built; a finished item stops when it finished and has `current: null`.
 */
export interface StatusStateTimes {
  since: string;
  until: string;
  current: string | null;
  /** Milliseconds in each engine state, in the order the item first entered it. */
  states: StatusStateTime[];
}

export interface StatusStateTime {
  /** An engine work-item state, such as `recovering` or `merge_queue`. */
  state: string;
  ms: number;
}

/**
 * The items that merged in the last 24 hours: how long each took from delegation to merge, and
 * how long an item spent in each state on average. `p90Ms` is the nearest-rank 90th percentile.
 */
export interface StatusMergedTimes {
  since: string;
  merged: number;
  medianMs: number;
  p90Ms: number;
  /** The average milliseconds per merged item in each state, largest first. */
  states: StatusStateTime[];
}

/**
 * One committed state change. `from` and `to` are the engine's work-item states, finer than
 * `ItemState`. A `restart` sent the item back to the agent and an `ask` asked a person; both
 * carry their `reason`.
 */
export interface StatusItemEvent {
  at: string;
  kind: ItemEventKind;
  from: string;
  to: string;
  event: string;
  reason: string | null;
  actor: string | null;
  /** On a `ci_rerun` entry: the workflow runs whose failed jobs GitHub re-runs. */
  runIds?: number[];
}

export interface StatusItemSession {
  id: string;
  /** The session in Linear. */
  url: string;
  /** The other issues worked in the same Linear session. */
  shared: string[];
}

export const VISUAL_REVIEW_STATES = ["waiting", "accepted", "changes_requested", "stale"] as const;
export type VisualReviewState = (typeof VISUAL_REVIEW_STATES)[number];

export interface StatusVisualReview {
  questionId: string;
  checkId: string;
  round: number;
  state: VisualReviewState;
  evidenceIds: string[];
  commit: string | null;
  askedAt: string;
  answeredBy: string | null;
  answeredAt: string | null;
  feedback: string | null;
  marks?: { id: string; evidenceId: string }[];
  /** Files that carried an earlier approval over instead of being asked about. */
  carried?: StatusVisualReviewCarry[];
}

/** A screenshot that looks the same as one a person accepted, so it wasn't asked again. */
export interface StatusVisualReviewCarry {
  evidenceId: string;
  /** The file the person accepted. */
  fromEvidenceId: string;
  /** The `questionId` of the accepted review. */
  approvalId: string;
  approvedBy: string;
  approvedAt: string;
  /** `identical` bytes, or `similar` pixels within tolerance. */
  match: "identical" | "similar";
}

export interface StatusMergeQueue {
  /** `owner/repo`. */
  repository: string;
  /** 1 is the front of the queue. */
  position: number;
  total: number;
  /** The issue that merges before this one, or null when this one moves. */
  ahead: string | null;
  /** Closeout runs again on it: it keeps its place, and the ready ones behind it move meanwhile. */
  rechecking?: boolean;
}

export interface StatusGitHubQueue {
  /** GitHub's position, 1 is next. Null when GitHub did not report one. */
  position: number | null;
  /** GitHub's `MergeQueueEntryState`, for example `AWAITING_CHECKS`. */
  state: string;
  /** For example "Second in the acme/platform GitHub merge queue, waiting for checks." */
  line: string;
}

export interface StatusQueuePosition {
  /** 1 is next in line. */
  position: number;
  busySlots: number;
  totalSlots: number;
  /** Set while the task waits on its owner's cap of running tasks. */
  ownerCap?: number;
  waitingFor?: StatusQueueWaitingFor;
}

const QUEUE_WAITING_KINDS = ["slots", "quota", "runner"] as const;

export interface StatusQueueWaitingFor {
  kind: (typeof QUEUE_WAITING_KINDS)[number];
  text: string;
  until?: number;
}

export const HELD_REASONS = [
  "blocked",
  "project",
  "reconciling",
  "snapshot",
  "cap",
  "slot",
  "workspace",
  "overlap",
  "paused",
] as const;
export type HeldReason = (typeof HELD_REASONS)[number];

export interface StatusHeld {
  reason: HeldReason;
  /** The blocking issues, or for `overlap` the item it waits for to merge. */
  blockers: string[];
  /** For `overlap`: the conflict-prone files both items change. */
  files?: string[];
  checkedAt?: string;
}

export interface StatusActivity {
  at: string;
  kind: ActivityKind;
  text: string;
}

export interface TranscriptEntry extends StatusActivity {
  session: number;
}

export interface StatusRun {
  runner?: string | null;
  id: string;
  attempts?: string[];
  itemId: string;
  state: RunState;
  agent: string;
  reviewer: string;
  startedAt: string;
  attempt: number;
  summary: string;
  activity: StatusActivity[];
  links: StatusLink[];
  /** Present while the run waits for its agent's usage limit to reset. */
  usagePause?: StatusUsagePause;
  setup?: StatusRunSetup;
  route?: StatusRunRoute;
}

export type StatusRunRoute =
  | { none: string }
  | {
      name: string;
      preset: string;
      reasons: string[];
      reviewSkipped: boolean;
      restarted?: { on: string; reason: string };
    };

export interface StatusRunSetup {
  skills: { name: string; version: string; installing: boolean }[];
  hooks: { name: string; event: string }[];
}

export interface StatusUsagePause {
  agent: string;
  resumeAt: string;
}

export interface StatusQuestion {
  id: string;
  itemId: string;
  runId: string | null;
  title: string;
  body: string;
  context: string;
  kind: QuestionKind;
  urgency: Urgency;
  options: string[];
  recommendedOption: number | null;
  askedAt: string;
  claimedBy: string | null;
  links: StatusLink[];
  answerable: boolean;
  /** Present when the question is answered on the item page, not in Linear. */
  linkAsk?: StatusLinkAsk;
}

export const LINK_ASK_KINDS = [
  "bypass",
  "screenshots",
  "risk",
  "question",
  "rounds",
  "rule",
  "spend",
] as const;
export type LinkAskKind = (typeof LINK_ASK_KINDS)[number];

export const LINK_ASK_DECISION_NAMES = [
  "approve",
  "changes",
  "answer",
  "rethink",
  "continue",
  "split",
  "stop",
] as const;
export type LinkAskDecisionName = (typeof LINK_ASK_DECISION_NAMES)[number];

/** A decision a signed-in person makes on the item page. Linear carries its `link`. */
export interface StatusLinkAsk {
  kind: LinkAskKind;
  /** The head commit the decision is bound to. A new head closes the ask. */
  head: string;
  title: string;
  detail: string;
  link: string;
  /**
   * For a `bypass` ask: the failed checks a person may bypass on this head. For a `rule` ask: the
   * broken rules an approval accepts on this head, each with its finding.
   */
  bypass?: StatusBypassAsk;
  /** On the `rounds` kind: the failed review rounds and the findings still open. */
  rounds?: StatusReviewRounds;
  /** For a `risk` ask: what the Risk card shows beside Approve, Request changes and Stop. */
  risk?: StatusRiskAsk;
  spend?: StatusSpendAsk;
  /**
   * The decisions the server takes for this ask, Split only when it is offered. Absent from older
   * servers; the card then shows the kind's usual choices.
   */
  decisions?: LinkAskDecisionName[];
}

export interface StatusSpendAsk {
  spentUsd: number;
  budgetUsd: number;
  stepUsd: number;
  runs: number;
  diff?: { lines: number; files: number };
  split: boolean;
  /**
   * Set when the item reached its agent turn limit: the turns it had, the limit, and how many
   * more turns Keep going allows.
   */
  turns?: { count: number; limit: number; step: number };
  /** True when spend stayed under the budget, so only the turn limit stopped the work. */
  underBudget?: boolean;
}

/**
 * A fix after the risk approval that changed no high-risk path: the approval of `approvedHead`
 * carried over to `head`.
 */
export interface StatusRiskCarryOver {
  head: string;
  approvedHead: string;
  /** Every file the fix changed since the approved head. */
  changed: string[];
  /** Why it carried over, for the Risk card. */
  reason: string;
}

/** The high-risk paths of the head, and what Closeout and its reviewers said about it. */
export interface StatusRiskAsk {
  /** Changed paths a high-risk glob matched. Empty when Paws could not classify the head. */
  paths: string[];
  /**
   * Set when a person approved an earlier head: `paths` are then only the high-risk paths the
   * fix changed since this approved head.
   */
  since?: string;
  /** Closeout's summary for the head. */
  summary: string;
  /** Findings of the head's review checks, by check id. */
  findings: { id: string; finding: string }[];
}

/** What the "Closeout needs your help" card shows and binds a bypass to. */
export interface StatusBypassAsk {
  policyDigest: string;
  /** Checks that passed on the head, by id. */
  passed: string[];
  checks: StatusBypassCheck[];
}

/** One failed check a bypass may waive, as Closeout judged it on the head. */
export interface StatusBypassCheck {
  id: string;
  kind: string;
  state: string;
  attempt: number | null;
  /** The finding, or the last lines of the check's output. */
  finding: string;
}

/** The review rounds that ran out, shown with the choice on the item page. */
export interface StatusReviewRounds {
  rounds: { head: string; findings: number }[];
  open: { severity: string; location: string; bugClass: string }[];
  /** The class of bug reported most often across the rounds. */
  bugClass: string | null;
  /** How many more rounds Keep going grants, when the policy says. */
  limit: number | null;
  /** Whether Split the issue is offered. */
  split?: boolean;
  /** Why Paws recommends splitting; Split leads the choices when set. */
  recommendSplit?: string;
}

export type StatusPrCiWait = { kind: "pr_ci"; runUrl: string | null; since: string };

export type StatusCheckWait =
  | { kind: "slot" }
  | { kind: "usage_limit"; agent: string; resetsAt: string | null }
  | { kind: "sign_in"; agent: string }
  | { kind: "ci"; check: "test"; head: string; runUrl: string | null; since: string };

export interface StatusCheck {
  runner?: string | null;
  lastActivityAt?: string | null;
  waiting?: StatusCheckWait | null;
  lastAction?: string | null;
  id: string;
  kind: CheckKind;
  state: CheckState;
  command: string;
  detail: string | null;
  attempt?: number | null;
  timeoutSeconds?: number | null;
  elapsedMs?: number | null;
  exitCode?: number | null;
  timedOut?: boolean;
  timeoutReason?: string | null;
  stdout?: string | null;
  stderr?: string | null;
  truncated?: boolean;
  findings?: string | null;
  logPath?: string | null;
  evidencePath?: string | null;
  active?: boolean;
  tokens?: number | null;
  /** On a `rule`: SHA-256 of the probe that ran, from its result. Only in the item detail. */
  probeSha256?: string | null;
  /** On a failed `rule`: the decision a person made or is asked to make. */
  approval?: StatusRuleApproval;
  failedTests?: StatusFailedTests | null;
  testSelection?: StatusTestSelection | null;
  selectedFileCount?: number | null;
  liveTail?: string | null;
  liveAt?: number | null;
}

export interface StatusFailedTests {
  total: number;
  shown: {
    file?: string;
    name?: string;
    message: string;
    kind: "failed" | "error" | "skipped-crash";
  }[];
}

export interface StatusTestSelection {
  mode: "full" | "selected";
  reasons: string[];
  selected: number;
  total?: number;
  base: string;
  head?: string;
  selectedBy?: "graph" | "direct";
}

/** Who decided a failed rule, why, and the commit the decision covers. */
export interface StatusRuleApproval {
  state: RuleApprovalState;
  /** For `waiting`: the open question the Approve and Send back buttons answer. */
  questionId: string | null;
  /** The head commit the decision is bound to. */
  head: string;
  /** Display name of the person who approved or bypassed it. */
  by: string | null;
  reason: string | null;
  at: string | null;
}

export interface StatusVerdict {
  itemId: string;
  /** The `StatusRun.id` of the attempt this verdict belongs to, when the issue had several. */
  runId?: string;
  decision: VerdictDecision;
  attempt: number;
  maxAttempts: number;
  summary: string;
  failingCheck: string | null;
  baseSha: string | null;
  headSha: string | null;
  sealed: boolean;
  checks: StatusCheck[];
  links: StatusLink[];
  policyDigest?: string | null;
  policyPath?: string | null;
  attempts?: StatusCloseoutAttempt[];
  /** Each review item's rounds with their findings. Only the item detail endpoint sends them. */
  reviews?: StatusReview[];
  /** Rules whose paths matched none of the change, by id. */
  skippedRules?: string[];
}

export const REVIEW_SEVERITIES = ["P0", "P1", "P2", "P3"] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];
/** A finding against the previous round of its review: `new`, or `open` when that round had it. */
export const REVIEW_FINDING_SINCE = ["new", "open"] as const;
export type ReviewFindingSince = (typeof REVIEW_FINDING_SINCE)[number];

/** One review item (`independent-review`, `security-review`) of a candidate's Closeout. */
export interface StatusReview {
  id: string;
  /** Each stored review record, oldest first. The last is the latest evaluation. */
  rounds: StatusReviewRound[];
}

/** One review record: `~/.paws/closeout/evidence/<task>/evidence/<policy>/<head>/<item>/<n>.json`. */
export interface StatusReviewRound {
  attempt: number;
  baseSha: string;
  headSha: string;
  /** Findings at this rank or worse fail the item unless they are pre-existing. */
  failOn: ReviewSeverity | null;
  findings: StatusReviewFinding[];
  /** Findings of the previous round that no finding of this round matches. */
  fixed: StatusReviewFinding[];
}

/** One finding as the reviewer wrote it. All text is model output. */
export interface StatusReviewFinding {
  severity: ReviewSeverity;
  location: string;
  explanation: string;
  evidence: string;
  /** The line was not changed in `base..head`, so the finding never fails the item. */
  preExisting: boolean;
  /** The finding meets `failOn` and is not pre-existing, so it failed the item. */
  blocking: boolean;
  /** Null in a review's first round and in `fixed`. */
  since: ReviewFindingSince | null;
  /** The Linear issue filed from this pre-existing finding, on any item. */
  filed?: StatusFiledIssue;
}

/** A Linear issue filed from a review finding. */
export interface StatusFiledIssue {
  identifier: string;
  url: string | null;
}

/** `POST` `{ itemId, reviewId, location, explanation }`: file a pre-existing finding in Linear. */
export const FINDING_ISSUE_PATH = "/api/review-findings/issues";

/** `POST` `{ itemId, version }`: start a follow-up kept in Paws. */
export const FOLLOW_UP_START_PATH = "/api/follow-ups/start";

/** `POST` `{ itemId }`: dismiss a follow-up kept in Paws before it starts. */
export const FOLLOW_UP_DISMISS_PATH = "/api/follow-ups/dismiss";

export const WORK_ARCHIVE_PATH = "/api/work/archive";

/** One Closeout run of a candidate (head and policy), oldest first in `StatusVerdict.attempts`. */
export interface StatusCloseoutAttempt {
  number: number;
  /** Retry-budget round, 1-based. A rebased head re-checked before the merge starts the next one. */
  round?: number;
  decision: VerdictDecision;
  startedAt: string;
  baseSha: string | null;
  headSha: string | null;
  policyDigest: string | null;
  checks: StatusCheck[];
  /** Rules whose paths matched none of the change, by id. */
  skippedRules?: string[];
}

export const CI_CHECK_STATES = ["passed", "failed", "running", "skipped"] as const;
export const CI_LOG_SOURCES = ["actions", "summary"] as const;
/** What Paws did after a failed CI read: sent it back to the agent, asked in Linear, or stopped. */
export const CI_ROUND_NEXT = ["agent", "asked", "failed"] as const;
export type CiCheckState = (typeof CI_CHECK_STATES)[number];
export type CiLogSource = (typeof CI_LOG_SOURCES)[number];
export type CiRoundNext = (typeof CI_ROUND_NEXT)[number];

/** One check on the pull request's head commit. */
export interface StatusCiCheck {
  name: string;
  state: CiCheckState;
  url: string | null;
  startedAt: string | null;
  completedAt: string | null;
  /** The end of a failing check's log: the GitHub Actions job log, otherwise its summary text. */
  logTail: string | null;
  logPath?: string;
  logSource: CiLogSource | null;
}

/** One failed CI read of a head, oldest first in `IssueDetailResponse.ciRounds`. */
export interface StatusCiRound {
  itemId: string;
  /** The stored run (an attempt in `StatusRun.attempts`) that was current when CI failed. */
  runId: string | null;
  /** 1-based, per item. */
  round: number;
  head: string;
  next: CiRoundNext;
  /** The fix number when `next` is `agent`, for example 1 in "fix 1 of 3". */
  fix: number | null;
  fixLimit: number;
  recordedAt: string;
  checks: StatusCiCheck[];
}

export interface StatusMergeStep {
  name: string;
  state: StepState;
  detail: string | null;
}

/** What a task in the merge queue waits for. */
export const MERGE_WAIT_REASONS = [
  "ahead",
  "ci",
  "review",
  "branch_update",
  "closeout",
  "rate_limit",
] as const;
export type MergeWaitReason = (typeof MERGE_WAIT_REASONS)[number];
/** Settings → Merging. `queue` merges one at a time per repository. */
export const MERGE_ORDERS = ["queue", "ci-green"] as const;
export type MergeOrderSetting = (typeof MERGE_ORDERS)[number];
export const MAIN_MOVED_CHOICES = ["overlap", "green", "ci", "closeout"] as const;
export type MainMovedSetting = (typeof MAIN_MOVED_CHOICES)[number];

/** The merge settings a task resolved, and the issue rule's label when a rule chose them. */
export interface StatusMergeSettings {
  order: MergeOrderSetting;
  mainMoved: MainMovedSetting;
  rule: string | null;
}

export interface StatusCiWait {
  head: string | null;
  startedAt: string | null;
  checks: (StatusCiCheck & { required: boolean })[];
  passed: number;
  total: number;
}

export interface StatusMergeEntry {
  ciWait?: StatusCiWait;
  waiting?: StatusPrCiWait;
  /** Place in its repository's queue, 1 moves. Null when the task holds no place. */
  position: number | null;
  itemId: string;
  /** `owner/repo`. Null when Paws knows no repository for the task. */
  repository: string | null;
  enqueuedAt: string;
  /** When Closeout accepted the current change. */
  acceptedAt: string;
  waitingFor: MergeWaitReason;
  detail: string | null;
  settings: StatusMergeSettings;
  steps: StatusMergeStep[];
  /** For `ahead`: the task that merges first and the files both change. */
  after?: { itemId: string; files: string[] };
}

/** A pull request that merged, or a task that left the queue for the agent, in the last 24 hours. */
export interface StatusMergeOutcome {
  itemId: string;
  /** `owner/repo`. Null when Paws knows no repository for the task. */
  repository: string | null;
  outcome: "merged" | "back_with_agent";
  /** For `back_with_agent`: CI failed or the branch update conflicted. */
  reason: "ci_failed" | "conflict" | null;
  at: string;
  settings: StatusMergeSettings;
}

export interface StatusProject {
  name: string;
  team: string;
  repo: string;
  workspace: string | null;
}

export const GENERATED_AT_HEADER = "Paws-Generated-At";

export const RISK_TIERS = ["high", "normal"] as const;
export const RISK_LISTS = ["settings", "file", "built-in"] as const;
export type RiskTier = (typeof RISK_TIERS)[number];
export type RiskList = (typeof RISK_LISTS)[number];

/** A changed path a high-risk glob matched. `lists` is empty for a head classified before Paws recorded it. */
export interface StatusRiskPath {
  path: string;
  lists: RiskList[];
}

/**
 * The item's risk tier from the latest classified head, the high-risk paths it changed, and the
 * `security-review` check of its Closeout. `tier` and `head` are null until Paws classifies a
 * head, which it does when Closeout accepts one. `securityReview` is null when the item's
 * Closeout has no `security-review` check.
 */
export interface StatusItemRisk {
  /** Shared merge-gate explanation for the classified head. */
  automaticApproval?: string;
  tier: RiskTier | null;
  head: string | null;
  base: string | null;
  classifiedAt: string | null;
  paths: StatusRiskPath[];
  securityReview: { state: CheckState; detail: string | null; head: string | null } | null;
}

/** Bytes of each stream the check log endpoint returns unless the full log is asked for. */
export const CHECK_LOG_TAIL_BYTES = 64 * 1024;

export const ISSUES_API_PATH = "/api/issues";

export type IssueListItem = Pick<
  StatusItem,
  | "id"
  | "title"
  | "state"
  | "project"
  | "blockers"
  | "queue"
  | "held"
  | "doing"
  | "activeMs"
  | "stateTimes"
  | "ownerId"
  | "currentPhase"
  | "origin"
  | "version"
  | "archivedAt"
  | "archivable"
> & {
  agent?: string;
  finishedAt?: string;
  pullNumber?: number;
  /** The issue's session in Linear. Absent for work that did not come from Linear. */
  linearUrl?: string;
};

const LIST_STATE_MIN_MS = 60_000;

export function issueListItem(item: StatusItem): IssueListItem {
  const {
    id,
    title,
    state,
    project,
    blockers,
    queue,
    held,
    doing,
    activeMs,
    stateTimes,
    agent,
    pr,
    ownerId,
    currentPhase,
    origin,
    session,
    version,
    archivedAt,
    archivable,
  } = item;
  const finishedAt = pr?.mergedAt ?? (stateTimes?.current === null ? stateTimes.until : undefined);
  return {
    id,
    title,
    state,
    project,
    blockers,
    agent,
    ...(ownerId === undefined ? {} : { ownerId }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(pr ? { pullNumber: pr.number } : {}),
    ...(queue === undefined ? {} : { queue }),
    ...(held === undefined ? {} : { held }),
    ...(currentPhase === undefined ? {} : { currentPhase }),
    ...(origin === undefined ? {} : { origin }),
    ...(version === undefined ? {} : { version }),
    ...(archivedAt === undefined ? {} : { archivedAt }),
    ...(archivable === true ? { archivable: true } : {}),
    ...(session === undefined ? {} : { linearUrl: session.url }),
    ...(doing === undefined ? {} : { doing, ...(activeMs === undefined ? {} : { activeMs }) }),
    ...(stateTimes === undefined || stateTimes.current === null
      ? {}
      : {
          stateTimes: {
            ...stateTimes,
            states: stateTimes.states.filter((entry) => entry.ms >= LIST_STATE_MIN_MS),
          },
        }),
  };
}

export interface IssueListResponse {
  source: StatusSource;
  generatedAt: string;
  project: StatusProject;
  issues: IssueListItem[];
}

type StatusCiRun = ReturnType<typeof readCiRun>;

const ISSUE_VM_STATES = ["creating", "awake", "asleep", "unknown", "deleting", "failed"] as const;

const ISSUE_VM_PHASES = [
  "waiting",
  "requested",
  "creating",
  "securing",
  "booting",
  "packages",
  "installing",
  "connecting",
  "online",
  "ready",
  "waking",
  "sleeping",
  "asleep",
  "failed",
  "removing",
] as const;

export type StatusIssueVm = {
  provider: string;
  state: (typeof ISSUE_VM_STATES)[number];
  phase?: (typeof ISSUE_VM_PHASES)[number];
  since?: string;
  detail?: string | null;
};

const ISSUE_VM_ATTEMPT_STATES = [...ISSUE_VM_STATES, "deleted"] as const;

/**
 * One issue VM the item had, oldest first in `issueVmAttempts`. A null time is a setup step
 * Paws did not record for this VM; `failure` is one redacted line.
 */
export type StatusIssueVmAttempt = {
  attempt: number;
  provider: string;
  state: (typeof ISSUE_VM_ATTEMPT_STATES)[number];
  runner: string | null;
  host: string | null;
  /** The VM's name at its provider once it exists; absent or null on a VM host. */
  name?: string | null;
  requestedAt: string;
  createdAt: string | null;
  packagesAt: string | null;
  runnerInstallAt: string | null;
  runnerOnlineAt: string | null;
  reusedAt: string | null;
  endedAt: string | null;
  failure: string | null;
};

function readIssueVmAttempt(input: unknown, path: string): StatusIssueVmAttempt {
  const body = object(input, path);
  return {
    attempt: count(body, "attempt", path),
    provider: string(body, "provider", path),
    state: oneOf(string(body, "state", path), ISSUE_VM_ATTEMPT_STATES, `${path}.state`),
    runner: nullableText(body, "runner", path),
    host: nullableText(body, "host", path),
    ...(body.name === undefined ? {} : { name: nullableText(body, "name", path) }),
    requestedAt: dateString(body, "requestedAt", path),
    createdAt: nullableDate(body, "createdAt", path),
    packagesAt: nullableDate(body, "packagesAt", path),
    runnerInstallAt: nullableDate(body, "runnerInstallAt", path),
    runnerOnlineAt: nullableDate(body, "runnerOnlineAt", path),
    reusedAt: nullableDate(body, "reusedAt", path),
    endedAt: nullableDate(body, "endedAt", path),
    failure: nullableText(body, "failure", path),
  };
}

export interface StatusAgentCheck {
  id: string;
  state: "running" | "passed" | "failed";
  startedAt: string;
  finishedAt: string | null;
  attempt: number;
  detail: string | null;
}

export interface IssueDetailResponse {
  source: StatusSource;
  generatedAt: string;
  project: StatusProject;
  issue: StatusItem;
  costItemId?: string;
  issueVm?: StatusIssueVm;
  /** Every issue VM the item had, oldest first; absent when it never had one. */
  issueVmAttempts?: StatusIssueVmAttempt[];
  earlierSessions: StatusItem[];
  blocks: string[];
  risk: StatusItemRisk | null;
  runs: StatusRun[];
  questions: StatusQuestion[];
  verdicts: StatusVerdict[];
  agentChecks?: StatusAgentCheck[];
  evidence: StatusEvidence[];
  ciRounds: StatusCiRound[];
  ciRuns?: StatusCiRun[];
  mergeQueue: StatusMergeEntry[];
  mergeHistory: StatusMergeOutcome[];
  dead: StatusDeadDelivery[];
  followUps: StatusFollowUp[];
  filedFrom?: StatusFiledFrom;
  untrustedFeedback?: StatusUntrustedFeedback[];
  /** Time by state, VM runtime, agent turns and separate costs. Absent from older servers. */
  timeCost?: StatusTimeCost;
  /** The item's Paws session: its activity and every question with who answered it. */
  session?: StatusSessionTimeline;
  /** The latest split Paws stored for this item, read from its split decision. */
  split?: StatusSplit;
  /** Set when a split filed this item's issue as a sub-issue. */
  splitParent?: StatusSplitParent;
}

const SESSION_ACTIVITY_KINDS = ["thought", "action", "response", "error"] as const;
const SESSION_QUESTION_STATUSES = ["queued", "open", "answered", "cancelled"] as const;

export interface StatusSessionTimeline {
  /** The session lives in Paws alone: nothing is posted to Linear. */
  pawsOnly: boolean;
  /** Questions also go to the Linear agent session. */
  mirrorQuestions: boolean;
  /** The item a message from the session page goes to; absent when none can be sent. */
  messageItemId?: string | null;
  /** The work finished or stopped and has a Linear session, so it can start fresh. */
  startFresh?: boolean;
  activities: { kind: (typeof SESSION_ACTIVITY_KINDS)[number]; body: string; at: string }[];
  questions: {
    id: string;
    body: string;
    status: (typeof SESSION_QUESTION_STATUSES)[number];
    answer: string | null;
    answeredByName: string | null;
    askedAt: string;
    answeredAt: string | null;
  }[];
}

export const SPLIT_STATUSES = ["asked", "approved", "auto", "rejected", "edited"] as const;
export type SplitStatus = (typeof SPLIT_STATUSES)[number];

/**
 * A split proposal and its decision. `asked` waits on `questionId`; `stale` marks an `asked`
 * split whose question is no longer open or whose item no longer waits for it. `approved` and
 * `auto` file `drafts` once; `children` holds what was filed, by draft position.
 */
export interface StatusSplit {
  id: string;
  status: SplitStatus;
  questionId: string | null;
  stale: boolean;
  /** 1 for the first proposal on this item; higher after feedback asked for a revision. */
  revision: number;
  proposedAt: string;
  filedAt: string | null;
  closedAt: string | null;
  drafts: StatusSplitDraft[];
  children: StatusSplitChild[];
}

/** One proposed sub-issue. Sections absent from the stored description are left out. */
export interface StatusSplitDraft {
  title: string;
  problem?: string;
  evidence?: string;
  change?: string[];
  hardCases?: string;
  leaveAlone?: string;
  sizeBudget?: number;
  other?: string;
  acceptance: string[];
  /** Positions of earlier drafts that must merge first. */
  waitsFor: number[];
}

export interface StatusSplitChild {
  position: number;
  identifier: string;
  url: string | null;
  merged: boolean;
  /** When the split recorded the merge; absent until it does. */
  mergedAt?: string;
  /** Present when the viewer can open the child's own item. */
  path?: string;
  state?: ItemState;
  /**
   * The child's open questions, as `/api/questions` lists them to this viewer. Present only with
   * `path`; answers go through the question answer route like any other question.
   */
  questions?: StatusQuestion[];
}

/**
 * The parent issue of a sub-issue filed by a split. `path` and `split` are present only when the
 * viewer can open the parent; `position` is this sub-issue's draft in `split.drafts`.
 */
export interface StatusSplitParent {
  identifier: string;
  path?: string;
  position: number;
  split?: StatusSplit;
}

const UNTRUSTED_FEEDBACK_KINDS = [
  "review",
  "review_comment",
  "issue_comment",
  "review_reply",
] as const;

export interface StatusUntrustedFeedback {
  kind: (typeof UNTRUSTED_FEEDBACK_KINDS)[number];
  authorLogin: string | null;
  linked: boolean;
  permission: string | null;
  url: string | null;
  body: string;
  createdAt: string;
}

export interface StatusFollowUp {
  identifier: string;
  title?: string;
  url?: string | null;
  started?: boolean;
  /** Follow-up work kept in Paws that nobody has started: what Start and Dismiss send. */
  proposed?: { itemId: string; version: number };
  /** Follow-up work kept in Paws that a person dismissed before it started. */
  dismissed?: boolean;
  state?: ItemState;
  path?: string;
  pull?: { number: number; url: string; state: PullState } & Pick<StatusPullRequest, "ci" | "size">;
}

export interface StatusFiledFrom {
  identifier: string;
  title?: string;
  path?: string;
}

/**
 * One check's output, from `GET /api/issues/<id>/attempts/<n>/checks/<check id>/log`.
 * Each stream is its last `CHECK_LOG_TAIL_BYTES` unless the path carries `full=1`.
 */
export interface IssueCheckLogResponse {
  findings?: string;
  detail?: string;
  generatedAt: string;
  stdout: string;
  stderr: string;
  /** True when either stream was cut here. `fullPath` returns all of both. */
  truncated: boolean;
  fullPath: string | null;
}

export type IssueListParseResult =
  | { ok: true; response: IssueListResponse }
  | { ok: false; error: string };
export type IssueDetailParseResult =
  | { ok: true; response: IssueDetailResponse }
  | { ok: false; error: string };
export type IssueCheckLogParseResult =
  | { ok: true; response: IssueCheckLogResponse }
  | { ok: false; error: string };

export function issuePath(id: string): string {
  return `${ISSUES_API_PATH}/${encodeURIComponent(id)}`;
}

/** The log path of check `checkId` in Closeout attempt `attempt` of the issue `issueId`. */
export function issueCheckLogPath(
  issueId: string,
  attempt: number,
  checkId: string,
  options: { full?: boolean; ci?: boolean } = {},
): string {
  const query = new URLSearchParams();
  if (options.ci) query.set("ci", "1");
  if (options.full) query.set("full", "1");
  const search = query.toString() ? `?${query.toString()}` : "";
  return `${issuePath(issueId)}/attempts/${attempt}/checks/${encodeURIComponent(checkId)}/log${search}`;
}

function readResourceHead(body: Record<string, unknown>, path: string) {
  return {
    source: oneOf(string(body, "source", path), SOURCES, `${path}.source`),
    generatedAt: dateString(body, "generatedAt", path),
    project: readProject(body.project),
  };
}

function parsed<T>(read: () => T, at: string, fallback: string) {
  try {
    return { ok: true as const, response: read() };
  } catch (error) {
    journalCaught(error, at, null);
    return { ok: false as const, error: error instanceof Error ? error.message : fallback };
  }
}

export function parseIssueListResponse(input: unknown): IssueListParseResult {
  return parsed(
    () => {
      const path = "issues";
      const body = object(input, path);
      const head = readResourceHead(body, path);
      return {
        ...head,
        issues: array(body, "issues", path).map((entry, index) =>
          readListItem(entry, `${path}.issues[${index}]`),
        ),
      };
    },
    "contract.parseIssueListResponse",
    "Invalid issue list",
  );
}

function readCiRun(input: unknown, path: string) {
  const body = object(input, path);
  return {
    head: string(body, "head", path),
    kind: oneOf(string(body, "kind", path), ["candidate", "pull_request"], path),
    runId: count(body, "runId", path),
    attempt: count(body, "attempt", path),
    status: string(body, "status", path),
    conclusion: nullableText(body, "conclusion", path),
    updatedAt: string(body, "updatedAt", path),
    completedAt: nullableDate(body, "completedAt", path),
    url: string(body, "url", path),
    failedJobs: array(body, "failedJobs", path).map((entry) => {
      const job = object(entry, path);
      return {
        name: string(job, "name", path),
        tests: array(job, "tests", path).map((value) => {
          const test = object(value, path);
          return {
            name: string(test, "name", path),
            location: nullableText(test, "location", path),
          };
        }),
      };
    }),
  };
}

function readAgentCheck(input: unknown, path: string): StatusAgentCheck {
  const body = object(input, path);
  return {
    id: string(body, "id", path),
    state: oneOf(string(body, "state", path), ["running", "passed", "failed"], path),
    startedAt: dateString(body, "startedAt", path),
    finishedAt: nullableDate(body, "finishedAt", path),
    attempt: count(body, "attempt", path),
    detail: nullableText(body, "detail", path),
  };
}

export function parseIssueDetailResponse(input: unknown): IssueDetailParseResult {
  return parsed(
    () => {
      const path = "issue";
      const body = object(input, path);
      const head = readResourceHead(body, path);
      const list = <T>(key: string, read: (entry: unknown, at: string) => T) =>
        array(body, key, path).map((entry, index) => read(entry, `${path}.${key}[${index}]`));
      const vm = body.issueVm === undefined ? null : object(body.issueVm, "issue.issueVm");
      return {
        ...head,
        issue: readItem(body.issue, 0),
        ...(body.costItemId === undefined ? {} : { costItemId: string(body, "costItemId", path) }),
        ...(vm === null
          ? {}
          : {
              issueVm: {
                provider: string(vm, "provider", "issue.issueVm"),
                state: oneOf(
                  string(vm, "state", "issue.issueVm"),
                  ISSUE_VM_STATES,
                  "issue.issueVm.state",
                ),
                ...(vm.phase === undefined
                  ? {}
                  : {
                      phase: oneOf(
                        string(vm, "phase", "issue.issueVm"),
                        ISSUE_VM_PHASES,
                        "issue.issueVm.phase",
                      ),
                      since: dateString(vm, "since", "issue.issueVm"),
                      detail: nullableText(vm, "detail", "issue.issueVm"),
                    }),
              },
            }),
        ...(body.issueVmAttempts === undefined
          ? {}
          : { issueVmAttempts: list("issueVmAttempts", readIssueVmAttempt) }),
        earlierSessions: array(body, "earlierSessions", path).map((entry, index) =>
          readItem(entry, index + 1),
        ),
        blocks: stringArray(body, "blocks", path),
        risk: readItemRisk(body.risk),
        runs: array(body, "runs", path).map((entry, index) => readRun(entry, index)),
        questions: array(body, "questions", path).map((entry, index) => readQuestion(entry, index)),
        verdicts: array(body, "verdicts", path).map((entry, index) => readVerdict(entry, index)),
        agentChecks: body.agentChecks === undefined ? [] : list("agentChecks", readAgentCheck),
        evidence: list("evidence", readEvidence),
        ciRounds: list("ciRounds", readCiRound),
        ciRuns: body.ciRuns === undefined ? [] : list("ciRuns", readCiRun),
        mergeQueue: array(body, "mergeQueue", path).map((entry, index) =>
          readMerge(entry, index, head.project.repo),
        ),
        mergeHistory: list("mergeHistory", (entry, at) =>
          readMergeOutcome(entry, at, head.project.repo),
        ),
        dead: list("dead", readDeadDelivery),
        followUps: body.followUps === undefined ? [] : list("followUps", readFollowUp),
        ...(body.filedFrom === undefined
          ? {}
          : { filedFrom: readFiledFrom(body.filedFrom, `${path}.filedFrom`) }),
        ...(body.untrustedFeedback === undefined
          ? {}
          : { untrustedFeedback: list("untrustedFeedback", readUntrustedFeedback) }),
        ...(body.session === undefined
          ? {}
          : { session: readSessionTimeline(body.session, `${path}.session`) }),
        ...timeCostOf(body.timeCost),
        ...(body.split === undefined ? {} : { split: readSplit(body.split, `${path}.split`) }),
        ...(body.splitParent === undefined
          ? {}
          : { splitParent: readSplitParent(body.splitParent, `${path}.splitParent`) }),
      };
    },
    "contract.parseIssueDetailResponse",
    "Invalid issue detail",
  );
}

function timeCostOf(input: unknown): { timeCost?: StatusTimeCost } {
  const timeCost = readTimeCost(input, "issue.timeCost", (error) =>
    journalCaught(error, "contract.readTimeCost", null),
  );
  return timeCost === undefined ? {} : { timeCost };
}

export function parseIssueCheckLogResponse(input: unknown): IssueCheckLogParseResult {
  return parsed(
    () => {
      const path = "log";
      const body = object(input, path);
      return {
        generatedAt: dateString(body, "generatedAt", path),
        ...(body.findings !== undefined ? { findings: string(body, "findings", path) } : {}),
        ...(body.detail !== undefined ? { detail: string(body, "detail", path) } : {}),
        stdout: string(body, "stdout", path),
        stderr: string(body, "stderr", path),
        truncated: boolean(body, "truncated", path),
        fullPath: body.fullPath === null ? null : text(body, "fullPath", path),
      };
    },
    "contract.parseIssueCheckLogResponse",
    "Invalid check log",
  );
}

export const SETUP_API_PATH = "/api/setup";

export interface SetupResponse {
  helperKey?: boolean;
  role: "admin" | "member";
  /** The workspace is connected to a Linear organization. */
  linear: boolean;
  /** The workspace's name. */
  workspace?: string;
  github: boolean;
  issueVms: boolean;
  ownRunner: boolean;
  agent: boolean;
  delegated: boolean;
}

export function parseSetupResponse(input: unknown) {
  return parsed<SetupResponse>(
    () => {
      const path = "setup";
      const body = object(input, path);
      return {
        role: oneOf(string(body, "role", path), ["admin", "member"], `${path}.role`),
        linear: body["linear"] === undefined ? true : boolean(body, "linear", path),
        ...(body["workspace"] === undefined ? {} : { workspace: string(body, "workspace", path) }),
        github: boolean(body, "github", path),
        ...(body["helperKey"] === undefined ? {} : { helperKey: boolean(body, "helperKey", path) }),
        issueVms: boolean(body, "issueVms", path),
        ownRunner: boolean(body, "ownRunner", path),
        agent: boolean(body, "agent", path),
        delegated: boolean(body, "delegated", path),
      };
    },
    "contract.parseSetupResponse",
    "Invalid setup facts",
  );
}

export const OVERVIEW_API_PATH = "/api/overview";

export interface OverviewIssue extends Pick<
  StatusItem,
  | "id"
  | "title"
  | "state"
  | "project"
  | "blockers"
  | "pr"
  | "queue"
  | "held"
  | "mergeQueue"
  | "mergePhase"
  | "timeline"
  | "stateTimes"
  | "doing"
  | "activeMs"
  | "currentPhase"
> {
  workState?: "paused" | "failed";
  visualReviews?: Pick<StatusVisualReview, "round" | "state">[];
  run: { state: RunState; usagePause?: StatusUsagePause } | null;
  verdict:
    | (Pick<StatusVerdict, "decision"> &
        Partial<Pick<StatusVerdict, "attempt" | "maxAttempts" | "failingCheck">>)
    | null;
  mergeDetail?: string;
  ciWait?: StatusCiWait;
}

export interface OverviewQuestion {
  id: string;
  itemId: string;
  title: string;
  linkAsk: Pick<StatusLinkAsk, "kind" | "title" | "detail"> | null;
}

export interface OverviewResponse {
  source: StatusSource;
  generatedAt: string;
  issues: OverviewIssue[];
  questions: OverviewQuestion[];
  mergedTimes: StatusMergedTimes | null;
  intake: StatusIntakeEntry[];
  linearBudget: StatusLinearBudget | null;
  linearWebhook: StatusLinearWebhook | null;
  pushOutages: StatusPushOutage[];
  mergeQueueCount: number;
}

export type OverviewParseResult =
  | { ok: true; response: OverviewResponse }
  | { ok: false; error: string };

export function parseOverviewResponse(input: unknown): OverviewParseResult {
  return parsed(
    () => {
      const path = "overview";
      const body = object(input, path);
      const list = <T>(key: string, read: (entry: unknown, at: string) => T) =>
        array(body, key, path).map((entry, index) => read(entry, `${path}.${key}[${index}]`));
      const nullable = <T>(key: string, read: (entry: unknown, at: string) => T) =>
        body[key] === null ? null : read(body[key], `${path}.${key}`);
      return {
        source: oneOf(string(body, "source", path), SOURCES, `${path}.source`),
        generatedAt: dateString(body, "generatedAt", path),
        issues: list("issues", readOverviewIssue),
        questions: list("questions", readOverviewQuestion),
        mergedTimes: nullable("mergedTimes", readMergedTimes),
        intake: list("intake", readIntake),
        linearBudget: nullable("linearBudget", readLinearBudget),
        linearWebhook: nullable("linearWebhook", readLinearWebhook),
        pushOutages: list("pushOutages", readPushOutage),
        mergeQueueCount: count(body, "mergeQueueCount", path),
      };
    },
    "contract.parseOverviewResponse",
    "Invalid overview",
  );
}

function readListItem(input: unknown, path: string): IssueListItem {
  const body = object(input, path);
  const optional = <K extends string, T>(key: K, read: (entry: unknown, at: string) => T) =>
    (body[key] === undefined ? {} : { [key]: read(body[key], `${path}.${key}`) }) as {
      [P in K]?: T;
    };
  return {
    id: text(body, "id", path),
    title: text(body, "title", path),
    state: oneOf(string(body, "state", path), ITEM_STATES, `${path}.state`),
    project: readItemProject(body.project, `${path}.project`),
    blockers: stringArray(body, "blockers", path),
    ...(body.ownerId === undefined ? {} : { ownerId: text(body, "ownerId", path) }),
    ...(body.agent === undefined ? {} : { agent: text(body, "agent", path) }),
    ...(body.finishedAt === undefined ? {} : { finishedAt: dateString(body, "finishedAt", path) }),
    ...(body.version === undefined ? {} : { version: count(body, "version", path) }),
    ...(body.archivedAt === undefined ? {} : { archivedAt: dateString(body, "archivedAt", path) }),
    ...(body.archivable === undefined ? {} : { archivable: boolean(body, "archivable", path) }),
    ...(body.pullNumber === undefined ? {} : { pullNumber: count(body, "pullNumber", path) }),
    ...optional("queue", readQueue),
    ...optional("held", readHeld),
    ...optional("doing", readDoing),
    ...(body.activeMs === undefined ? {} : { activeMs: count(body, "activeMs", path) }),
    ...optional("stateTimes", readStateTimes),
    ...readCurrentPhase(body, path),
    ...optional("origin", readOrigin),
    ...(body.linearUrl === undefined ? {} : { linearUrl: text(body, "linearUrl", path) }),
  };
}

function readOrigin(input: unknown, path: string): StatusItemOrigin {
  const body = object(input, path);
  return {
    via: oneOf(string(body, "via", path), ORIGIN_VIAS, `${path}.via`),
    proposedBy: text(body, "proposedBy", path),
    client: text(body, "client", path),
  };
}

function readStart(input: unknown, path: string): StatusItemStart {
  const body = object(input, path);
  const state = oneOf(string(body, "state", path), START_STATES, `${path}.state`);
  return state === "requested"
    ? { state, requestedAt: dateString(body, "requestedAt", path) }
    : { state, owner: text(body, "owner", path), startedAt: dateString(body, "startedAt", path) };
}

function readOverviewIssue(input: unknown, path: string): OverviewIssue {
  const body = object(input, path);
  const optional = <K extends string, T>(key: K, read: (entry: unknown, at: string) => T) =>
    (body[key] === undefined ? {} : { [key]: read(body[key], `${path}.${key}`) }) as {
      [P in K]?: T;
    };
  const run = body.run === null ? null : object(body.run, `${path}.run`);
  const verdict = body.verdict === null ? null : object(body.verdict, `${path}.verdict`);
  return {
    id: text(body, "id", path),
    title: text(body, "title", path),
    state: oneOf(string(body, "state", path), ITEM_STATES, `${path}.state`),
    project: readItemProject(body.project, `${path}.project`),
    blockers: stringArray(body, "blockers", path),
    pr: readPr(body.pr, `${path}.pr`),
    ...(body.workState === undefined
      ? {}
      : {
          workState: oneOf(
            string(body, "workState", path),
            ["paused", "failed"] as const,
            `${path}.workState`,
          ),
        }),
    ...optional("queue", readQueue),
    ...optional("held", readHeld),
    ...optional("mergeQueue", readMergeQueue),
    ...readMergePhase(body, path),
    ...optional("ciWait", readLiveCiWait),
    ...(body.mergeDetail === undefined ? {} : { mergeDetail: text(body, "mergeDetail", path) }),
    ...(body.timeline === undefined
      ? {}
      : {
          timeline: array(body, "timeline", path).map((event, index) =>
            readItemEvent(event, `${path}.timeline[${index}]`),
          ),
        }),
    ...optional("stateTimes", readStateTimes),
    ...optional("doing", readDoing),
    ...(body.activeMs === undefined ? {} : { activeMs: count(body, "activeMs", path) }),
    ...readCurrentPhase(body, path),
    ...(body.visualReviews === undefined
      ? {}
      : {
          visualReviews: array(body, "visualReviews", path).map((review, index) => {
            const where = `${path}.visualReviews[${index}]`;
            const fields = object(review, where);
            return {
              round: positiveInteger(fields, "round", where),
              state: oneOf(string(fields, "state", where), VISUAL_REVIEW_STATES, `${where}.state`),
            };
          }),
        }),
    run:
      run === null
        ? null
        : {
            state: oneOf(string(run, "state", `${path}.run`), RUN_STATES, `${path}.run.state`),
            ...(run.usagePause === undefined
              ? {}
              : { usagePause: readUsagePause(run.usagePause, `${path}.run.usagePause`) }),
          },
    verdict:
      verdict === null
        ? null
        : {
            decision: oneOf(
              string(verdict, "decision", `${path}.verdict`),
              VERDICT_DECISIONS,
              `${path}.verdict.decision`,
            ),
            ...(verdict.attempt === undefined
              ? {}
              : { attempt: count(verdict, "attempt", `${path}.verdict`) }),
            ...(verdict.maxAttempts === undefined
              ? {}
              : { maxAttempts: count(verdict, "maxAttempts", `${path}.verdict`) }),
            ...(verdict.failingCheck === undefined
              ? {}
              : {
                  failingCheck:
                    verdict.failingCheck === null
                      ? null
                      : text(verdict, "failingCheck", `${path}.verdict`),
                }),
          },
  };
}

function readOverviewQuestion(input: unknown, path: string): OverviewQuestion {
  const body = object(input, path);
  const ask = body.linkAsk === null ? null : object(body.linkAsk, `${path}.linkAsk`);
  return {
    id: text(body, "id", path),
    itemId: text(body, "itemId", path),
    title: string(body, "title", path),
    linkAsk:
      ask === null
        ? null
        : {
            kind: oneOf(
              string(ask, "kind", `${path}.linkAsk`),
              LINK_ASK_KINDS,
              `${path}.linkAsk.kind`,
            ),
            title: string(ask, "title", `${path}.linkAsk`),
            detail: string(ask, "detail", `${path}.linkAsk`),
          },
  };
}

/** The waits on work the signed-in person started: their Needs your input list. */
export const NEEDS_INPUT_API_PATH = "/api/needs-input";

const NEEDS_INPUT_WAITS = ["question", "rounds", "closeout", "start", "risk"] as const;

export interface NeedsInputEntry {
  questionId: string | null;
  itemId: string;
  itemKey: string;
  title: string;
  /**
   * A question to answer, spent review rounds to decide, a blocked Closeout, a start to approve,
   * or a risk approval.
   */
  wait: (typeof NEEDS_INPUT_WAITS)[number];
  askedAt: number;
}

export interface NeedsInputResponse {
  count: number;
  items: NeedsInputEntry[];
  results?: {
    itemId: string;
    itemKey: string;
    title: string;
    state: "failed" | "completed" | "merged";
    endedAt: number;
  }[];
}

export function parseNeedsInputResponse(input: unknown) {
  return parsed(
    () => {
      const path = "needsInput";
      const body = object(input, path);
      const items = array(body, "items", path).map((entry, index) => {
        const at = `${path}.items[${index}]`;
        const item = object(entry, at);
        return {
          questionId: nullableText(item, "questionId", at),
          itemId: text(item, "itemId", at),
          itemKey: text(item, "itemKey", at),
          title: string(item, "title", at),
          wait: oneOf(string(item, "wait", at), NEEDS_INPUT_WAITS, `${at}.wait`),
          askedAt: count(item, "askedAt", at),
        };
      });
      const results =
        body.results === undefined
          ? []
          : array(body, "results", path).map((entry, index) => {
              const at = `${path}.results[${index}]`;
              const item = object(entry, at);
              return {
                itemId: text(item, "itemId", at),
                itemKey: text(item, "itemKey", at),
                title: string(item, "title", at),
                state: oneOf(
                  string(item, "state", at),
                  ["failed", "completed", "merged"] as const,
                  at,
                ),
                endedAt: count(item, "endedAt", at),
              };
            });
      return { count: count(body, "count", path), items, ...(results.length ? { results } : {}) };
    },
    "contract.parseNeedsInputResponse",
    "Invalid Needs your input list",
  );
}

export const QUESTIONS_API_PATH = "/api/questions";

export interface QuestionIssue {
  id: string;
  title: string;
  agent: string;
}

export interface QuestionCard extends StatusQuestion {
  issue: QuestionIssue;
}

export interface QuestionListResponse {
  source: StatusSource;
  generatedAt: string;
  questions: QuestionCard[];
}

export interface QuestionDetailResponse {
  source: StatusSource;
  generatedAt: string;
  question: QuestionCard;
}

export function questionPath(id: string): string {
  return `${QUESTIONS_API_PATH}/${encodeURIComponent(id)}`;
}

function readQuestionCard(input: unknown, index: number): QuestionCard {
  const question = readQuestion(input, index);
  const path = `questions[${index}].issue`;
  const issue = object(object(input, `questions[${index}]`).issue, path);
  const card = {
    ...question,
    issue: {
      id: text(issue, "id", path),
      title: string(issue, "title", path),
      agent: text(issue, "agent", path),
    },
  };
  if (card.issue.id !== card.itemId)
    throw new DashboardContractError(`${path}.id must be the question's itemId`);
  return card;
}

export function parseQuestionListResponse(input: unknown) {
  return parsed(
    () => {
      const path = "questions";
      const body = object(input, path);
      return {
        source: oneOf(string(body, "source", path), SOURCES, `${path}.source`),
        generatedAt: dateString(body, "generatedAt", path),
        questions: array(body, "questions", path).map((entry, index) =>
          readQuestionCard(entry, index),
        ),
      };
    },
    "contract.parseQuestionListResponse",
    "Invalid question list",
  );
}

export function parseQuestionDetailResponse(input: unknown) {
  return parsed(
    () => {
      const path = "question";
      const body = object(input, path);
      return {
        source: oneOf(string(body, "source", path), SOURCES, `${path}.source`),
        generatedAt: dateString(body, "generatedAt", path),
        question: readQuestionCard(body.question, 0),
      };
    },
    "contract.parseQuestionDetailResponse",
    "Invalid question",
  );
}

export const MERGE_QUEUE_API_PATH = "/api/merge-queue";

export interface MergeQueueIssue extends Pick<StatusItem, "mergePhase" | "currentPhase"> {
  id: string;
  title: string;
  owner: string | null;
  /** The owner's workspace member id. */
  ownerId?: string | null;
  project: { id: string; name: string } | null;
  pr: StatusPullRequest | null;
  branch?: string | null;
}

export interface MergeQueueResponse {
  source: StatusSource;
  generatedAt: string;
  project: StatusProject;
  entries: StatusMergeEntry[];
  history: StatusMergeOutcome[];
  issues: MergeQueueIssue[];
  pushOutages: StatusPushOutage[];
}

export type MergeQueueParseResult =
  | { ok: true; response: MergeQueueResponse }
  | { ok: false; error: string };

export function parseMergeQueueResponse(input: unknown): MergeQueueParseResult {
  return parsed(
    () => {
      const path = "mergeQueue";
      const body = object(input, path);
      const head = readResourceHead(body, path);
      const list = <T>(key: string, read: (entry: unknown, at: string) => T) =>
        array(body, key, path).map((entry, index) => read(entry, `${path}.${key}[${index}]`));
      return {
        ...head,
        entries: array(body, "entries", path).map((entry, index) =>
          readMerge(entry, index, head.project.repo),
        ),
        history: list("history", (entry, at) => readMergeOutcome(entry, at, head.project.repo)),
        issues: list("issues", readMergeQueueIssue),
        pushOutages: list("pushOutages", readPushOutage),
      };
    },
    "contract.parseMergeQueueResponse",
    "Invalid merge queue",
  );
}

function readMergeQueueIssue(input: unknown, path: string): MergeQueueIssue {
  const body = object(input, path);
  return {
    id: text(body, "id", path),
    ...readMergePhase(body, path),
    title: text(body, "title", path),
    owner: nullableText(body, "owner", path),
    ownerId: body.ownerId === undefined ? null : nullableText(body, "ownerId", path),
    project: readItemProject(body.project, `${path}.project`),
    pr: readPr(body.pr, `${path}.pr`),
    branch: body.branch === undefined ? null : nullableText(body, "branch", path),
    ...readCurrentPhase(body, path),
  };
}

export const EVIDENCE_RESOURCE_PATH = "/api/evidence";

export interface EvidenceListResponse {
  source: StatusSource;
  generatedAt: string;
  project: StatusProject;
  evidence: StatusEvidence[];
}

export interface EvidenceMetadataResponse {
  source: StatusSource;
  generatedAt: string;
  project: StatusProject;
  evidence: StatusEvidence;
  related: StatusEvidence[];
}

export type EvidenceListParseResult =
  | { ok: true; response: EvidenceListResponse }
  | { ok: false; error: string };
export type EvidenceMetadataParseResult =
  | { ok: true; response: EvidenceMetadataResponse }
  | { ok: false; error: string };

export function evidenceMetadataPath(id: string): string {
  return `${EVIDENCE_RESOURCE_PATH}/${encodeURIComponent(id)}/metadata`;
}

export function parseEvidenceListResponse(input: unknown): EvidenceListParseResult {
  return parsed(
    () => {
      const path = "evidenceList";
      const body = object(input, path);
      return {
        ...readResourceHead(body, path),
        evidence: array(body, "evidence", path).map((entry, index) =>
          readEvidence(entry, `${path}.evidence[${index}]`),
        ),
      };
    },
    "contract.parseEvidenceListResponse",
    "Invalid evidence list",
  );
}

export function parseEvidenceMetadataResponse(input: unknown): EvidenceMetadataParseResult {
  return parsed(
    () => {
      const path = "evidenceMetadata";
      const body = object(input, path);
      return {
        ...readResourceHead(body, path),
        evidence: readEvidence(body.evidence, `${path}.evidence`),
        related: array(body, "related", path).map((entry, index) =>
          readEvidence(entry, `${path}.related[${index}]`),
        ),
      };
    },
    "contract.parseEvidenceMetadataResponse",
    "Invalid evidence metadata",
  );
}

function readItemRisk(input: unknown): StatusItemRisk | null {
  if (input === null) return null;
  const path = "detail.risk";
  const body = object(input, path);
  const review = body.securityReview;
  let securityReview: StatusItemRisk["securityReview"] = null;
  if (review !== null) {
    const at = `${path}.securityReview`;
    const entry = object(review, at);
    securityReview = {
      state: oneOf(string(entry, "state", at), CHECK_STATES, `${at}.state`),
      detail: nullableText(entry, "detail", at),
      head: nullableText(entry, "head", at),
    };
  }
  return {
    tier: body.tier === null ? null : oneOf(string(body, "tier", path), RISK_TIERS, `${path}.tier`),
    head: nullableText(body, "head", path),
    base: nullableText(body, "base", path),
    classifiedAt: nullableDate(body, "classifiedAt", path),
    paths: array(body, "paths", path).map((entry, index) => {
      const at = `${path}.paths[${index}]`;
      const match = object(entry, at);
      return {
        path: text(match, "path", at),
        lists: array(match, "lists", at).map((list, position) =>
          oneOf(String(list), RISK_LISTS, `${at}.lists[${position}]`),
        ),
      };
    }),
    securityReview,
    ...(typeof body.automaticApproval === "string"
      ? { automaticApproval: body.automaticApproval }
      : {}),
  };
}

export interface StatusIntakeEntry {
  issue: string;
  title: string | null;
  receivedAt: string;
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
}

export const DEAD_DELIVERY_KINDS = ["outbox", "job"] as const;
export type DeadDeliveryKind = (typeof DEAD_DELIVERY_KINDS)[number];

/** An outbox row or job that used its attempts. `target` is what the retry action sends. */
export interface StatusDeadDelivery {
  itemId: string;
  kind: DeadDeliveryKind;
  /** `outbox:<id>` or `job:<id>`. */
  target: string;
  /** `linear.elicitation` for an outbox row, the queue for a job. */
  name: string;
  attempts: number;
  lastError: string | null;
  at: string;
  /** False for a job from an earlier state of the item; retrying it would revive obsolete work. */
  retryable?: boolean;
}

/** GitHub refuses pushes from the Paws App to `repository`; its pushes wait and retry. */
export interface StatusPushOutage {
  repository: string;
  since: string;
  /** GitHub's last refusal. */
  lastError: string;
  nextProbeAt: string;
  /** The App installation's settings on GitHub, to check permissions and repository access. */
  installationUrl: string | null;
}

export interface StatusLinearWebhook {
  warning: string;
  fix: string;
  lastVerifiedAt: string;
}

export interface StatusLinearBudget {
  requestsRemaining: number | null;
  requestsLimit: number | null;
  resetAt: string | null;
  holdUntil: string | null;
}

export const EVIDENCE_KINDS = ["video", "image"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** One stored Closeout video or screenshot. The file is `GET /api/evidence/<id>`. */
export interface StatusEvidence {
  id: string;
  itemId: string;
  runId: string;
  checkId: string;
  attempt: number;
  kind: EvidenceKind;
  mediaType: string;
  displayName: string;
  sizeBytes: number;
  headCommit: string;
  publishedAt: string;
  publisher: string;
  /** Closeout's latest decision on `headCommit`. Absent when it has none, and on issue pages. */
  verdict?: VerdictDecision;
}

export class DashboardContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DashboardContractError";
  }
}

/** The records `statusIntegrity` cross-checks: an issue's sessions or a list of issues. */
export interface IssueRecords {
  items: readonly StatusItem[];
  runs: readonly StatusRun[];
  questions: readonly StatusQuestion[];
  verdicts: readonly { itemId: string }[];
  mergeQueue: readonly StatusMergeEntry[];
  mergeHistory?: readonly StatusMergeOutcome[];
}

export function statusIntegrity(records: IssueRecords): string[] {
  const problems: string[] = [];
  // An earlier attempt (a replaced Linear session) shares its issue's id with the current one.
  const items = ids(
    records.items.filter((item) => item.endedAt === undefined).map((item) => item.id),
    "item",
    problems,
  );
  for (const item of records.items) if (item.endedAt !== undefined) items.add(item.id);
  const runs = ids(
    records.runs.map((run) => run.id),
    "run",
    problems,
  );
  ids(
    records.questions.map((question) => question.id),
    "question",
    problems,
  );

  for (const item of records.items) {
    for (const blocker of item.blockers) {
      if (!items.has(blocker)) problems.push(`${item.id} blocker ${blocker} is missing`);
    }
    if (item.runId !== null && !runs.has(item.runId)) {
      problems.push(`${item.id} run ${item.runId} is missing`);
    }
  }
  for (const run of records.runs) {
    if (!items.has(run.itemId)) problems.push(`${run.id} item ${run.itemId} is missing`);
  }
  for (const question of records.questions) {
    if (!items.has(question.itemId)) {
      problems.push(`${question.id} item ${question.itemId} is missing`);
    }
    if (question.runId !== null && !runs.has(question.runId)) {
      problems.push(`${question.id} run ${question.runId} is missing`);
    }
  }
  const seenVerdicts = new Set<string>();
  for (const verdict of records.verdicts) {
    if (!items.has(verdict.itemId)) problems.push(`verdict item ${verdict.itemId} is missing`);
    if (seenVerdicts.has(verdict.itemId)) problems.push(`duplicate verdict for ${verdict.itemId}`);
    seenVerdicts.add(verdict.itemId);
  }
  const positions = new Set<string>();
  for (const entry of records.mergeQueue) {
    if (!items.has(entry.itemId)) problems.push(`queue item ${entry.itemId} is missing`);
    if (entry.position === null) continue;
    const place = `${entry.repository}#${entry.position}`;
    if (positions.has(place))
      problems.push(`duplicate queue position ${entry.position} in ${entry.repository}`);
    positions.add(place);
  }
  for (const entry of records.mergeHistory ?? [])
    if (!items.has(entry.itemId)) problems.push(`merge history item ${entry.itemId} is missing`);
  return problems;
}

function ids(values: string[], label: string, problems: string[]): Set<string> {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) problems.push(`duplicate ${label} ${value}`);
    seen.add(value);
  }
  return seen;
}

function readMergedTimes(input: unknown, path: string): StatusMergedTimes {
  const body = object(input, path);
  return {
    since: dateString(body, "since", path),
    merged: count(body, "merged", path),
    medianMs: count(body, "medianMs", path),
    p90Ms: count(body, "p90Ms", path),
    states: readStateTimeList(body, path),
  };
}

function readStateTimes(input: unknown, path: string): StatusStateTimes {
  const body = object(input, path);
  return {
    since: dateString(body, "since", path),
    until: dateString(body, "until", path),
    current: nullableText(body, "current", path),
    states: readStateTimeList(body, path),
  };
}

function readStateTimeList(body: Record<string, unknown>, path: string): StatusStateTime[] {
  return array(body, "states", path).map((entry, at) => {
    const state = object(entry, `${path}.states[${at}]`);
    return {
      state: text(state, "state", `${path}.states[${at}]`),
      ms: count(state, "ms", `${path}.states[${at}]`),
    };
  });
}

function readPushOutage(input: unknown, path: string): StatusPushOutage {
  const body = object(input, path);
  return {
    repository: text(body, "repository", path),
    since: dateString(body, "since", path),
    lastError: text(body, "lastError", path),
    nextProbeAt: dateString(body, "nextProbeAt", path),
    installationUrl: nullableText(body, "installationUrl", path),
  };
}

function readLinearWebhook(input: unknown, path: string): StatusLinearWebhook {
  const body = object(input, path);
  return {
    warning: text(body, "warning", path),
    fix: text(body, "fix", path),
    lastVerifiedAt: dateString(body, "lastVerifiedAt", path),
  };
}

function readIntake(input: unknown, path: string): StatusIntakeEntry {
  const body = object(input, path);
  return {
    issue: text(body, "issue", path),
    title: nullableText(body, "title", path),
    receivedAt: dateString(body, "receivedAt", path),
    attempts: count(body, "attempts", path),
    nextAttemptAt: nullableDate(body, "nextAttemptAt", path),
    lastError: nullableText(body, "lastError", path),
  };
}

function readDeadDelivery(input: unknown, path: string): StatusDeadDelivery {
  const body = object(input, path);
  const kind = oneOf(string(body, "kind", path), DEAD_DELIVERY_KINDS, `${path}.kind`);
  const target = text(body, "target", path);
  if (!new RegExp(`^${kind}:[1-9][0-9]*$`).test(target))
    throw new DashboardContractError(`${path}.target must be ${kind}:<id>`);
  return {
    itemId: text(body, "itemId", path),
    kind,
    target,
    name: text(body, "name", path),
    attempts: count(body, "attempts", path),
    lastError: nullableText(body, "lastError", path),
    at: dateString(body, "at", path),
    ...(body.retryable === undefined ? {} : { retryable: boolean(body, "retryable", path) }),
  };
}

function readFollowUp(input: unknown, path: string): StatusFollowUp {
  const body = object(input, path);
  const identifier = text(body, "identifier", path);
  if (body.title === undefined) return { identifier };
  return {
    identifier,
    title: text(body, "title", path),
    url: body.url === null || body.url === undefined ? null : string(body, "url", path),
    started: boolean(body, "started", path),
    ...(body.state === undefined
      ? {}
      : { state: oneOf(string(body, "state", path), ITEM_STATES, `${path}.state`) }),
    ...(body.path === undefined ? {} : { path: text(body, "path", path) }),
    ...(body.pull === undefined ? {} : { pull: readFollowUpPull(body.pull, `${path}.pull`) }),
    ...(body.proposed === undefined
      ? {}
      : { proposed: readFollowUpProposal(body.proposed, `${path}.proposed`) }),
    ...(body.dismissed === true ? { dismissed: true } : {}),
  };
}

function readFollowUpProposal(
  input: unknown,
  path: string,
): NonNullable<StatusFollowUp["proposed"]> {
  const body = object(input, path);
  const version = body.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0)
    throw new DashboardContractError(`${path}.version must be an integer >= 0`);
  return { itemId: text(body, "itemId", path), version };
}

function readFollowUpPull(input: unknown, path: string): NonNullable<StatusFollowUp["pull"]> {
  const body = object(input, path);
  return {
    number: positiveInteger(body, "number", path),
    url: text(body, "url", path),
    state: oneOf(string(body, "state", path), PULL_STATES, `${path}.state`),
    ...readPullCiAndSize(body, path),
  };
}

const PULL_STATES = ["open", "merged", "closed"] as const;

function readPullCiAndSize(
  body: Record<string, unknown>,
  path: string,
): Pick<StatusPullRequest, "ci" | "size"> {
  const [c, z] = [`${path}.ci`, `${path}.size`];
  const ci = body.ci === undefined ? null : object(body.ci, c);
  const size = body.size === undefined ? null : object(body.size, z);
  const state = ci && oneOf(string(ci, "state", c), CI_STATES, `${c}.state`);
  return {
    ...(ci &&
      state && {
        ci: { state, failed: stringArray(ci, "failed", c), at: dateString(ci, "at", c) },
      }),
    ...(size && {
      size: {
        files: count(size, "files", z),
        additions: count(size, "additions", z),
        deletions: count(size, "deletions", z),
      },
    }),
  };
}

const CI_STATES = ["pending", "passed", "failed"] as const;

function readSplit(input: unknown, path: string): StatusSplit {
  const body = object(input, path);
  const drafts = array(body, "drafts", path).map((entry, index) =>
    readSplitDraft(entry, `${path}.drafts[${index}]`),
  );
  return {
    id: text(body, "id", path),
    status: oneOf(string(body, "status", path), SPLIT_STATUSES, `${path}.status`),
    questionId: nullableText(body, "questionId", path),
    stale: boolean(body, "stale", path),
    revision: positiveInteger(body, "revision", path),
    proposedAt: dateString(body, "proposedAt", path),
    filedAt: nullableDate(body, "filedAt", path),
    closedAt: nullableDate(body, "closedAt", path),
    drafts,
    children: array(body, "children", path).map((entry, index) =>
      readSplitChild(entry, `${path}.children[${index}]`),
    ),
  };
}

function readSplitDraft(input: unknown, path: string): StatusSplitDraft {
  const body = object(input, path);
  const optional = (key: "problem" | "evidence" | "hardCases" | "leaveAlone" | "other") =>
    body[key] === undefined ? {} : { [key]: text(body, key, path) };
  return {
    title: text(body, "title", path),
    ...optional("problem"),
    ...optional("evidence"),
    ...(body.change === undefined ? {} : { change: stringArray(body, "change", path) }),
    ...optional("hardCases"),
    ...optional("leaveAlone"),
    ...(body.sizeBudget === undefined
      ? {}
      : { sizeBudget: positiveInteger(body, "sizeBudget", path) }),
    ...optional("other"),
    acceptance: stringArray(body, "acceptance", path),
    waitsFor: array(body, "waitsFor", path).map((entry, index) => {
      if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 0)
        throw new DashboardContractError(`${path}.waitsFor[${index}] must be an integer >= 0`);
      return entry;
    }),
  };
}

function readSplitChild(input: unknown, path: string): StatusSplitChild {
  const body = object(input, path);
  return {
    position: count(body, "position", path),
    identifier: text(body, "identifier", path),
    url: body.url === null ? null : text(body, "url", path),
    merged: boolean(body, "merged", path),
    ...(body.mergedAt === undefined ? {} : { mergedAt: dateString(body, "mergedAt", path) }),
    ...(body.path === undefined ? {} : { path: text(body, "path", path) }),
    ...(body.state === undefined
      ? {}
      : { state: oneOf(string(body, "state", path), ITEM_STATES, `${path}.state`) }),
    ...(body.questions === undefined
      ? {}
      : {
          questions: array(body, "questions", path).map((entry, index) =>
            readQuestion(entry, index),
          ),
        }),
  };
}

function readSplitParent(input: unknown, path: string): StatusSplitParent {
  const body = object(input, path);
  return {
    identifier: text(body, "identifier", path),
    ...(body.path === undefined ? {} : { path: text(body, "path", path) }),
    position: count(body, "position", path),
    ...(body.split === undefined ? {} : { split: readSplit(body.split, `${path}.split`) }),
  };
}

function readFiledFrom(input: unknown, path: string): StatusFiledFrom {
  const body = object(input, path);
  const identifier = text(body, "identifier", path);
  if (body.title === undefined) return { identifier };
  return { identifier, title: text(body, "title", path), path: text(body, "path", path) };
}

function readSessionTimeline(input: unknown, path: string): StatusSessionTimeline {
  const body = object(input, path);
  return {
    pawsOnly: boolean(body, "pawsOnly", path),
    mirrorQuestions: boolean(body, "mirrorQuestions", path),
    messageItemId: optionalText(body, "messageItemId"),
    startFresh: optionalBoolean(body, "startFresh"),
    activities: array(body, "activities", path).map((entry, index) => {
      const at = `${path}.activities.${index}`;
      const activity = object(entry, at);
      return {
        kind: oneOf(string(activity, "kind", at), SESSION_ACTIVITY_KINDS, `${at}.kind`),
        body: string(activity, "body", at),
        at: dateString(activity, "at", at),
      };
    }),
    questions: array(body, "questions", path).map((entry, index) => {
      const at = `${path}.questions.${index}`;
      const question = object(entry, at);
      return {
        id: text(question, "id", at),
        body: string(question, "body", at),
        status: oneOf(string(question, "status", at), SESSION_QUESTION_STATUSES, `${at}.status`),
        answer: nullableText(question, "answer", at),
        answeredByName: nullableText(question, "answeredByName", at),
        askedAt: dateString(question, "askedAt", at),
        answeredAt: nullableDate(question, "answeredAt", at),
      };
    }),
  };
}

function readUntrustedFeedback(input: unknown, path: string): StatusUntrustedFeedback {
  const body = object(input, path);
  return {
    kind: oneOf(string(body, "kind", path), UNTRUSTED_FEEDBACK_KINDS, `${path}.kind`),
    authorLogin: optionalText(body, "authorLogin"),
    linked: boolean(body, "linked", path),
    permission: optionalText(body, "permission"),
    url: optionalText(body, "url"),
    body: string(body, "body", path),
    createdAt: dateString(body, "createdAt", path),
  };
}

function readLinearBudget(input: unknown, path: string): StatusLinearBudget {
  const body = object(input, path);
  return {
    requestsRemaining: optionalCount(body, "requestsRemaining", path),
    requestsLimit: optionalCount(body, "requestsLimit", path),
    resetAt: nullableDate(body, "resetAt", path),
    holdUntil: nullableDate(body, "holdUntil", path),
  };
}

function readCiRound(input: unknown, path: string): StatusCiRound {
  const body = object(input, path);
  return {
    itemId: text(body, "itemId", path),
    runId: optionalText(body, "runId"),
    round: positiveInteger(body, "round", path),
    head: text(body, "head", path),
    next: oneOf(string(body, "next", path), CI_ROUND_NEXT, `${path}.next`),
    fix: body.fix === null || body.fix === undefined ? null : positiveInteger(body, "fix", path),
    fixLimit: count(body, "fixLimit", path),
    recordedAt: dateString(body, "recordedAt", path),
    checks: array(body, "checks", path).map((entry, index) => {
      const at = `${path}.checks[${index}]`;
      return readCiCheck(object(entry, at), at);
    }),
  };
}

function readCiCheck(check: Record<string, unknown>, path: string): StatusCiCheck {
  const source = optionalText(check, "logSource");
  return {
    name: text(check, "name", path),
    state: oneOf(string(check, "state", path), CI_CHECK_STATES, `${path}.state`),
    url: optionalText(check, "url"),
    startedAt: optionalText(check, "startedAt"),
    completedAt: optionalText(check, "completedAt"),
    logTail: optionalText(check, "logTail"),
    ...(check.logPath !== undefined ? { logPath: text(check, "logPath", path) } : {}),
    logSource: source === null ? null : oneOf(source, CI_LOG_SOURCES, `${path}.logSource`),
  };
}

function readEvidence(input: unknown, path: string): StatusEvidence {
  const body = object(input, path);
  return {
    id: text(body, "id", path),
    itemId: text(body, "itemId", path),
    runId: text(body, "runId", path),
    checkId: text(body, "checkId", path),
    attempt: positiveInteger(body, "attempt", path),
    kind: oneOf(string(body, "kind", path), EVIDENCE_KINDS, `${path}.kind`),
    mediaType: text(body, "mediaType", path),
    displayName: text(body, "displayName", path),
    sizeBytes: positiveInteger(body, "sizeBytes", path),
    headCommit: text(body, "headCommit", path),
    publishedAt: dateString(body, "publishedAt", path),
    publisher: text(body, "publisher", path),
    ...(body.verdict === undefined
      ? {}
      : { verdict: oneOf(string(body, "verdict", path), VERDICT_DECISIONS, `${path}.verdict`) }),
  };
}

function positiveInteger(body: Record<string, unknown>, key: string, path: string): number {
  const value = body[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new DashboardContractError(`${path}.${key} must be an integer >= 1`);
  }
  return value;
}

function readProject(input: unknown): StatusProject {
  const body = object(input, "project");
  const workspace = body.workspace;
  if (workspace !== null && typeof workspace !== "string") {
    throw new DashboardContractError("project.workspace must be a string or null");
  }
  return {
    name: text(body, "name", "project"),
    team: text(body, "team", "project"),
    repo: text(body, "repo", "project"),
    workspace,
  };
}

function readMergePhase(
  body: Record<string, unknown>,
  path: string,
): Pick<StatusItem, "mergePhase"> {
  return body.mergePhase === undefined
    ? {}
    : { mergePhase: oneOf(string(body, "mergePhase", path), MERGE_PHASES, `${path}.mergePhase`) };
}

function readItem(input: unknown, index: number): StatusItem {
  const path = `items[${index}]`;
  const body = object(input, path);
  const branch = body.branch;
  const runId = body.runId;
  if (branch !== null && typeof branch !== "string") {
    throw new DashboardContractError(`${path}.branch must be a string or null`);
  }
  if (runId !== null && typeof runId !== "string") {
    throw new DashboardContractError(`${path}.runId must be a string or null`);
  }
  return {
    id: text(body, "id", path),
    title: text(body, "title", path),
    state: oneOf(string(body, "state", path), ITEM_STATES, `${path}.state`),
    ...readMergePhase(body, path),
    agent: text(body, "agent", path),
    assignee: text(body, "assignee", path),
    owner: nullableText(body, "owner", path),
    project: readItemProject(body.project, `${path}.project`),
    blockers: stringArray(body, "blockers", path),
    attempts: count(body, "attempts", path),
    branch,
    runId,
    pr: readPr(body.pr, `${path}.pr`),
    links: readLinks(body.links, `${path}.links`),
    ...(body.version === undefined ? {} : { version: count(body, "version", path) }),
    ...(body.archivedAt === undefined ? {} : { archivedAt: dateString(body, "archivedAt", path) }),
    ...(body.archivable === undefined ? {} : { archivable: boolean(body, "archivable", path) }),
    ...(body.workItemId === undefined ? {} : { workItemId: text(body, "workItemId", path) }),
    ...(body.noControls === undefined ? {} : { noControls: boolean(body, "noControls", path) }),
    ...(body.queue === undefined ? {} : { queue: readQueue(body.queue, `${path}.queue`) }),
    ...(body.held === undefined ? {} : { held: readHeld(body.held, `${path}.held`) }),
    ...(body.mergeQueue === undefined
      ? {}
      : { mergeQueue: readMergeQueue(body.mergeQueue, `${path}.mergeQueue`) }),
    ...(body.githubQueue === undefined
      ? {}
      : { githubQueue: readGitHubQueue(body.githubQueue, `${path}.githubQueue`) }),
    ...(body.linearRequests === undefined
      ? {}
      : { linearRequests: count(body, "linearRequests", path) }),
    ...(body.visualReviews === undefined
      ? {}
      : {
          visualReviews: array(body, "visualReviews", path).map((entry, at) =>
            readVisualReview(entry, `${path}.visualReviews[${at}]`),
          ),
        }),
    ...(body.riskCarryOver === undefined
      ? {}
      : { riskCarryOver: readRiskCarryOver(body.riskCarryOver, `${path}.riskCarryOver`) }),
    ...(body.hostDiskFull === undefined ? {} : { hostDiskFull: text(body, "hostDiskFull", path) }),
    ...(body.usageWait === undefined
      ? {}
      : { usageWait: readUsageWait(body.usageWait, `${path}.usageWait`) }),
    ...(body.session === undefined
      ? {}
      : { session: readItemSession(body.session, `${path}.session`) }),
    ...(body.endedAt === undefined ? {} : { endedAt: dateString(body, "endedAt", path) }),
    ...(body.timeline === undefined
      ? {}
      : {
          timeline: array(body, "timeline", path).map((entry, at) =>
            readItemEvent(entry, `${path}.timeline[${at}]`),
          ),
        }),
    ...(body.stateTimes === undefined
      ? {}
      : { stateTimes: readStateTimes(body.stateTimes, `${path}.stateTimes`) }),
    ...(body.doing === undefined ? {} : { doing: readDoing(body.doing, `${path}.doing`) }),
    ...(body.activeMs === undefined ? {} : { activeMs: count(body, "activeMs", path) }),
    ...(body.stageTimes === undefined
      ? {}
      : { stageTimes: readStageTimes(body.stageTimes, `${path}.stageTimes`) }),
    ...readCurrentPhase(body, path),
    ...(body.origin === undefined ? {} : { origin: readOrigin(body.origin, `${path}.origin`) }),
    ...(body.start === undefined ? {} : { start: readStart(body.start, `${path}.start`) }),
    ...(body.relations === undefined
      ? {}
      : { relations: readWorkRelations(body.relations, `${path}.relations`) }),
  };
}

function readWorkRelations(input: unknown, path: string): StatusWorkRelations {
  const body = object(input, path);
  return {
    version: count(body, "version", path),
    dependsOn: stringArray(body, "dependsOn", path),
    parentKey: nullableText(body, "parentKey", path),
    parentManaged: boolean(body, "parentManaged", path),
    readiness: oneOf(
      string(body, "readiness", path),
      ["ready", "blocked", "finished", "cancelled"],
      `${path}.readiness`,
    ),
    blocking: stringArray(body, "blocking", path),
    canEdit: boolean(body, "canEdit", path),
    reason: nullableText(body, "reason", path),
  };
}

const PHASE_CODE_MAX = 80;

function readCurrentPhase(
  parent: Record<string, unknown>,
  parentPath: string,
): { currentPhase?: StatusCurrentPhase } {
  if (parent.currentPhase === undefined) return {};
  const path = `${parentPath}.currentPhase`;
  try {
    const body = object(parent.currentPhase, path);
    const code = text(body, "code", path);
    if (code.length > PHASE_CODE_MAX) throw new DashboardContractError(`${path}.code is too long`);
    return {
      currentPhase: {
        code,
        text: text(body, "text", path),
        kind: oneOf(string(body, "kind", path), PHASE_KINDS, `${path}.kind`),
        since: nullableDate(body, "since", path),
        lastSignalAt: nullableDate(body, "lastSignalAt", path),
      },
    };
  } catch (error) {
    if (!(error instanceof DashboardContractError)) throw error;
    return {};
  }
}

function readStageTimes(input: unknown, path: string): StatusStageTimes {
  const body = object(input, path);
  const stage = (key: TimeStage) => {
    const fields = object(body[key], `${path}.${key}`);
    return {
      ms: count(fields, "ms", `${path}.${key}`),
      limitMs: count(fields, "limitMs", `${path}.${key}`),
    };
  };
  return {
    implementation: stage("implementation"),
    fixes: stage("fixes"),
    closeout: stage("closeout"),
  };
}

function readDoing(input: unknown, path: string): StatusDoing {
  const body = object(input, path);
  return {
    kind: oneOf(string(body, "kind", path), DOING_KINDS, `${path}.kind`),
    runners: stringArray(body, "runners", path),
    since: body.since === null ? null : dateString(body, "since", path),
    ...(body.until === undefined ? {} : { until: dateString(body, "until", path) }),
    ...(body.agent === undefined ? {} : { agent: text(body, "agent", path) }),
    ...(body.question === undefined ? {} : { question: text(body, "question", path) }),
    ...(body.stalled === undefined ? {} : { stalled: boolean(body, "stalled", path) }),
    ...(body.phase === undefined
      ? {}
      : { phase: oneOf(string(body, "phase", path), DOING_PHASES, `${path}.phase`) }),
  };
}

function readItemEvent(input: unknown, path: string): StatusItemEvent {
  const body = object(input, path);
  return {
    at: dateString(body, "at", path),
    kind: oneOf(string(body, "kind", path), ITEM_EVENT_KINDS, `${path}.kind`),
    from: text(body, "from", path),
    to: text(body, "to", path),
    event: text(body, "event", path),
    reason: nullableText(body, "reason", path),
    actor: nullableText(body, "actor", path),
    ...(body.runIds === undefined
      ? {}
      : {
          runIds: array(body, "runIds", path).map((_, at) =>
            positiveInteger(body.runIds as Record<string, unknown>, String(at), `${path}.runIds`),
          ),
        }),
  };
}

function readItemSession(input: unknown, path: string): StatusItemSession {
  const body = object(input, path);
  return {
    id: text(body, "id", path),
    url: text(body, "url", path),
    shared: stringArray(body, "shared", path),
  };
}

function readVisualReview(input: unknown, path: string): StatusVisualReview {
  const body = object(input, path);
  return {
    questionId: text(body, "questionId", path),
    checkId: text(body, "checkId", path),
    round: positiveInteger(body, "round", path),
    state: oneOf(string(body, "state", path), VISUAL_REVIEW_STATES, `${path}.state`),
    evidenceIds: stringArray(body, "evidenceIds", path),
    commit: nullableText(body, "commit", path),
    askedAt: dateString(body, "askedAt", path),
    answeredBy: nullableText(body, "answeredBy", path),
    answeredAt: nullableDate(body, "answeredAt", path),
    feedback: nullableText(body, "feedback", path),
    ...(body.marks === undefined
      ? {}
      : {
          marks: array(body, "marks", path).map((entry, at) => {
            const mark = object(entry, `${path}.marks[${at}]`);
            return {
              id: text(mark, "id", `${path}.marks[${at}]`),
              evidenceId: text(mark, "evidenceId", `${path}.marks[${at}]`),
            };
          }),
        }),
    ...(body.carried === undefined
      ? {}
      : {
          carried: array(body, "carried", path).map((entry, at) => {
            const where = `${path}.carried[${at}]`;
            const carry = object(entry, where);
            return {
              evidenceId: text(carry, "evidenceId", where),
              fromEvidenceId: text(carry, "fromEvidenceId", where),
              approvalId: text(carry, "approvalId", where),
              approvedBy: text(carry, "approvedBy", where),
              approvedAt: dateString(carry, "approvedAt", where),
              match: oneOf(string(carry, "match", where), CARRY_MATCHES, `${where}.match`),
            };
          }),
        }),
  };
}

const CARRY_MATCHES = ["identical", "similar"] as const;

function readMergeQueue(input: unknown, path: string): StatusMergeQueue {
  const body = object(input, path);
  return {
    repository: text(body, "repository", path),
    position: positiveInteger(body, "position", path),
    total: positiveInteger(body, "total", path),
    ahead: nullableText(body, "ahead", path),
    ...(body.rechecking === true ? { rechecking: true } : {}),
  };
}

function readGitHubQueue(input: unknown, path: string): StatusGitHubQueue {
  const body = object(input, path);
  return {
    position: body.position === null ? null : positiveInteger(body, "position", path),
    state: text(body, "state", path),
    line: text(body, "line", path),
  };
}

function readQueue(input: unknown, path: string): StatusQueuePosition {
  const body = object(input, path);
  return {
    position: positiveInteger(body, "position", path),
    busySlots: count(body, "busySlots", path),
    totalSlots: positiveInteger(body, "totalSlots", path),
    ...(body.ownerCap === undefined ? {} : { ownerCap: positiveInteger(body, "ownerCap", path) }),
    ...(body.waitingFor === undefined
      ? {}
      : { waitingFor: readQueueWaitingFor(body.waitingFor, `${path}.waitingFor`) }),
  };
}

function readQueueWaitingFor(input: unknown, path: string): StatusQueueWaitingFor {
  const body = object(input, path);
  return {
    kind: oneOf(string(body, "kind", path), QUEUE_WAITING_KINDS, `${path}.kind`),
    text: text(body, "text", path),
    ...(body.until === undefined ? {} : { until: count(body, "until", path) }),
  };
}

function readHeld(input: unknown, path: string): StatusHeld {
  const body = object(input, path);
  return {
    reason: oneOf(string(body, "reason", path), HELD_REASONS, `${path}.reason`),
    blockers: stringArray(body, "blockers", path),
    ...(body.files === undefined ? {} : { files: stringArray(body, "files", path) }),
    ...(body.checkedAt === undefined ? {} : { checkedAt: text(body, "checkedAt", path) }),
  };
}

function readRun(input: unknown, index: number): StatusRun {
  const path = `runs[${index}]`;
  const body = object(input, path);
  return {
    id: text(body, "id", path),
    ...(body.attempts === undefined ? {} : { attempts: stringArray(body, "attempts", path) }),
    runner: optionalText(body, "runner"),
    itemId: text(body, "itemId", path),
    state: oneOf(string(body, "state", path), RUN_STATES, `${path}.state`),
    agent: text(body, "agent", path),
    reviewer: text(body, "reviewer", path),
    startedAt: dateString(body, "startedAt", path),
    attempt: count(body, "attempt", path),
    summary: string(body, "summary", path),
    activity: array(body, "activity", path).map((entry, step) =>
      readActivity(entry, `${path}.activity[${step}]`),
    ),
    links: readLinks(body.links, `${path}.links`),
    ...(body.usagePause === undefined || body.usagePause === null
      ? {}
      : { usagePause: readUsagePause(body.usagePause, `${path}.usagePause`) }),
    ...(body.setup === undefined || body.setup === null
      ? {}
      : { setup: readRunSetup(body.setup, `${path}.setup`) }),
    ...(body.route === undefined || body.route === null
      ? {}
      : { route: readRunRoute(body.route, `${path}.route`) }),
  };
}

function readRunRoute(input: unknown, path: string): StatusRunRoute {
  const body = object(input, path);
  if (body.none !== undefined) return { none: text(body, "none", path) };
  const restarted =
    body.restarted === undefined ? undefined : object(body.restarted, `${path}.restarted`);
  return {
    name: text(body, "name", path),
    preset: text(body, "preset", path),
    reasons: stringArray(body, "reasons", path),
    reviewSkipped: optionalBoolean(body, "reviewSkipped"),
    ...(restarted
      ? {
          restarted: {
            on: text(restarted, "on", `${path}.restarted`),
            reason: text(restarted, "reason", `${path}.restarted`),
          },
        }
      : {}),
  };
}

function readRunSetup(input: unknown, path: string): StatusRunSetup {
  const body = object(input, path);
  return {
    skills: array(body, "skills", path).map((entry, index) => {
      const skill = object(entry, `${path}.skills[${index}]`);
      return {
        name: text(skill, "name", `${path}.skills[${index}]`),
        version: text(skill, "version", `${path}.skills[${index}]`),
        installing: optionalBoolean(skill, "installing"),
      };
    }),
    hooks: array(body, "hooks", path).map((entry, index) => {
      const hook = object(entry, `${path}.hooks[${index}]`);
      return {
        name: text(hook, "name", `${path}.hooks[${index}]`),
        event: text(hook, "event", `${path}.hooks[${index}]`),
      };
    }),
  };
}

function readUsageWait(input: unknown, path: string): StatusUsageWait {
  const body = object(input, path);
  return {
    agent: text(body, "agent", path),
    until: body.until === null ? null : dateString(body, "until", path),
    checkedAt: body.checkedAt === null ? null : dateString(body, "checkedAt", path),
  };
}

function readUsagePause(input: unknown, path: string): StatusUsagePause {
  const body = object(input, path);
  return { agent: text(body, "agent", path), resumeAt: dateString(body, "resumeAt", path) };
}

function readQuestion(input: unknown, index: number): StatusQuestion {
  const path = `questions[${index}]`;
  const body = object(input, path);
  const runId = body.runId;
  const claimedBy = body.claimedBy;
  if (runId !== null && typeof runId !== "string") {
    throw new DashboardContractError(`${path}.runId must be a string or null`);
  }
  if (claimedBy !== null && typeof claimedBy !== "string") {
    throw new DashboardContractError(`${path}.claimedBy must be a string or null`);
  }
  const options = stringArray(body, "options", path);
  const recommended = body.recommendedOption;
  if (recommended !== null && (typeof recommended !== "number" || !Number.isInteger(recommended))) {
    throw new DashboardContractError(`${path}.recommendedOption must be an integer or null`);
  }
  if (recommended !== null && (recommended < 0 || recommended >= options.length)) {
    throw new DashboardContractError(`${path}.recommendedOption is outside options`);
  }
  return {
    id: text(body, "id", path),
    itemId: text(body, "itemId", path),
    runId,
    title: text(body, "title", path),
    body: string(body, "body", path),
    context: string(body, "context", path),
    kind: oneOf(string(body, "kind", path), QUESTION_KINDS, `${path}.kind`),
    urgency: oneOf(string(body, "urgency", path), URGENCIES, `${path}.urgency`),
    options,
    recommendedOption: recommended,
    askedAt: dateString(body, "askedAt", path),
    claimedBy,
    links: readLinks(body.links, `${path}.links`),
    answerable: body.answerable === true,
    ...(body.linkAsk === undefined
      ? {}
      : { linkAsk: readLinkAsk(body.linkAsk, `${path}.linkAsk`) }),
  };
}

function readLinkAsk(input: unknown, path: string): StatusLinkAsk {
  const body = object(input, path);
  const kind = oneOf(string(body, "kind", path), LINK_ASK_KINDS, `${path}.kind`);
  // A spend ask and a question asked before the first commit have no head.
  const loose = kind === "spend" || kind === "question" ? string : text;
  return {
    kind,
    head: loose(body, "head", path),
    title: text(body, "title", path),
    detail: string(body, "detail", path),
    link: loose(body, "link", path),
    ...(body.bypass === undefined ? {} : { bypass: readBypassAsk(body.bypass, `${path}.bypass`) }),
    ...(body.rounds === undefined
      ? {}
      : { rounds: readReviewRounds(body.rounds, `${path}.rounds`) }),
    ...(body.risk === undefined ? {} : { risk: readRiskAsk(body.risk, `${path}.risk`) }),
    ...(body.spend === undefined ? {} : { spend: readSpendAsk(body.spend, `${path}.spend`) }),
    ...(body.decisions === undefined
      ? {}
      : {
          // A decision this dashboard does not know is left out rather than failing the page.
          decisions: stringArray(body, "decisions", path).filter(
            (decision): decision is LinkAskDecisionName =>
              (LINK_ASK_DECISION_NAMES as readonly string[]).includes(decision),
          ),
        }),
  };
}

function readSpendAsk(input: unknown, path: string): StatusSpendAsk {
  const body = object(input, path);
  const usd = (key: string) => {
    const value = body[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      throw new DashboardContractError(`${path}.${key} must be a number >= 0`);
    return value;
  };
  const diff = body.diff === undefined ? undefined : object(body.diff, `${path}.diff`);
  const turns = body.turns === undefined ? undefined : object(body.turns, `${path}.turns`);
  return {
    ...{ spentUsd: usd("spentUsd"), budgetUsd: usd("budgetUsd"), stepUsd: usd("stepUsd") },
    runs: count(body, "runs", path),
    ...(diff
      ? {
          diff: {
            lines: count(diff, "lines", `${path}.diff`),
            files: count(diff, "files", `${path}.diff`),
          },
        }
      : {}),
    split: optionalBoolean(body, "split"),
    ...(turns
      ? {
          turns: {
            count: count(turns, "count", `${path}.turns`),
            limit: count(turns, "limit", `${path}.turns`),
            step: count(turns, "step", `${path}.turns`),
          },
        }
      : {}),
    ...(body.underBudget === true ? { underBudget: true } : {}),
  };
}

function readRiskCarryOver(input: unknown, path: string): StatusRiskCarryOver {
  const body = object(input, path);
  return {
    head: text(body, "head", path),
    approvedHead: text(body, "approvedHead", path),
    changed: stringArray(body, "changed", path),
    reason: text(body, "reason", path),
  };
}

function readRiskAsk(input: unknown, path: string): StatusRiskAsk {
  const body = object(input, path);
  return {
    paths: stringArray(body, "paths", path),
    ...(body.since === undefined ? {} : { since: text(body, "since", path) }),
    summary: string(body, "summary", path),
    findings: array(body, "findings", path).map((entry, index) => {
      const at = `${path}.findings[${index}]`;
      const finding = object(entry, at);
      return { id: text(finding, "id", at), finding: string(finding, "finding", at) };
    }),
  };
}

function readBypassAsk(input: unknown, path: string): StatusBypassAsk {
  const body = object(input, path);
  return {
    policyDigest: string(body, "policyDigest", path),
    passed: stringArray(body, "passed", path),
    checks: array(body, "checks", path).map((entry, index) => {
      const at = `${path}.checks[${index}]`;
      const check = object(entry, at);
      return {
        id: text(check, "id", at),
        kind: string(check, "kind", at),
        state: text(check, "state", at),
        attempt: optionalCount(check, "attempt", at),
        finding: string(check, "finding", at),
      };
    }),
  };
}

function readReviewRounds(input: unknown, path: string): StatusReviewRounds {
  const body = object(input, path);
  return {
    rounds: array(body, "rounds", path).map((entry, index) => {
      const round = object(entry, `${path}.rounds[${index}]`);
      return {
        head: text(round, "head", `${path}.rounds[${index}]`),
        findings: count(round, "findings", `${path}.rounds[${index}]`),
      };
    }),
    open: array(body, "open", path).map((entry, index) => {
      const finding = object(entry, `${path}.open[${index}]`);
      const at = `${path}.open[${index}]`;
      return {
        severity: text(finding, "severity", at),
        location: text(finding, "location", at),
        bugClass: text(finding, "bugClass", at),
      };
    }),
    bugClass: body.bugClass === null ? null : text(body, "bugClass", path),
    limit: optionalCount(body, "limit", path),
    ...(body.split === true ? { split: true } : {}),
    ...(typeof body.recommendSplit === "string" && body.recommendSplit.trim()
      ? { recommendSplit: body.recommendSplit }
      : {}),
  };
}

function readVerdict(input: unknown, index: number): StatusVerdict {
  const path = `verdicts[${index}]`;
  const body = object(input, path);
  const failing = body.failingCheck;
  const baseSha = body.baseSha;
  const headSha = body.headSha;
  if (failing !== null && typeof failing !== "string") {
    throw new DashboardContractError(`${path}.failingCheck must be a string or null`);
  }
  if (baseSha !== null && typeof baseSha !== "string") {
    throw new DashboardContractError(`${path}.baseSha must be a string or null`);
  }
  if (headSha !== null && typeof headSha !== "string") {
    throw new DashboardContractError(`${path}.headSha must be a string or null`);
  }
  const maxAttempts = body.maxAttempts;
  if (typeof maxAttempts !== "number" || !Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new DashboardContractError(`${path}.maxAttempts must be an integer >= 1`);
  }
  return {
    itemId: text(body, "itemId", path),
    ...(body.runId === undefined ? {} : { runId: text(body, "runId", path) }),
    decision: oneOf(string(body, "decision", path), VERDICT_DECISIONS, `${path}.decision`),
    attempt: count(body, "attempt", path),
    maxAttempts,
    summary: string(body, "summary", path),
    failingCheck: failing,
    baseSha,
    headSha,
    sealed: boolean(body, "sealed", path),
    checks: array(body, "checks", path).map((entry, check) =>
      readCheck(entry, `${path}.checks[${check}]`),
    ),
    links: readLinks(body.links, `${path}.links`),
    policyDigest: optionalText(body, "policyDigest"),
    policyPath: optionalText(body, "policyPath"),
    ...(body.attempts === undefined
      ? {}
      : {
          attempts: array(body, "attempts", path).map((entry, attempt) =>
            readAttempt(entry, `${path}.attempts[${attempt}]`),
          ),
        }),
    ...(body.reviews === undefined
      ? {}
      : {
          reviews: array(body, "reviews", path).map((entry, review) =>
            readReview(entry, `${path}.reviews[${review}]`),
          ),
        }),
    ...(body.skippedRules === undefined
      ? {}
      : { skippedRules: stringArray(body, "skippedRules", path) }),
  };
}

function readReview(input: unknown, path: string): StatusReview {
  const body = object(input, path);
  return {
    id: text(body, "id", path),
    rounds: array(body, "rounds", path).map((entry, round) =>
      readReviewRound(entry, `${path}.rounds[${round}]`),
    ),
  };
}

function readReviewRound(input: unknown, path: string): StatusReviewRound {
  const body = object(input, path);
  const failOn = body.failOn;
  return {
    attempt: positiveInteger(body, "attempt", path),
    baseSha: string(body, "baseSha", path),
    headSha: string(body, "headSha", path),
    failOn:
      failOn === null || failOn === undefined
        ? null
        : oneOf(string(body, "failOn", path), REVIEW_SEVERITIES, `${path}.failOn`),
    findings: array(body, "findings", path).map((entry, finding) =>
      readReviewFinding(entry, `${path}.findings[${finding}]`),
    ),
    fixed: array(body, "fixed", path).map((entry, finding) =>
      readReviewFinding(entry, `${path}.fixed[${finding}]`),
    ),
  };
}

function readReviewFinding(input: unknown, path: string): StatusReviewFinding {
  const body = object(input, path);
  const since = body.since;
  return {
    severity: oneOf(string(body, "severity", path), REVIEW_SEVERITIES, `${path}.severity`),
    location: string(body, "location", path),
    explanation: string(body, "explanation", path),
    evidence: string(body, "evidence", path),
    preExisting: boolean(body, "preExisting", path),
    blocking: boolean(body, "blocking", path),
    since:
      since === null || since === undefined
        ? null
        : oneOf(string(body, "since", path), REVIEW_FINDING_SINCE, `${path}.since`),
    ...(body.filed === undefined ? {} : { filed: readFiledIssue(body.filed, `${path}.filed`) }),
  };
}

function readFiledIssue(input: unknown, path: string): StatusFiledIssue {
  const body = object(input, path);
  return {
    identifier: text(body, "identifier", path),
    url: body.url === null || body.url === undefined ? null : string(body, "url", path),
  };
}

function readAttempt(input: unknown, path: string): StatusCloseoutAttempt {
  const body = object(input, path);
  const number = body.number;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) {
    throw new DashboardContractError(`${path}.number must be an integer >= 1`);
  }
  return {
    number,
    ...(body.round === undefined ? {} : { round: positiveInteger(body, "round", path) }),
    decision: oneOf(string(body, "decision", path), VERDICT_DECISIONS, `${path}.decision`),
    startedAt: dateString(body, "startedAt", path),
    baseSha: optionalText(body, "baseSha"),
    headSha: optionalText(body, "headSha"),
    policyDigest: optionalText(body, "policyDigest"),
    checks: array(body, "checks", path).map((entry, check) =>
      readCheck(entry, `${path}.checks[${check}]`),
    ),
    ...(body.skippedRules === undefined
      ? {}
      : { skippedRules: stringArray(body, "skippedRules", path) }),
  };
}

function readCheck(input: unknown, path: string): StatusCheck {
  const body = object(input, path);
  const detail = body.detail;
  if (detail !== null && typeof detail !== "string") {
    throw new DashboardContractError(`${path}.detail must be a string or null`);
  }
  return {
    id: text(body, "id", path),
    kind: oneOf(string(body, "kind", path), CHECK_KINDS, `${path}.kind`),
    state: oneOf(string(body, "state", path), CHECK_STATES, `${path}.state`),
    ...(body.runner === undefined
      ? {}
      : {
          runner: nullableText(body, "runner", path),
          lastActivityAt: nullableDate(body, "lastActivityAt", path),
          waiting: readCheckWait(body.waiting, `${path}.waiting`),
          ...(body.lastAction === undefined
            ? {}
            : { lastAction: nullableText(body, "lastAction", path) }),
        }),
    command: string(body, "command", path),
    detail,
    attempt: optionalCount(body, "attempt", path),
    timeoutSeconds: optionalCount(body, "timeoutSeconds", path),
    elapsedMs: optionalCount(body, "elapsedMs", path),
    exitCode: optionalCount(body, "exitCode", path),
    timedOut: optionalBoolean(body, "timedOut"),
    timeoutReason: optionalText(body, "timeoutReason"),
    stdout: optionalText(body, "stdout"),
    stderr: optionalText(body, "stderr"),
    truncated: optionalBoolean(body, "truncated"),
    findings: optionalText(body, "findings"),
    logPath: optionalText(body, "logPath"),
    evidencePath: optionalText(body, "evidencePath"),
    active: optionalBoolean(body, "active"),
    tokens: optionalCount(body, "tokens", path),
    ...(body.liveTail === undefined ? {} : { liveTail: optionalText(body, "liveTail") }),
    ...(body.liveAt === undefined ? {} : { liveAt: optionalCount(body, "liveAt", path) }),
    ...(body.selectedFileCount === undefined
      ? {}
      : { selectedFileCount: optionalCount(body, "selectedFileCount", path) }),
    ...(body.probeSha256 === undefined ? {} : { probeSha256: optionalText(body, "probeSha256") }),
    ...(body.approval === undefined
      ? {}
      : { approval: readRuleApproval(body.approval, `${path}.approval`) }),
    ...(body.failedTests == null
      ? {}
      : { failedTests: readFailedTests(body.failedTests, `${path}.failedTests`) }),
    ...(body.testSelection == null
      ? {}
      : { testSelection: readTestSelection(body.testSelection, `${path}.testSelection`) }),
  };
}

function readCheckWait(input: unknown, path: string): StatusCheckWait | null {
  if (input === null) return null;
  const body = object(input, path);
  const kind = oneOf(string(body, "kind", path), ["slot", "usage_limit", "sign_in", "ci"], path);
  if (kind === "slot") return { kind };
  if (kind === "ci")
    return { kind, check: "test", head: text(body, "head", path), ...readCiWait(body, path) };
  const agent = text(body, "agent", path);
  return kind === "sign_in"
    ? { kind, agent }
    : { kind, agent, resetsAt: nullableDate(body, "resetsAt", path) };
}

function readCiWait(body: Record<string, unknown>, path: string) {
  return { runUrl: nullableText(body, "runUrl", path), since: dateString(body, "since", path) };
}

const FAILED_TEST_KINDS = ["failed", "error", "skipped-crash"] as const;

function readFailedTests(input: unknown, path: string): StatusFailedTests {
  const body = object(input, path);
  return {
    total: count(body, "total", path),
    shown: array(body, "shown", path).map((entry, index) => {
      const at = `${path}.shown[${index}]`;
      const test = object(entry, at);
      return {
        ...(typeof test.file === "string" ? { file: test.file } : {}),
        ...(typeof test.name === "string" ? { name: test.name } : {}),
        message: string(test, "message", at),
        kind: oneOf(string(test, "kind", at), FAILED_TEST_KINDS, `${at}.kind`),
      };
    }),
  };
}

function readTestSelection(input: unknown, path: string): StatusTestSelection {
  const body = object(input, path);
  const total = optionalCount(body, "total", path);
  return {
    mode: oneOf(string(body, "mode", path), ["full", "selected"] as const, `${path}.mode`),
    reasons: array(body, "reasons", path).filter((reason) => typeof reason === "string"),
    selected: count(body, "selected", path),
    ...(total === null ? {} : { total }),
    base: string(body, "base", path),
    ...(typeof body.head === "string" ? { head: body.head } : {}),
    ...(body.selectedBy === "graph" || body.selectedBy === "direct"
      ? { selectedBy: body.selectedBy }
      : {}),
  };
}

function readRuleApproval(input: unknown, path: string): StatusRuleApproval {
  const body = object(input, path);
  return {
    state: oneOf(string(body, "state", path), RULE_APPROVAL_STATES, `${path}.state`),
    questionId: nullableText(body, "questionId", path),
    head: text(body, "head", path),
    by: nullableText(body, "by", path),
    reason: nullableText(body, "reason", path),
    at: nullableDate(body, "at", path),
  };
}

/** An engine older than the Merge queue page sends no repository, reason or settings. */
function readLiveCiWait(input: unknown, path: string): StatusCiWait {
  const body = object(input, path);
  return {
    head: nullableText(body, "head", path),
    startedAt: nullableDate(body, "startedAt", path),
    checks: array(body, "checks", path).map((entry, index) => {
      const at = `${path}.checks[${index}]`;
      const check = object(entry, at);
      return { ...readCiCheck(check, at), required: boolean(check, "required", at) };
    }),
    passed: count(body, "passed", path),
    total: count(body, "total", path),
  };
}

function readMerge(input: unknown, index: number, repo: string): StatusMergeEntry {
  const path = `mergeQueue[${index}]`;
  const body = object(input, path);
  const position = body.position;
  if (
    position !== null &&
    (typeof position !== "number" || !Number.isInteger(position) || position < 1)
  ) {
    throw new DashboardContractError(`${path}.position must be an integer >= 1 or null`);
  }
  const enqueuedAt = dateString(body, "enqueuedAt", path);
  return {
    position,
    itemId: text(body, "itemId", path),
    repository: body.repository === undefined ? repo : nullableText(body, "repository", path),
    enqueuedAt,
    acceptedAt: body.acceptedAt === undefined ? enqueuedAt : dateString(body, "acceptedAt", path),
    waitingFor:
      body.waitingFor === undefined
        ? position !== null && position > 1
          ? "ahead"
          : "ci"
        : oneOf(string(body, "waitingFor", path), MERGE_WAIT_REASONS, `${path}.waitingFor`),
    detail: body.detail === undefined ? null : nullableText(body, "detail", path),
    settings: readMergeSettings(body.settings, `${path}.settings`),
    steps: array(body, "steps", path).map((entry, step) =>
      readStep(entry, `${path}.steps[${step}]`),
    ),
    ...(body.ciWait === undefined ? {} : { ciWait: readLiveCiWait(body.ciWait, `${path}.ciWait`) }),
    ...(body.waiting === undefined
      ? {}
      : { waiting: { kind: "pr_ci", ...readCiWait(object(body.waiting, path), path) } }),
    ...(body.after === undefined ? {} : { after: readMergeAfter(body.after, `${path}.after`) }),
  };
}

function readMergeAfter(input: unknown, path: string): { itemId: string; files: string[] } {
  const body = object(input, path);
  return { itemId: text(body, "itemId", path), files: stringArray(body, "files", path) };
}

function readMergeSettings(input: unknown, path: string): StatusMergeSettings {
  if (input === undefined) return { order: "queue", mainMoved: "ci", rule: null };
  const body = object(input, path);
  const order = string(body, "order", path);
  return {
    // An engine that still keeps the retired `github-queue` order merges like `ci-green`.
    order: order === "github-queue" ? "ci-green" : oneOf(order, MERGE_ORDERS, `${path}.order`),
    mainMoved: oneOf(string(body, "mainMoved", path), MAIN_MOVED_CHOICES, `${path}.mainMoved`),
    rule: body.rule === undefined ? null : nullableText(body, "rule", path),
  };
}

function readMergeOutcome(input: unknown, path: string, repo: string): StatusMergeOutcome {
  const body = object(input, path);
  const reason = body.reason;
  if (reason !== undefined && reason !== null && reason !== "ci_failed" && reason !== "conflict")
    throw new DashboardContractError(`${path}.reason must be ci_failed, conflict or null`);
  return {
    itemId: text(body, "itemId", path),
    repository: body.repository === undefined ? repo : nullableText(body, "repository", path),
    outcome: oneOf(
      string(body, "outcome", path),
      ["merged", "back_with_agent"] as const,
      `${path}.outcome`,
    ),
    reason: reason ?? null,
    at: dateString(body, "at", path),
    settings: readMergeSettings(body.settings, `${path}.settings`),
  };
}

function readStep(input: unknown, path: string): StatusMergeStep {
  const body = object(input, path);
  const detail = body.detail;
  if (detail !== null && typeof detail !== "string") {
    throw new DashboardContractError(`${path}.detail must be a string or null`);
  }
  return {
    name: text(body, "name", path),
    state: oneOf(string(body, "state", path), STEP_STATES, `${path}.state`),
    detail,
  };
}

function readItemProject(input: unknown, path: string): { id: string; name: string } | null {
  if (input === null) return null;
  const body = object(input, path);
  return { id: text(body, "id", path), name: text(body, "name", path) };
}

function readActivity(input: unknown, path: string): StatusActivity {
  const body = object(input, path);
  return {
    at: dateString(body, "at", path),
    kind: oneOf(string(body, "kind", path), ACTIVITY_KINDS, `${path}.kind`),
    text: text(body, "text", path),
  };
}

function readPr(input: unknown, path: string): StatusPullRequest | null {
  if (input === null) return null;
  const body = object(input, path);
  const number = body.number;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) {
    throw new DashboardContractError(`${path}.number must be an integer >= 1`);
  }
  const optional = (key: string) =>
    body[key] === undefined ? {} : { [key]: text(body, key, path) };
  const date = (key: string) =>
    body[key] === undefined ? {} : { [key]: dateString(body, key, path) };
  return {
    number,
    url: text(body, "url", path),
    ...optional("title"),
    ...(body.state === undefined
      ? {}
      : { state: oneOf(string(body, "state", path), PULL_STATES, `${path}.state`) }),
    ...date("openedAt"),
    ...optional("head"),
    ...optional("mergeSha"),
    ...date("mergedAt"),
    ...readPullCiAndSize(body, path),
  };
}

function readLinks(input: unknown, path: string): StatusLink[] {
  if (!Array.isArray(input)) throw new DashboardContractError(`${path} must be an array`);
  return input.map((entry, index) => {
    const body = object(entry, `${path}[${index}]`);
    return {
      label: text(body, "label", `${path}[${index}]`),
      href: text(body, "href", `${path}[${index}]`),
    };
  });
}

function object(input: unknown, path: string): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new DashboardContractError(`${path} must be an object`);
  }
  return input as Record<string, unknown>;
}

function array(body: Record<string, unknown>, key: string, path: string): unknown[] {
  const value = body[key];
  if (!Array.isArray(value)) throw new DashboardContractError(`${path}.${key} must be an array`);
  return value;
}

function string(body: Record<string, unknown>, key: string, path: string): string {
  const value = body[key];
  if (typeof value !== "string")
    throw new DashboardContractError(`${path}.${key} must be a string`);
  return value;
}

function text(body: Record<string, unknown>, key: string, path: string): string {
  const value = string(body, key, path).trim();
  if (!value) throw new DashboardContractError(`${path}.${key} must not be empty`);
  return value;
}

function nullableText(body: Record<string, unknown>, key: string, path: string): string | null {
  const value = body[key];
  if (value === null) return null;
  if (typeof value !== "string" || !value.trim()) {
    throw new DashboardContractError(`${path}.${key} must be a string or null`);
  }
  return value.trim();
}

function stringArray(body: Record<string, unknown>, key: string, path: string): string[] {
  return array(body, key, path).map((entry, index) => {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new DashboardContractError(`${path}.${key}[${index}] must be a non-empty string`);
    }
    return entry;
  });
}

function boolean(body: Record<string, unknown>, key: string, path: string): boolean {
  const value = body[key];
  if (typeof value !== "boolean")
    throw new DashboardContractError(`${path}.${key} must be a boolean`);
  return value;
}

function optionalText(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return null;
  return value;
}

function optionalBoolean(body: Record<string, unknown>, key: string): boolean {
  return body[key] === true;
}

function optionalCount(body: Record<string, unknown>, key: string, path: string): number | null {
  const value = body[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new DashboardContractError(`${path}.${key} must be an integer >= 0`);
  }
  return value;
}

function count(body: Record<string, unknown>, key: string, path: string): number {
  const value = body[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new DashboardContractError(`${path}.${key} must be an integer >= 0`);
  }
  return value;
}

function dateString(body: Record<string, unknown>, key: string, path: string): string {
  const value = text(body, key, path);
  if (Number.isNaN(Date.parse(value))) {
    throw new DashboardContractError(`${path}.${key} must be a timestamp`);
  }
  return value;
}

function nullableDate(body: Record<string, unknown>, key: string, path: string): string | null {
  return body[key] === null ? null : dateString(body, key, path);
}

function oneOf<T extends string>(value: string, allowed: readonly T[], path: string): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new DashboardContractError(`${path} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

export type AgentAccountUsage = {
  limits: { window: string; usedPercent: number; resetsAt: number | null }[];
  observedAt: number;
  stale?: boolean;
  unavailable?: string;
};
