import {
  EVIDENCE_UPLOAD_STATES,
  ISSUE_SPLIT_STATUSES,
  ISSUE_VM_STATES,
  ITEM_CI_RUN_KINDS,
  LINK_ASK_KINDS,
  SESSION_ACTIVITY_KINDS,
  UNTRUSTED_FEEDBACK_KINDS,
  type EvidenceUploadState,
  type IssueSplitStatus,
  type IssueVmState,
  type LinkAskKind,
  type SessionActivityKind,
  type TimeStage,
  type UntrustedFeedbackKind,
} from "../../core";
export { isBlockerSatisfied, TIME_STAGES } from "../../core";
export type { LinkAskKind, TimeStage };

import {
  issueVmWaitOf,
  mergeWaitFact,
  slotWait,
  type IssueVmWait,
  type MergeWaitFact,
} from "../../core";
import { journalCaught } from "./journal";
import { readTimeCost, type StatusTimeCost } from "./time-cost-contract";
import {
  MEANINGS,
  ROUND_CAUSES,
  ROUND_OUTCOMES,
  STATUS_OUTCOMES,
  STATUS_WHO,
  type WorkStatus,
  type WorkStatusParts,
} from "./work-status";
import type { z } from "zod";
import type { statusContracts } from "../../server-status";
import type { dashboardContracts } from "..";
import type { needsInputContract } from "../../questions";

export * from "./time-cost-contract";
export * from "./work-status";
/* Why: Dashboard resource responses served by the local Paws engine. Each page reads its own resource (`/api/overview`, `/api/issues`, `/api/questions`, `/api/merge-queue`, `/api/evidence`); `source` is `"live"` because the body comes from the serving process. */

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
export const CHECK_KINDS = ["setup", "command", "review", "evidence", "rule", "verify"] as const;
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
  mergeUrl?: string;
  mergedAt?: string;
  ci?: StatusPullCi;
  size?: StatusPullSize;
}

const MERGE_PHASES = ["ci", "queued", "merging"] as const;

export interface StatusItem {
  id: string;
  title: string;
  state: ItemState;
  status: WorkStatus;
  mergePhase?: (typeof MERGE_PHASES)[number];
  agent: string;
  assignee: string;
  owner: string | null;
  ownerId?: string;
  project: { id: string; name: string } | null;
  blockers: string[];
  attempts: number;
  branch: string | null;
  runId: string | null;
  pr: StatusPullRequest | null;
  links: StatusLink[];
  source?: StatusItemSource;
  version?: number;
  archivedAt?: string;
  archivable?: boolean;
  workItemId?: string;
  noControls?: boolean;
  queue?: StatusQueuePosition;
  held?: StatusHeld;
  mergeQueue?: StatusMergeQueue;
  githubQueue?: StatusGitHubQueue;
  visualReviews?: StatusVisualReview[];
  riskCarryOver?: StatusRiskCarryOver;
  session?: StatusItemSession;
  endedAt?: string;
  timeline?: StatusItemEvent[];
  stateTimes?: StatusStateTimes;
  doing?: StatusDoing;
  activeMs?: number;
  stageTimes?: StatusStageTimes;
  hostDiskFull?: string;
  usageWait?: StatusUsageWait;
  currentPhase?: StatusCurrentPhase;
  origin?: StatusItemOrigin;
  start?: StatusItemStart;
  flow?: StatusItemFlow;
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

/* Security: Who added a work item and through which client. Holds no connection id, token or hash. `client` is the client's own name: untrusted text that pages show as text. */
export interface StatusItemOrigin {
  via: OriginVia;
  proposedBy: string;
  client: string;
}

export const START_STATES = ["requested", "started"] as const;

export type StatusItemStart =
  | { state: "requested"; requestedAt: string }
  | { state: "started"; owner: string; startedAt: string };

export const FLOW_WHYS = ["label", "team default", "default", "shipped"] as const;

/* Invariant: The flow of an issue and why it took it. `waits` is null once the agent began. */
export interface StatusItemFlow {
  run: string;
  title: string;
  file: string | null;
  why: (typeof FLOW_WHYS)[number];
  waits: { step: string; reason: string | null }[] | null;
}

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

export type StatusStageTimes = Record<TimeStage, { ms: number; limitMs: number }>;

export const DOING_KINDS = ["running", "slot", "vm", "paused", "person", "idle"] as const;
export type DoingKind = (typeof DOING_KINDS)[number];
export const DOING_PHASES = ["preparing", "agent"] as const;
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

export interface StatusStateTimes {
  since: string;
  until: string;
  current: string | null;
  states: StatusStateTime[];
}

export interface StatusStateTime {
  state: string;
  ms: number;
}

export interface StatusMergedTimes {
  since: string;
  merged: number;
  medianMs: number;
  p90Ms: number;
  states: StatusStateTime[];
}

export interface StatusItemEvent {
  at: string;
  kind: ItemEventKind;
  from: string;
  to: string;
  event: string;
  reason: string | null;
  actor: string | null;
  runIds?: number[];
}

export interface StatusItemSource {
  label: string;
  url: string | null;
}

export interface StatusItemSession {
  id: string;
  url: string | null;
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
  carried?: StatusVisualReviewCarry[];
  /* Invariant: The approval also holds for later commits in which each of `files` keeps its content. */
  approval?: { question: string; items: StatusApprovalItem[]; draw: boolean; files?: string[] };
}

export const APPROVAL_ITEM_KINDS = ["image", "video", "compare", "text", "preview"] as const;

/* Why: Pictures and videos are evidence IDs. A preview has an address only while it runs. */
export type StatusApprovalItem =
  | { kind: "image" | "video"; title: string; evidenceId: string }
  | { kind: "compare"; title: string; before: string; after: string; difference?: string }
  | { kind: "text"; title: string; text: string }
  | { kind: "preview"; title: string; url?: string };

export interface StatusVisualReviewCarry {
  evidenceId: string;
  fromEvidenceId: string;
  approvalId: string;
  approvedBy: string;
  approvedAt: string;
}

export interface StatusMergeQueue {
  repository: string;
  position: number;
  total: number;
  ahead: string | null;
  rechecking?: boolean;
}

export interface StatusGitHubQueue {
  position: number | null;
  state: string;
  line: string;
}

export interface StatusQueuePosition {
  position: number;
  busySlots: number;
  totalSlots: number;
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
  "cap",
  "slot",
  "workspace",
  "overlap",
  "paused",
] as const;
export type HeldReason = (typeof HELD_REASONS)[number];

export interface StatusHeld {
  reason: HeldReason;
  blockers: string[];
  files?: string[];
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
  usagePause?: StatusUsagePause;
  route?: StatusRunRoute;
}

export type StatusRunRoute =
  | { none: string }
  | {
      name: string;
      preset: string;
      reasons: string[];
      checks?: string;
      restarted?: { on: string; reason: string };
    };

export interface StatusUsagePause {
  agent: string;
  resumeAt: string;
}

export interface StatusQuestion {
  undeliveredTo?: string;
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
  linkAsk?: StatusLinkAsk;
}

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

export interface StatusLinkAsk {
  kind: LinkAskKind;
  head: string;
  title: string;
  detail: string;
  link: string;
  bypass?: StatusBypassAsk;
  rounds?: StatusReviewRounds;
  risk?: StatusRiskAsk;
  spend?: StatusSpendAsk;
  decisions?: LinkAskDecisionName[];
}

export interface StatusSpendAsk {
  spentUsd: number;
  budgetUsd: number;
  stepUsd: number;
  runs: number;
  diff?: { lines: number; files: number };
  split: boolean;
  turns?: { count: number; limit: number; step: number };
  underBudget?: boolean;
}

export interface StatusRiskCarryOver {
  head: string;
  approvedHead: string;
  changed: string[];
  reason: string;
}

export interface StatusRiskAsk {
  paths: string[];
  since?: string;
  summary: string;
  findings: { id: string; finding: string }[];
}

export interface StatusBypassAsk {
  policyDigest: string;
  passed: string[];
  checks: StatusBypassCheck[];
}

export interface StatusBypassCheck {
  id: string;
  kind: string;
  state: string;
  attempt: number | null;
  finding: string;
}

export interface StatusReviewRounds {
  rounds: { head: string; findings: number; lines?: number; files?: number }[];
  open: { severity: string; location: string; bugClass: string; sentence?: string }[];
  bugClass: string | null;
  limit: number | null;
  split?: boolean;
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
  /* Invariant: The newest run of a review, for its transcript. */
  runId?: string;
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
  probeSha256?: string | null;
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

export interface StatusRuleApproval {
  state: RuleApprovalState;
  questionId: string | null;
  head: string;
  by: string | null;
  reason: string | null;
  at: string | null;
}

export interface StatusVerdict {
  itemId: string;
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
  issueMatch?: StatusIssueMatch;
  reviews?: StatusReview[];
  skippedRules?: string[];
}

export const REVIEW_SEVERITIES = ["P0", "P1", "P2", "P3"] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];
export const REVIEW_FINDING_SINCE = ["new", "open"] as const;
export type ReviewFindingSince = (typeof REVIEW_FINDING_SINCE)[number];

export interface StatusReview {
  id: string;
  rounds: StatusReviewRound[];
}

export interface StatusReviewRound {
  attempt: number;
  baseSha: string;
  headSha: string;
  failOn: ReviewSeverity | null;
  findings: StatusReviewFinding[];
  fixed: StatusReviewFinding[];
}

export interface StatusReviewFinding {
  severity: ReviewSeverity;
  location: string;
  explanation: string;
  evidence: string;
  preExisting: boolean;
  blocking: boolean;
  since: ReviewFindingSince | null;
  filed?: StatusFiledIssue;
}

export interface StatusFiledIssue {
  identifier: string;
  url: string | null;
}

export const ACCEPTANCE_PATH = "/api/review-findings/acceptance";
export interface StatusIssueMatch {
  itemId: string;
  review: string;
  points: {
    id: string;
    text: string;
    verdict: "met" | "missing" | "settled" | "unclear" | "not_checked";
    reason: string;
    proof?: string;
    choice?: { decision: "counts_as_met" | "not_needed"; by: string; at: string };
  }[];
  notAskedFor: { location: string; what: string }[];
}
export const FINDING_ISSUE_PATH = "/api/review-findings/issues";

export const FOLLOW_UP_START_PATH = "/api/follow-ups/start";

/* Invariant: `POST` `{ itemId }`: dismiss a follow-up kept in Paws before it starts. */
export const FOLLOW_UP_DISMISS_PATH = "/api/follow-ups/dismiss";

export const WORK_ARCHIVE_PATH = "/api/work/archive";

export interface StatusCloseoutAttempt {
  number: number;
  round?: number;
  decision: VerdictDecision;
  startedAt: string;
  baseSha: string | null;
  headSha: string | null;
  policyDigest: string | null;
  checks: StatusCheck[];
  skippedRules?: string[];
}

export const CI_CHECK_STATES = ["passed", "failed", "running", "skipped"] as const;
export const CI_LOG_SOURCES = ["actions", "summary"] as const;
export const CI_ROUND_NEXT = ["agent", "asked", "failed"] as const;
export type CiCheckState = (typeof CI_CHECK_STATES)[number];
export type CiLogSource = (typeof CI_LOG_SOURCES)[number];
export type CiRoundNext = (typeof CI_ROUND_NEXT)[number];

export interface StatusCiCheck {
  name: string;
  state: CiCheckState;
  url: string | null;
  startedAt: string | null;
  completedAt: string | null;
  logTail: string | null;
  logPath?: string;
  logSource: CiLogSource | null;
}

export interface StatusCiRound {
  itemId: string;
  runId: string | null;
  round: number;
  head: string;
  next: CiRoundNext;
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

export const MERGE_WAIT_REASONS = [
  "ahead",
  "ci",
  "review",
  "branch_update",
  "closeout",
  "rate_limit",
  "flow",
] as const;
export type MergeWaitReason = (typeof MERGE_WAIT_REASONS)[number];
export const MERGE_ORDERS = ["queue", "ci-green"] as const;
export type MergeOrderSetting = (typeof MERGE_ORDERS)[number];
export const MAIN_MOVED_CHOICES = ["overlap", "green", "ci", "closeout"] as const;
export type MainMovedSetting = (typeof MAIN_MOVED_CHOICES)[number];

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

/* Invariant: What the entry waits for, with its numbers. `detail` beside it is only for people, and no page reads it. */
export type StatusMergeWait = MergeWaitFact | Readonly<{ code: "disk_full" | "runner_slot" }>;

export interface StatusMergeEntry {
  ciWait?: StatusCiWait;
  wait?: StatusMergeWait;
  waiting?: StatusPrCiWait;
  position: number | null;
  itemId: string;
  repository: string | null;
  enqueuedAt: string;
  acceptedAt: string;
  waitingFor: MergeWaitReason;
  detail: string | null;
  settings: StatusMergeSettings;
  steps: StatusMergeStep[];
  after?: { itemId: string; files: string[] };
}

export interface StatusMergeOutcome {
  itemId: string;
  repository: string | null;
  outcome: "merged" | "back_with_agent";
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
export const RISK_LISTS = ["settings", "file", "built-in", "rule-files"] as const;
export type RiskTier = (typeof RISK_TIERS)[number];
export type RiskList = (typeof RISK_LISTS)[number];

export interface StatusRiskPath {
  path: string;
  lists: RiskList[];
}

export interface StatusItemRisk {
  approval?: string;
  tier: RiskTier | null;
  head: string | null;
  base: string | null;
  classifiedAt: string | null;
  paths: StatusRiskPath[];
  securityReview: { state: CheckState; detail: string | null; head: string | null } | null;
}

export const CHECK_LOG_TAIL_BYTES = 64 * 1024;

export const ISSUES_API_PATH = "/api/issues";

export type IssueListItem = Pick<
  StatusItem,
  | "id"
  | "title"
  | "state"
  | "status"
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
  | "source"
  | "version"
  | "archivedAt"
  | "archivable"
> & {
  agent?: string;
  repository?: string;
  workState?: "paused" | "failed";
  owner?: string | null;
  finishedAt?: string;
  pullNumber?: number;
};

const LIST_STATE_MIN_MS = 60_000;

export function issueListItem(item: StatusItem): IssueListItem {
  const {
    id,
    title,
    state,
    status,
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
    source,
    version,
    archivedAt,
    archivable,
  } = item;
  const finishedAt = pr?.mergedAt ?? (stateTimes?.current === null ? stateTimes.until : undefined);
  return {
    id,
    title,
    state,
    status,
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
    ...(source === undefined ? {} : { source }),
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

export type IssueListResponse = z.infer<(typeof dashboardContracts.issues.responses)[200]>;

export { ISSUE_VM_PHASES, SESSION_QUESTION_STATUSES };

/* Why: An issue whose VM is deleted shows none. Only its list of attempts still has it. */
const SHOWN_ISSUE_VM_STATES = ISSUE_VM_STATES.filter((state) => state !== "deleted");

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
  providerLabel?: string;
  state: Exclude<IssueVmState, "deleted">;
  phase?: (typeof ISSUE_VM_PHASES)[number];
  since?: string;
  detail?: string | null;
  /* Invariant: What to show for the phase, in the provider's words or the core's. */
  line?: string;
  wait?: IssueVmWait;
  waitText?: string;
};

export type StatusIssueVmAttempt = {
  attempt: number;
  provider: string;
  providerLabel?: string;
  state: IssueVmState;
  runner: string | null;
  host: string | null;
  name?: string | null;
  requestedAt: string;
  createdAt: string | null;
  packagesAt: string | null;
  runnerInstallAt: string | null;
  runnerOnlineAt: string | null;
  endedAt: string | null;
  failure: string | null;
  /* Invariant: The failure in the provider's words or the core's. Only when one of them named it. */
  line?: string;
  timedOut?: true;
};

const readProviderLabel = (vm: Record<string, unknown>, path: string) =>
  vm.providerLabel === undefined ? {} : { providerLabel: string(vm, "providerLabel", path) };

function readIssueVmWait(input: unknown, path: string): IssueVmWait {
  const wait = issueVmWaitOf(slotWait(object(input, path)));
  if (!wait) throw new DashboardContractError(`${path}.code is unknown`);
  return wait;
}

function readIssueVmAttempt(input: unknown, path: string): StatusIssueVmAttempt {
  const body = object(input, path);
  return {
    attempt: count(body, "attempt", path),
    provider: string(body, "provider", path),
    ...readProviderLabel(body, path),
    state: oneOf(string(body, "state", path), ISSUE_VM_STATES, `${path}.state`),
    runner: nullableText(body, "runner", path),
    host: nullableText(body, "host", path),
    ...(body.name === undefined ? {} : { name: nullableText(body, "name", path) }),
    requestedAt: dateString(body, "requestedAt", path),
    createdAt: nullableDate(body, "createdAt", path),
    packagesAt: nullableDate(body, "packagesAt", path),
    runnerInstallAt: nullableDate(body, "runnerInstallAt", path),
    runnerOnlineAt: nullableDate(body, "runnerOnlineAt", path),
    endedAt: nullableDate(body, "endedAt", path),
    failure: nullableText(body, "failure", path),
    ...(body.line === undefined ? {} : { line: string(body, "line", path) }),
    ...(body.timedOut === true ? { timedOut: true } : {}),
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

export const SESSION_VISIBILITY_PATH = "/api/issues/session-search";
export type IssueDetailResponse = z.infer<(typeof dashboardContracts.issue.responses)[200]>;

export interface StatusRequest {
  description: string | null;
  acceptanceCriteria: string | null;
}

const SESSION_QUESTION_STATUSES = ["queued", "open", "answered", "cancelled"] as const;

export interface StatusSessionTimeline {
  pawsOnly: boolean;
  /* Why: The name of the issue's tracker for the texts. Missing for work with no issue. */
  tracker?: string;
  mirrorQuestions: boolean;
  messageItemId?: string | null;
  startFresh?: boolean;
  activities: {
    kind: SessionActivityKind;
    body: string;
    at: string;
    personMessage?: boolean;
    /* Invariant: Who wrote a person message and the words alone; absent when a saved row names nobody. */
    message?: { name: string; text: string; queued: boolean };
  }[];
  questions: {
    id: string;
    body: string;
    undeliveredTo?: string;
    status: (typeof SESSION_QUESTION_STATUSES)[number];
    answer: string | null;
    answeredByName: string | null;
    askedAt: string;
    answeredAt: string | null;
  }[];
}

export interface StatusSplit {
  id: string;
  status: IssueSplitStatus;
  questionId: string | null;
  stale: boolean;
  revision: number;
  proposedAt: string;
  filedAt: string | null;
  closedAt: string | null;
  drafts: StatusSplitDraft[];
  children: StatusSplitChild[];
}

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
  /* Invariant: Positions of earlier drafts that must merge first. */
  waitsFor: number[];
}

export interface StatusSplitChild {
  position: number;
  identifier: string;
  url: string | null;
  merged: boolean;
  /* Invariant: When the split recorded the merge; absent until it does. */
  mergedAt?: string;
  path?: string;
  state?: ItemState;
  status?: WorkStatus;
  questions?: StatusQuestion[];
}

export interface StatusSplitParent {
  identifier: string;
  path?: string;
  position: number;
  split?: StatusSplit;
}

export interface StatusUntrustedFeedback {
  kind: UntrustedFeedbackKind;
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
  proposed?: { itemId: string; version: number };
  /* Invariant: Follow-up work kept in Paws that a person dismissed before it started. */
  dismissed?: boolean;
  state?: ItemState;
  status?: WorkStatus;
  path?: string;
  pull?: { number: number; url: string; state: PullState } & Pick<StatusPullRequest, "ci" | "size">;
}

export interface StatusFiledFrom {
  identifier: string;
  title?: string;
  path?: string;
}

export type IssueCheckLogResponse = z.infer<(typeof dashboardContracts.checkLog.responses)[200]>;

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
    kind: oneOf(string(body, "kind", path), ITEM_CI_RUN_KINDS, path),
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
      const search =
        body.sessionSearch === undefined ? null : object(body.sessionSearch, "issue.sessionSearch");
      const preview = body.preview === undefined ? null : object(body.preview, "issue.preview");
      const vm = body.issueVm === undefined ? null : object(body.issueVm, "issue.issueVm");
      return {
        ...head,
        issue: readItem(body.issue, 0),
        statusParts: readStatusParts(body.statusParts, `${path}.statusParts`),
        ...(search
          ? {
              sessionSearch: {
                itemId: text(search, "itemId", path),
                hidden: boolean(search, "hidden", path),
              },
            }
          : {}),
        ...(preview && /^https?:\/\//.test(string(preview, "url", path))
          ? {
              preview: {
                itemId: string(preview, "itemId", path),
                runId: string(preview, "runId", path),
                url: string(preview, "url", path),
                ...(preview.head ? { head: string(preview, "head", path) } : {}),
              },
            }
          : {}),
        ...(body.costItemId === undefined ? {} : { costItemId: string(body, "costItemId", path) }),
        ...(vm === null
          ? {}
          : {
              issueVm: {
                provider: string(vm, "provider", "issue.issueVm"),
                ...readProviderLabel(vm, "issue.issueVm"),
                state: oneOf(
                  string(vm, "state", "issue.issueVm"),
                  SHOWN_ISSUE_VM_STATES,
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
                      ...(vm.line === undefined
                        ? {}
                        : { line: string(vm, "line", "issue.issueVm") }),
                      ...(vm.wait === undefined
                        ? {}
                        : { wait: readIssueVmWait(vm.wait, "issue.issueVm.wait") }),
                      ...(vm.waitText === undefined
                        ? {}
                        : { waitText: string(vm, "waitText", "issue.issueVm") }),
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
        ...(body.workspaceLimits === undefined
          ? {}
          : { workspaceLimits: readWorkspaceLimits(body.workspaceLimits) }),
        ...(body.split === undefined ? {} : { split: readSplit(body.split, `${path}.split`) }),
        ...(body.splitParent === undefined
          ? {}
          : { splitParent: readSplitParent(body.splitParent, `${path}.splitParent`) }),
        ...(body.request === undefined
          ? {}
          : { request: readRequest(object(body.request, `${path}.request`), `${path}.request`) }),
      };
    },
    "contract.parseIssueDetailResponse",
    "Invalid issue detail",
  );
}

function readRequest(body: Record<string, unknown>, path: string): StatusRequest {
  return {
    description: nullableText(body, "description", path),
    acceptanceCriteria: nullableText(body, "acceptanceCriteria", path),
  };
}

function readWorkspaceLimits(input: unknown) {
  const path = "issue.workspaceLimits";
  const limits = object(input, path);
  return { turns: count(limits, "turns", path), spendUsd: count(limits, "spendUsd", path) };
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

const PLUGIN_SETUP_STATES = ["ready", "restart", "missing"] as const;

export type SetupResponse = z.infer<(typeof statusContracts.setup.responses)[200]>;

function pluginSetup(value: unknown, path: string): NonNullable<SetupResponse["plugins"]> {
  const plugins = object(value, path);
  return {
    codeHost: oneOf(string(plugins, "codeHost", path), PLUGIN_SETUP_STATES, path),
    agent: oneOf(string(plugins, "agent", path), PLUGIN_SETUP_STATES, path),
    place: oneOf(string(plugins, "place", path), PLUGIN_SETUP_STATES, path),
  };
}

export function parseSetupResponse(input: unknown) {
  return parsed<SetupResponse>(
    () => {
      const path = "setup";
      const body = object(input, path);
      return {
        role: oneOf(string(body, "role", path), ["admin", "member"], `${path}.role`),
        ...(body["local"] === undefined ? {} : { local: boolean(body, "local", path) }),
        ...(body["dataFolder"] === undefined
          ? {}
          : { dataFolder: string(body, "dataFolder", path) }),
        codeHost: boolean(body, "codeHost", path),
        ...(body.accountNeeds === undefined
          ? {}
          : {
              accountNeeds: array(body, "accountNeeds", path).map((value) => {
                const need = object(value, path);
                return {
                  agent: string(need, "agent", path),
                  type: oneOf(
                    string(need, "type", path),
                    ["subscription", "api_key", "either"] as const,
                    path,
                  ),
                  state: oneOf(
                    string(need, "state", path),
                    ["wrong_type", "missing", "expired"] as const,
                    path,
                  ),
                };
              }),
            }),
        ...(body["workspacePays"] === undefined
          ? {}
          : { workspacePays: boolean(body, "workspacePays", path) }),
        ...(body.plugins === undefined ? {} : { plugins: pluginSetup(body.plugins, path) }),
        issueVms: boolean(body, "issueVms", path),
        issueVmAllowance: boolean(body, "issueVmAllowance", path),
        agent: boolean(body, "agent", path),
        delegated: boolean(body, "delegated", path),
      };
    },
    "contract.parseSetupResponse",
    "Invalid setup facts",
  );
}

export const OVERVIEW_API_PATH = "/api/overview";

export const INBOX_EVENT_KINDS = ["pull", "merged", "completed", "closed"] as const;
export type InboxEventKind = (typeof INBOX_EVENT_KINDS)[number];

export interface OverviewIssue extends Pick<
  StatusItem,
  | "workItemId"
  | "version"
  | "id"
  | "title"
  | "state"
  | "status"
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
  /* Invariant: The newest event that the inbox speaks of by itself. Questions and what needs a person come from `questions` and `status`. */
  inbox?: { kind: InboxEventKind; id: string; at: string; text: string };
  repository?: string;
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
  undeliveredTo?: string;
  id: string;
  askedAt?: string;
  itemId: string;
  title: string;
  linkAsk:
    | (Pick<StatusLinkAsk, "kind" | "title" | "detail"> & {
        review?: { failedRounds: number; openFindings: number };
      })
    | null;
}

export function overviewQuestion({
  id,
  itemId,
  title,
  askedAt,
  linkAsk,
  undeliveredTo,
}: StatusQuestion): OverviewQuestion {
  const rounds = linkAsk?.kind === "rounds" ? linkAsk.rounds : undefined;
  return {
    id,
    itemId,
    title,
    askedAt,
    ...(undeliveredTo ? { undeliveredTo } : {}),
    linkAsk: linkAsk
      ? {
          kind: linkAsk.kind,
          title: linkAsk.title,
          detail: linkAsk.detail,
          ...(rounds
            ? { review: { failedRounds: rounds.rounds.length, openFindings: rounds.open.length } }
            : {}),
        }
      : null,
  };
}

export type OverviewResponse = z.infer<(typeof dashboardContracts.overview.responses)[200]>;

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
        trackerAlerts: list("trackerAlerts", readTrackerAlert),
        pushOutages: list("pushOutages", readPushOutage),
        mergeQueueCount: count(body, "mergeQueueCount", path),
      };
    },
    "contract.parseOverviewResponse",
    "Invalid overview",
  );
}

function listContext(body: Record<string, unknown>, path: string) {
  return {
    ...(body.repository === undefined ? {} : { repository: text(body, "repository", path) }),
    ...(body.workState === undefined
      ? {}
      : {
          workState: oneOf(
            string(body, "workState", path),
            ["paused", "failed"] as const,
            `${path}.workState`,
          ),
        }),
  };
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
    status: readStatus(body.status, `${path}.status`),
    project: readItemProject(body.project, `${path}.project`),
    blockers: stringArray(body, "blockers", path),
    ...(body.ownerId === undefined ? {} : { ownerId: text(body, "ownerId", path) }),
    ...(body.agent === undefined ? {} : { agent: text(body, "agent", path) }),
    ...listContext(body, path),
    ...(body.owner === undefined ? {} : { owner: nullableText(body, "owner", path) }),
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
    ...optional("source", readItemSource),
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

export function readFlow(input: unknown, path: string): StatusItemFlow {
  const body = object(input, path);
  return {
    run: text(body, "run", path),
    title: text(body, "title", path),
    file: nullableText(body, "file", path),
    why: oneOf(string(body, "why", path), FLOW_WHYS, `${path}.why`),
    waits:
      body.waits === null
        ? null
        : array(body, "waits", path).map((entry, index) => {
            const at = `${path}.waits[${index}]`;
            const one = object(entry, at);
            return { step: text(one, "step", at), reason: nullableText(one, "reason", at) };
          }),
  };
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
    status: readStatus(body.status, `${path}.status`),
    project: readItemProject(body.project, `${path}.project`),
    blockers: stringArray(body, "blockers", path),
    pr: readPr(body.pr, `${path}.pr`),
    ...(body.workItemId === undefined ? {} : { workItemId: text(body, "workItemId", path) }),
    ...(body.version === undefined ? {} : { version: count(body, "version", path) }),
    ...optional("inbox", (raw, at) => {
      const event = object(raw, at);
      return {
        kind: oneOf(string(event, "kind", at), INBOX_EVENT_KINDS, `${at}.kind`),
        id: text(event, "id", at),
        at: dateString(event, "at", at),
        text: text(event, "text", at),
      };
    }),
    ...listContext(body, path),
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
  const reviewPath = `${path}.linkAsk.review`;
  const review = ask?.review === undefined ? null : object(ask.review, reviewPath);
  return {
    id: text(body, "id", path),
    itemId: text(body, "itemId", path),
    ...(body.undeliveredTo === undefined
      ? {}
      : { undeliveredTo: text(body, "undeliveredTo", path) }),
    title: string(body, "title", path),
    ...(body.askedAt === undefined ? {} : { askedAt: dateString(body, "askedAt", path) }),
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
            ...(review
              ? {
                  review: {
                    failedRounds: count(review, "failedRounds", reviewPath),
                    openFindings: count(review, "openFindings", reviewPath),
                  },
                }
              : {}),
          },
  };
}

export const NEEDS_INPUT_API_PATH = "/api/needs-input";

const NEEDS_INPUT_WAITS = ["question", "rounds", "closeout", "start", "risk"] as const;

export type NeedsInputResponse = z.infer<(typeof needsInputContract.responses)[200]>;

export function parseNeedsInputResponse(input: unknown) {
  return parsed(
    () => {
      const path = "needsInput";
      const body = object(input, path);
      const items = array(body, "items", path).map((entry, index) => {
        const at = `${path}.items[${index}]`;
        const item = object(entry, at);
        return {
          ...(item.undeliveredTo === undefined
            ? {}
            : { undeliveredTo: text(item, "undeliveredTo", at) }),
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

export type QuestionListResponse = z.infer<(typeof dashboardContracts.questions.responses)[200]>;

export type QuestionDetailResponse = z.infer<(typeof dashboardContracts.question.responses)[200]>;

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

export interface MergeQueueIssue extends Pick<StatusItem, "mergePhase" | "status"> {
  id: string;
  title: string;
  owner: string | null;
  ownerId?: string | null;
  project: { id: string; name: string } | null;
  pr: StatusPullRequest | null;
  branch?: string | null;
}

export type MergeQueueResponse = z.infer<(typeof dashboardContracts.mergeQueue.responses)[200]>;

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
    status: readStatus(body.status, `${path}.status`),
  };
}

export const APPROVALS_API_PATH = "/api/approvals";

export type ApprovalListResponse = z.infer<(typeof dashboardContracts.approvals.responses)[200]>;
export type ApprovalDetailResponse = z.infer<(typeof dashboardContracts.approval.responses)[200]>;
export type StatusApprovalRow = ApprovalListResponse["approvals"][number];
export type StatusApproval = ApprovalDetailResponse["approval"];

export function approvalPath(id: string): string {
  return `${APPROVALS_API_PATH}/${encodeURIComponent(id)}`;
}

function readApprovalRow(input: unknown, path: string): StatusApprovalRow {
  const body = object(input, path);
  return {
    questionId: text(body, "questionId", path),
    checkId: text(body, "checkId", path),
    question: text(body, "question", path),
    items: count(body, "items", path),
    round: positiveInteger(body, "round", path),
    askedAt: dateString(body, "askedAt", path),
    itemId: text(body, "itemId", path),
    title: text(body, "title", path),
    owner: nullableText(body, "owner", path),
    mayAnswer: boolean(body, "mayAnswer", path),
  };
}

export function parseApprovalListResponse(input: unknown) {
  return parsed(
    (): ApprovalListResponse => {
      const path = "approvals";
      const body = object(input, path);
      return {
        ...readResourceHead(body, path),
        approvals: array(body, "approvals", path).map((entry, index) =>
          readApprovalRow(entry, `${path}[${index}]`),
        ),
      };
    },
    "contract.parseApprovalListResponse",
    "Invalid approvals",
  );
}

export function parseApprovalDetailResponse(input: unknown) {
  return parsed(
    (): ApprovalDetailResponse => {
      const path = "approval";
      const body = object(input, path);
      const approval = object(body.approval, path);
      return {
        ...readResourceHead(body, path),
        approval: {
          ...readApprovalRow(approval, path),
          open: boolean(approval, "open", path),
          reviews: array(approval, "reviews", path).map((entry, index) =>
            readVisualReview(entry, `${path}.reviews[${index}]`),
          ),
          evidence: array(approval, "evidence", path).map((entry, index) =>
            readEvidence(entry, `${path}.evidence[${index}]`),
          ),
        },
      };
    },
    "contract.parseApprovalDetailResponse",
    "Invalid approval",
  );
}

export const EVIDENCE_RESOURCE_PATH = "/api/evidence";

export type EvidenceListResponse = z.infer<(typeof dashboardContracts.evidence.responses)[200]>;

export type EvidenceMetadataResponse = z.infer<
  (typeof dashboardContracts.evidenceMetadata.responses)[200]
>;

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
    ...(typeof body.approval === "string" ? { approval: body.approval } : {}),
  };
}

export const DEAD_DELIVERY_KINDS = ["outbox", "job"] as const;
export type DeadDeliveryKind = (typeof DEAD_DELIVERY_KINDS)[number];

export interface StatusDeadDelivery {
  itemId: string;
  kind: DeadDeliveryKind;
  target: string;
  name: string;
  attempts: number;
  lastError: string | null;
  at: string;
  retryable?: boolean;
}

export interface StatusPushOutage {
  repository: string;
  since: string;
  lastError: string;
  nextProbeAt: string;
  installationUrl: string | null;
}

/* Invariant: The tracker's own words about its webhooks. The overview shows them and decides nothing by them. */
export interface StatusTrackerAlert {
  id: string;
  label: string;
  text: string;
  fix: string | null;
  lastOkAt: string | null;
}

export const EVIDENCE_KINDS = ["video", "image", "report"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export interface StatusEvidenceUpload {
  id: string;
  state: EvidenceUploadState;
  url: string | null;
  error: string | null;
}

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
  verdict?: VerdictDecision;
  upload?: StatusEvidenceUpload;
  copyDeletedAt?: string;
}

export class DashboardContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DashboardContractError";
  }
}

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

function readTrackerAlert(input: unknown, path: string): StatusTrackerAlert {
  const body = object(input, path);
  return {
    id: text(body, "id", path),
    label: text(body, "label", path),
    text: text(body, "text", path),
    fix: nullableText(body, "fix", path),
    lastOkAt: body["lastOkAt"] === null ? null : dateString(body, "lastOkAt", path),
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
    ...(body.status === undefined ? {} : { status: readStatus(body.status, `${path}.status`) }),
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
    status: oneOf(string(body, "status", path), ISSUE_SPLIT_STATUSES, `${path}.status`),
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
    ...(body.status === undefined ? {} : { status: readStatus(body.status, `${path}.status`) }),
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

function readPersonMessage(input: unknown, path: string) {
  const body = object(input, path);
  return {
    name: text(body, "name", path),
    text: string(body, "text", path),
    queued: boolean(body, "queued", path),
  };
}

function readSessionTimeline(input: unknown, path: string): StatusSessionTimeline {
  const body = object(input, path);
  return {
    pawsOnly: boolean(body, "pawsOnly", path),
    ...(body.tracker === undefined ? {} : { tracker: text(body, "tracker", path) }),
    mirrorQuestions: boolean(body, "mirrorQuestions", path),
    messageItemId: optionalText(body, "messageItemId"),
    startFresh: optionalBoolean(body, "startFresh"),
    activities: array(body, "activities", path).map((entry, index) => {
      const at = `${path}.activities.${index}`;
      const activity = object(entry, at);
      return {
        kind: oneOf(string(activity, "kind", at), SESSION_ACTIVITY_KINDS, `${at}.kind`),
        ...(optionalBoolean(activity, "personMessage") ? { personMessage: true } : {}),
        ...(activity.message === undefined
          ? {}
          : { message: readPersonMessage(activity.message, `${at}.message`) }),
        body: string(activity, "body", at),
        at: dateString(activity, "at", at),
      };
    }),
    questions: array(body, "questions", path).map((entry, index) => {
      const at = `${path}.questions.${index}`;
      const question = object(entry, at);
      return {
        ...(question.undeliveredTo === undefined
          ? {}
          : { undeliveredTo: text(question, "undeliveredTo", at) }),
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
    ...(body.upload === undefined ? {} : { upload: readUpload(body.upload, `${path}.upload`) }),
    ...(body.copyDeletedAt === undefined
      ? {}
      : { copyDeletedAt: dateString(body, "copyDeletedAt", path) }),
  };
}

function readUpload(input: unknown, path: string): StatusEvidenceUpload {
  const body = object(input, path);
  return {
    id: text(body, "id", path),
    state: oneOf(string(body, "state", path), EVIDENCE_UPLOAD_STATES, `${path}.state`),
    url: optionalText(body, "url"),
    error: optionalText(body, "error"),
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
    status: readStatus(body.status, `${path}.status`),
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
    ...(body.source === undefined ? {} : { source: readItemSource(body.source, `${path}.source`) }),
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
    ...(body.flow === undefined ? {} : { flow: readFlow(body.flow, `${path}.flow`) }),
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

function readStatusLine(body: Record<string, unknown>, path: string) {
  const named = <T>(key: string, read: (entry: Record<string, unknown>, at: string) => T) =>
    body[key] === null ? null : read(object(body[key], `${path}.${key}`), `${path}.${key}`);
  return {
    means: oneOf(string(body, "means", path), MEANINGS, `${path}.means`),
    code: text(body, "code", path),
    line: text(body, "line", path),
    facts: Object.fromEntries(
      Object.entries(object(body.facts, `${path}.facts`)).map(([key, value]) => {
        if (typeof value === "number" || typeof value === "string") return [key, value];
        throw new DashboardContractError(`${path}.facts.${key} must be a number or a string`);
      }),
    ),
    who: named("who", (who, at) => ({
      kind: oneOf(string(who, "kind", at), STATUS_WHO, `${at}.kind`),
      name: nullableText(who, "name", at),
    })),
    act: named("act", (act, at) => ({
      ...{ kind: text(act, "kind", at), label: text(act, "label", at) },
      href: text(act, "href", at),
    })),
    since: nullableDate(body, "since", path),
    until: nullableDate(body, "until", path),
    lastSignalAt: nullableDate(body, "lastSignalAt", path),
  };
}

function readStatus(input: unknown, path: string): WorkStatus {
  const body = object(input, path);
  const step = body.step === null ? null : object(body.step, `${path}.step`);
  return {
    ...readStatusLine(body, path),
    outcome:
      body.outcome === null
        ? null
        : oneOf(string(body, "outcome", path), STATUS_OUTCOMES, `${path}.outcome`),
    step: step && {
      run: nullableText(step, "run", `${path}.step`),
      id: text(step, "id", `${path}.step`),
      title: text(step, "title", `${path}.step`),
      plugin: nullableText(step, "plugin", `${path}.step`),
    },
    silent: count(body, "silent", path),
  };
}

function readStatusParts(input: unknown, path: string): WorkStatusParts {
  const body = object(input, path);
  const most = (entry: Record<string, unknown>, at: string) =>
    entry.most === null ? null : count(entry, "most", at);
  return {
    detail: nullableText(body, "detail", path),
    steps: array(body, "steps", path).map((entry, index) => {
      const at = `${path}.steps[${index}]`;
      const step = object(entry, at);
      const tries = step.tries === null ? null : object(step.tries, `${at}.tries`);
      return {
        ...readStatusLine(step, at),
        ...{ id: text(step, "id", at), title: text(step, "title", at) },
        ...{ plugin: nullableText(step, "plugin", at), optional: boolean(step, "optional", at) },
        ...{ again: boolean(step, "again", at), asks: boolean(step, "asks", at) },
        silent: boolean(step, "silent", at),
        tries: tries && {
          round: count(tries, "round", `${at}.tries`),
          most: most(tries, `${at}.tries`),
        },
      };
    }),
    rounds: array(body, "rounds", path).map((entry, index) => {
      const at = `${path}.rounds[${index}]`;
      const round = object(entry, at);
      return {
        cause: oneOf(string(round, "cause", at), ROUND_CAUSES, `${at}.cause`),
        ...{ round: count(round, "round", at), most: most(round, at) },
        outcome:
          round.outcome === null
            ? null
            : oneOf(string(round, "outcome", at), ROUND_OUTCOMES, `${at}.outcome`),
      };
    }),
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

function readItemSource(input: unknown, path: string): StatusItemSource {
  const body = object(input, path);
  return { label: text(body, "label", path), url: nullableText(body, "url", path) };
}

function readItemSession(input: unknown, path: string): StatusItemSession {
  const body = object(input, path);
  return {
    id: text(body, "id", path),
    url: nullableText(body, "url", path),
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
            };
          }),
        }),
    ...(body.approval === undefined
      ? {}
      : { approval: readApproval(body.approval, `${path}.approval`) }),
  };
}

function readApproval(input: unknown, path: string): NonNullable<StatusVisualReview["approval"]> {
  const body = object(input, path);
  return {
    question: text(body, "question", path),
    draw: boolean(body, "draw", path),
    ...(body.files === undefined ? {} : { files: stringArray(body, "files", path) }),
    items: array(body, "items", path).map((entry, at): StatusApprovalItem => {
      const where = `${path}.items[${at}]`;
      const item = object(entry, where);
      const kind = oneOf(string(item, "kind", where), APPROVAL_ITEM_KINDS, `${where}.kind`);
      const title = text(item, "title", where);
      if (kind === "text") return { kind, title, text: string(item, "text", where) };
      if (kind === "preview")
        return {
          kind,
          title,
          ...(item.url === undefined ? {} : { url: text(item, "url", where) }),
        };
      if (kind !== "compare") return { kind, title, evidenceId: text(item, "evidenceId", where) };
      return {
        kind,
        title,
        before: text(item, "before", where),
        after: text(item, "after", where),
        ...(item.difference === undefined ? {} : { difference: text(item, "difference", where) }),
      };
    }),
  };
}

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
    ...(body.checks === undefined ? {} : { checks: text(body, "checks", path) }),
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
    ...(body.undeliveredTo === undefined
      ? {}
      : { undeliveredTo: text(body, "undeliveredTo", path) }),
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
  // Invariant: A spend ask and a question asked before the first commit have no head.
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
        ...(typeof round.lines === "number"
          ? { lines: count(round, "lines", `${path}.rounds[${index}]`) }
          : {}),
        ...(typeof round.files === "number"
          ? { files: count(round, "files", `${path}.rounds[${index}]`) }
          : {}),
      };
    }),
    open: array(body, "open", path).map((entry, index) => {
      const finding = object(entry, `${path}.open[${index}]`);
      const at = `${path}.open[${index}]`;
      return {
        severity: text(finding, "severity", at),
        location: text(finding, "location", at),
        bugClass: text(finding, "bugClass", at),
        ...(typeof finding.sentence === "string" ? { sentence: finding.sentence } : {}),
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
    ...(body.issueMatch === undefined
      ? {}
      : { issueMatch: readMatch(body.issueMatch, path + ".issueMatch") }),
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

function readMatch(input: unknown, path: string): StatusIssueMatch {
  const body = object(input, path);
  return {
    itemId: text(body, "itemId", path),
    review: text(body, "review", path),
    points: array(body, "points", path).map((entry) => {
      const p = object(entry, path);
      const choice = p.choice === undefined ? undefined : object(p.choice, path);
      return {
        id: text(p, "id", path),
        text: string(p, "text", path),
        verdict: oneOf(
          string(p, "verdict", path),
          ["met", "missing", "settled", "unclear", "not_checked"] as const,
          path,
        ),
        reason: string(p, "reason", path),
        ...(p.proof !== undefined ? { proof: string(p, "proof", path) } : {}),
        ...(choice
          ? {
              choice: {
                decision: oneOf(
                  string(choice, "decision", path),
                  ["counts_as_met", "not_needed"] as const,
                  path,
                ),
                by: string(choice, "by", path),
                at: string(choice, "at", path),
              },
            }
          : {}),
      };
    }),
    notAskedFor: array(body, "notAskedFor", path).map((entry) => {
      const p = object(entry, path);
      return { location: string(p, "location", path), what: string(p, "what", path) };
    }),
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
    ...(body.wait === undefined ? {} : { wait: readMergeWait(body.wait, `${path}.wait`) }),
    ...(body.waiting === undefined
      ? {}
      : { waiting: { kind: "pr_ci", ...readCiWait(object(body.waiting, path), path) } }),
    ...(body.after === undefined ? {} : { after: readMergeAfter(body.after, `${path}.after`) }),
  };
}

function readMergeWait(input: unknown, path: string): StatusMergeWait {
  const fact = object(input, path);
  const { code } = fact;
  if (code === "disk_full" || code === "runner_slot") return { code };
  const wait = mergeWaitFact({ fact });
  if (!wait) throw new DashboardContractError(`${path}.code is unknown`);
  return wait;
}

function readMergeAfter(input: unknown, path: string): { itemId: string; files: string[] } {
  const body = object(input, path);
  return { itemId: text(body, "itemId", path), files: stringArray(body, "files", path) };
}

function readMergeSettings(input: unknown, path: string): StatusMergeSettings {
  if (input === undefined) return { order: "queue", mainMoved: "ci", rule: null };
  const body = object(input, path);
  return {
    order: oneOf(string(body, "order", path), MERGE_ORDERS, `${path}.order`),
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
    ...optional("mergeUrl"),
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
