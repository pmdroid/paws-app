import { mergeWaitsSteps, type WaitRecord } from "../../../db";
import { searchControlSteps, agentLabel, isAgentId, livePreviewSteps } from "../../../db";
import {
  issueVmProviderLabel,
  itemIssueVmAttemptsSteps,
  itemIssueVmStatusSteps,
} from "../../../issue-vm";
import { effectiveItemLimits } from "../../../config";
import { itemFlowSteps } from "../../../issue-flows";
import { readIssueTimeCost } from "./time-cost-reads";
import { issueCheckLogPath } from "../contract";
import { journalCaught } from "../journal";

import { join } from "node:path";
import type {
  CiRerun,
  ItemActivityFacts,
  Job,
  Q,
  StoredLinearTurn,
  UsagePause,
  StoredRun,
  ItemHold,
  OpenQuestionRecord,
  OutboxRow,
  MergeQueuePosition,
  QueuePosition,
  TaskMergeSettings,
  VisualReviewRecord,
  WorkItemEventRow,
  WorkItemFact,
  WorkItemRecord,
  Steps,
} from "../../../db";
import {
  readSettingSectionsSteps,
  archiveEligibleItemIdsSteps,
  commentsWaitingLineSteps,
  getLinearConversationSourcesSteps,
  itemActivityFactsForItemsSteps,
  latestCandidateRisksSteps,
  latestRiskFixesSteps,
  itemSource,
  listBlockedConversationsSteps,
  listCiRerunsForItemsSteps,
  listMcpWorkOriginViewsSteps,
  listConfirmedMergeShasSteps,
  listEvidenceForItemsSteps,
  listEvidenceUploadsSteps,
  listRunsForItemsSteps,
  listLinearTurnsForItemsSteps,
  listTaskBlockersOfSteps,
  listVisualReviewMarksForQuestionsSteps,
  listVisualReviewsForItemsSteps,
  latestPreviewSteps,
  sourcelessItemDeciderSteps,
  visualReviewAsksSteps,
  listWorkItemEventRowsForItemsSteps,
  runnerWorkActiveForRunsSteps,
  runRunnerNamesSteps,
  runProfilesSteps,
  usagePausesSteps,
  quotaCheckedAtSteps,
  getCandidateRiskSteps,
  getCloseoutRecoverySteps,
  getConfirmedRemoteMergeSteps,
  latestCandidatePathsSteps,
  getEvidenceSteps,
  getLinkAskSteps,
  getLinkAsksSteps,
  getRiskFixSteps,
  getRunSteps,
  listTaskMergeSettingsSteps,
  itemRepositoryNamesSteps,
  listWorkItemRepositoriesSteps,
  listConfirmedRemoteMergesSteps,
  mergeCallInFlightSteps,
  getWorkItemSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  latestCandidateRiskSteps,
  listCiRoundsForItemsSteps,
  listItemCiRunsSteps,
  listAgentCloseout,
  listCloseoutBypassChecksSteps,
  latestCloseoutDecisionsSteps,
  listCloseoutProgressSteps,
  listCloseoutRoundsSteps,
  listDashboardOutboxSteps,
  listDeadDeliveriesForItemsSteps,
  listItemHoldsSteps,
  listJobsForItemsSteps,
  listJobsSteps,
  listLastWorkItemEventTimesSteps,
  listMergeQueuesSteps,
  listOpenQuestionsSteps,
  listOutboxForKeysSteps,
  listPullRequestTitlesSteps,
  listPushOutagesSteps,
  listQueuePositions,
  listRunsSteps,
  listTaskBlocksSteps,
  listUntrustedFeedbackSteps,
  workStartSteps,
  workItemParentSteps,
  listWorkItemFactsSteps,
  listWorkItemsByStatesSteps,
  listItemBlockerNodesSteps,
  listDependencyBlockerItemsSteps,
  managedRelationsSteps,
  openQuestionKindsSteps,
  questionDeliverySteps,
  runnerCapacityWait,
  sessionRepositoriesAllowedSteps,
  type Db,
  type CloseoutProgressRecord,
  type CloseoutProgressState,
  type CloseoutRound,
  type CloseoutStepRecord,
  closeoutSelectedFileCount,
  type CloseoutOutputPointer,
  type LinkAsk,
  type LinkAskSpend,
  LINK_ASK_DECISIONS,
  itemVisibleWith,
  itemWorkRunsSteps,
  itemCommandsSteps,
  type ItemCommand,
  isNativeWorkItem,
} from "../../../db";
import { withCheckActivity, withReviewRuns, type CheckActivityReaders } from "./check-activity";
import { followUpsFor } from "./follow-ups";
import { sessionTimelineSteps } from "./session";
import { splitFor, splitParentFor } from "./issue-split";
import { pullFactsFor, pullState, withPullFacts } from "./pull-facts";
import {
  hostAddress,
  checkCounts,
  hostDiskFullReason,
  mergeWaitFact,
  isTerminalWorkItemState,
  JOB_KIND,
  readHostAddress,
  riskCarryOverReason,
  repositoryIdOf,
  VERIFY_STAGE_PREFIX,
  type ApprovalItem,
} from "../../../core";
import { mediaKind } from "../../../evidence";
import { linkAnswererId } from "../../../questions";
import { redactCloseoutText } from "../../../runner-transcripts";
import { doingOf } from "./doing";
import { currentPhasesFor } from "./phases";
import { readOverview } from "./overview";
import { issueMatchFor, itemReviews } from "./reviews";
import { readRulecheckReport, withRulecheckCheck } from "./rulecheck";
import { isRuleStep, skippedRules, withRuleDetail } from "./rules";
import { mergedTimes, stateTotals, toStateTimes, type StateTotals } from "./state-times";
import {
  isBlockerSatisfied,
  issueListItem,
  type StatusDeadDelivery,
  type ActivityKind,
  type CheckKind,
  type DoingPhase,
  type StatusCurrentPhase,
  type CheckState,
  type ApprovalDetailResponse,
  type ApprovalListResponse,
  type StatusApprovalItem,
  type StatusApprovalRow,
  type EvidenceListResponse,
  type EvidenceMetadataResponse,
  type IssueDetailResponse,
  type StatusAgentCheck,
  type IssueListResponse,
  type QuestionCard,
  type QuestionDetailResponse,
  type QuestionListResponse,
  type ItemState,
  type MergeQueueIssue,
  type MergeQueueResponse,
  type OverviewResponse,
  type RunState,
  type StatusActivity,
  CI_CHECK_STATES,
  type StatusCiWait,
  type StatusCiRound,
  type StatusCheck,
  type StatusCloseoutAttempt,
  type StatusEvidence,
  type StatusGitHubQueue,
  type StatusHeld,
  type StatusItem,
  type StatusItemRisk,
  type StatusItemEvent,
  type StatusMergedTimes,
  type StatusStageTimes,
  type StatusTimeCost,
  type StatusStateTimes,
  type StatusMergeQueue,
  type StatusMergeEntry,
  type StatusMergeWait,
  type StatusUsagePause,
  type StatusMergeOutcome,
  type StatusMergeSettings,
  type StatusProject,
  type StatusPullRequest,
  type StatusQuestion,
  type StatusSpendAsk,
  type LinkAskDecisionName,
  type StatusSplit,
  type StatusSplitParent,
  type StatusRun,
  type StatusRunRoute,
  type StatusSource,
  type StatusTrackerAlert,
  type StatusPushOutage,
  type StatusVerdict,
  type OverviewIssue,
  type StatusVisualReview,
  type StatusRiskCarryOver,
  type StatusWorkRelations,
  type VerdictDecision,
} from "../contract";

export const WORK_ITEM_STATES = [
  "planning",
  "proposed",
  "queued",
  "running",
  "paused",
  "awaiting_input",
  "recovering",
  "verifying",
  "failed",
  "merge_queue",
  "manual",
  "merged",
  "completed",
  "cancelled",
] as const;

const MERGE_QUEUE = JOB_KIND.merge;
const RESUME_QUEUE = "run.resume";
const REVERIFY_QUEUE = "run.reverify";
const SLOT_WAIT_DETAIL = "Waiting for a runner slot (next in line).";
const DAY_MS = 24 * 60 * 60 * 1000;
const BACK_WITH_AGENT_STATES = new Set<string>([
  "queued",
  "running",
  "paused",
  "awaiting_input",
  "recovering",
  "verifying",
]);
const MAX_CLOSEOUT_ATTEMPTS = 3;

const MERGE_STEPS = ["Rebase onto main", "Re-run Closeout", "Squash merge"] as const;

export type LiveStatusOptions = {
  riskApproval?: (itemId: string) => Promise<{ head: string; detail: string } | null>;
  sessionIds?: readonly string[];
  viewerId?: string;
  viewer?: { workspaceId: string; userId: string; admin?: boolean };
  now?: () => Date;
  pawsHome?: string;
  project?: {
    name?: string;
    team?: string;
    repo?: string;
    workspace?: string | null;
  };
  env?: NodeJS.ProcessEnv;
  closeoutOutput?: CloseoutOutputReader;
  checkActivity?: CheckActivityReaders;
  trackerAlerts?: (workspaceId: string) => Promise<readonly TrackerAlert[]>;
};

type TrackerAlert = Omit<StatusTrackerAlert, "lastOkAt"> & { lastOkAt: number | null };

export type CloseoutOutputReader = <
  T extends { stdout: string; stderr: string; output?: CloseoutOutputPointer | null },
>(
  record: T,
) => Promise<T>;

export function createLiveStatusProvider(
  store: Db,
  options: LiveStatusOptions = {},
): {
  checkLog(request: CheckLogRequest): Promise<CheckOutput | null>;
  issues(): Promise<IssueListResponse>;
  issue(id: string): Promise<IssueDetailResponse | null>;
  overview(): Promise<OverviewResponse>;
  mergeQueue(): Promise<MergeQueueResponse>;
  questions(): Promise<QuestionListResponse>;
  question(id: string): Promise<QuestionDetailResponse | null>;
  approvals(): Promise<ApprovalListResponse>;
  approval(id: string): Promise<ApprovalDetailResponse | null>;
  evidence(): Promise<EvidenceListResponse>;
  evidenceMetadata(id: string): Promise<EvidenceMetadataResponse | null>;
} {
  return {
    overview() {
      return readOverview(store, options);
    },
    mergeQueue() {
      return readMergeQueue(store, options);
    },
    questions() {
      return readQuestionList(store, options);
    },
    async question(id) {
      const list = await readQuestionList(store, options, id);
      const question = list.questions.find((entry) => entry.id === id);
      return question === undefined
        ? null
        : { source: list.source, generatedAt: list.generatedAt, question };
    },
    approvals() {
      return readApprovals(store, options);
    },
    approval(id) {
      return readApproval(store, id, options);
    },
    evidence() {
      return readEvidenceList(store, options);
    },
    evidenceMetadata(id) {
      return readEvidenceMetadata(store, id, options);
    },
    issues() {
      return readIssueList(store, options);
    },
    async issue(id) {
      const detail = await readItemDetail(store, id, options);
      return detail === null ? null : toIssueDetail(detail);
    },
    checkLog(request) {
      return readCheckLog(store, request, options);
    },
  };
}

export interface CheckLogRequest {
  ci?: boolean;
  itemId: string;
  attempt: number;
  checkId: string;
}

export interface CheckOutput {
  findings?: string;
  detail?: string;
  stdout: string;
  stderr: string;
}

export const STATUS_RECENT_MS = 24 * 60 * 60 * 1000;
export const STATUS_RECENT_LIMIT = 50;

type IssueScope = {
  source: StatusSource;
  generatedAt: string;
  project: StatusProject;
  items: StatusItem[];
  runs: StatusRun[];
  questions: StatusQuestion[];
  verdicts: StatusVerdict[];
  mergeQueue: StatusMergeEntry[];
  mergeHistory?: StatusMergeOutcome[];
  evidence: StatusEvidence[];
  ciRounds: StatusCiRound[];
  dead: StatusDeadDelivery[];
};

const UNTRUSTED_FEEDBACK_SHOWN = 20;
const UNTRUSTED_FEEDBACK_BODY_SHOWN = 1_000;

type ItemDetail = IssueScope &
  Pick<
    IssueDetailResponse,
    | "followUps"
    | "filedFrom"
    | "ciRuns"
    | "preview"
    | "issueVm"
    | "issueVmAttempts"
    | "untrustedFeedback"
    | "session"
    | "timeCost"
    | "workspaceLimits"
    | "split"
    | "splitParent"
    | "request"
  > & {
    id: string;
    issue: StatusItem;
    agentChecks: StatusAgentCheck[];
    costItemId: string;
    blocks: string[];
    risk: StatusItemRisk | null;
  };

async function readIssueList(store: Db, options: LiveStatusOptions): Promise<IssueListResponse> {
  const { scope, records } = await readIssueScope(store, options);
  const native = records.filter(isNativeWorkItem);
  const ids = native.map((item) => item.id);
  const repositories = await store.run((q) => itemRepositoryNamesSteps(q, ids));
  const states = new Map(native.map((item) => [item.id, item.state]));
  return {
    source: scope.source,
    generatedAt: scope.generatedAt,
    project: scope.project,
    issues: scope.items.map((item) => {
      const row = issueListItem(item);
      const id = item.workItemId;
      if (!id || !states.has(id)) return row;
      const state = states.get(id);
      const repository = repositories.get(id);
      return {
        ...row,
        ...(repository ? { repository } : {}),
        ...(item.owner ? { owner: item.owner } : {}),
        ...(state === "paused" || state === "failed" ? { workState: state } : {}),
      };
    }),
  };
}

async function readQuestionList(
  store: Db,
  options: LiveStatusOptions,
  only?: string,
): Promise<QuestionListResponse> {
  const now = options.now?.() ?? new Date();
  const generatedAt = now.toISOString();
  const { visible, facts } = await visibleRecordsWithFacts(store, options);
  const openQuestions = await store.run(listOpenQuestionsSteps);
  const asked = new Set(openQuestions.map((question) => question.itemId));
  const records = (await listedRecords(store, visible, facts, now.getTime())).filter((record) =>
    asked.has(record.id),
  );
  if (records.length === 0) return { source: "live", generatedAt, questions: [] };
  const relevant = new Set(records.map((record) => record.id));
  const stored = new Map<string, StoredRun[]>();
  for (const run of await store.run((q) => listRunsSteps(q)))
    if (relevant.has(run.itemId)) stored.set(run.itemId, [...(stored.get(run.itemId) ?? []), run]);
  const runIdOf = (runId: string | null) => {
    if (runId === null) return null;
    for (const group of stored.values())
      if (group.some((run) => run.id === runId)) return group[0]!.id;
    return null;
  };
  const issues = new Map<string, QuestionCard["issue"]>();
  for (const record of records) {
    const id = publicId(record);
    if (issues.has(id)) continue;
    const group = stored.get(record.id);
    const current =
      group === undefined || runIdOf(record.currentRunId) === null
        ? undefined
        : (group.find((run) => run.id === record.currentRunId) ?? group.at(-1));
    issues.set(id, {
      id,
      title: textOr(record.title, id),
      agent: current === undefined ? "Paws" : agentName(store, current.agent),
    });
  }
  return {
    source: "live",
    generatedAt,
    questions: (await questionsFor(store, records, runIdOf, openQuestions, only)).map(
      (question) => ({
        ...question,
        issue: issues.get(question.itemId)!,
      }),
    ),
  };
}

function spendAsk(spend: LinkAskSpend): StatusSpendAsk {
  const { spentUsd, budgetUsd, stepUsd, runs, diff, turns } = spend;
  const split = !!spend.split && LINK_ASK_DECISIONS.spend.includes("split");
  return {
    ...{ spentUsd, budgetUsd, stepUsd, runs, ...(diff ? { diff } : {}), split },
    ...(turns ? { turns: { count: turns.count, limit: turns.limit, step: turns.step } } : {}),
    ...(spend.underBudget ? { underBudget: true } : {}),
  };
}

function linkAskDecisions(ask: LinkAsk): LinkAskDecisionName[] {
  const split =
    ask.kind === "rounds" ? !!ask.rounds?.split : ask.kind === "spend" ? !!ask.spend?.split : true;
  return LINK_ASK_DECISIONS[ask.kind].filter((decision) => decision !== "split" || split);
}

export function emptyQuestionList(): QuestionListResponse {
  return { source: "live", generatedAt: new Date().toISOString(), questions: [] };
}

async function readMergeQueue(store: Db, options: LiveStatusOptions): Promise<MergeQueueResponse> {
  const now = options.now?.() ?? new Date();
  const generatedAt = now.toISOString();
  const { visible, facts } = await visibleRecordsWithFacts(store, options);
  const records = await listedRecords(store, visible, facts, now.getTime(), undefined, {
    includeArchived: true,
  });
  const rows = records.length ? await listedOutbox(store, options, records, []) : [];
  const ids = records.map((record) => record.id);
  const pulls = ids.length
    ? await store.run(function* (q) {
        return {
          titles: yield* listPullRequestTitlesSteps(q, ids),
          merges: yield* listConfirmedRemoteMergesSteps(q, ids),
        };
      })
    : { titles: new Map<string, string>(), merges: new Map() };
  const issues = records.map((record): MergeQueueIssue => {
    const pr = pullRequest(record, rows, options.project?.repo);
    const title = pulls.titles.get(record.id)?.trim();
    return {
      id: publicId(record),
      title: textOr(record.title, publicId(record)),
      owner: ownerName(facts.get(record.id)),
      ownerId: facts.get(record.id)?.ownerId ?? null,
      project: itemProject(facts.get(record.id)),
      pr: pr && {
        ...pr,
        ...(title ? { title } : {}),
        state: pullState(record, pulls.merges.has(record.id)),
      },
      branch: record.branchName.trim() ? record.branchName : null,
    };
  });
  const merge = records.length
    ? await mergeQueueFor(store, {
        records: visible,
        items: issues,
        jobs: await store.run(listJobsSteps),
        queues: await store.run((q) => listMergeQueuesSteps(q)),
        generatedAt,
        now: now.getTime(),
        repo: options.project?.repo,
      })
    : { mergeQueue: [], mergeHistory: [], mergeStatuses: new Map<string, MergeStatus>() };
  const listed = new Set(issues.map((issue) => issue.id));
  const entries = merge.mergeQueue.filter((entry) => listed.has(entry.itemId));
  const history = (merge.mergeHistory ?? []).filter((entry) => listed.has(entry.itemId));
  const shown = new Set([...entries, ...history].map((entry) => entry.itemId));
  const phases = await currentPhasesFor(
    store,
    records.filter((record) => shown.has(publicId(record))),
    options.sessionIds,
    now.getTime(),
  );
  return {
    source: "live",
    generatedAt,
    project: projectOf(visible, options.project),
    entries,
    history,
    issues: issues
      .map((issue, index) => {
        const currentPhase = phases.get(records[index]!.id);
        return {
          ...issue,
          mergePhase: merge.mergeStatuses.get(records[index]!.id)?.mergePhase,
          ...(currentPhase ? { currentPhase } : {}),
        };
      })
      .filter((issue) => shown.has(issue.id)),
    pushOutages: (await readPushOutages(store, options)).pushOutages ?? [],
  };
}

function visibleTo(options: LiveStatusOptions, record: WorkItemRecord): boolean {
  return options.sessionIds === undefined || itemVisibleWith(record, options.sessionIds);
}

async function readEvidenceList(
  store: Db,
  options: LiveStatusOptions,
): Promise<EvidenceListResponse> {
  const now = options.now?.() ?? new Date();
  const { visible, facts } = await visibleRecordsWithFacts(store, options);
  const records = await listedRecords(store, visible, facts, now.getTime(), undefined, {
    includeArchived: true,
  });
  return {
    source: "live",
    generatedAt: now.toISOString(),
    project: projectOf(records, options.project),
    evidence: await evidenceFor(store, records, true),
  };
}

async function readEvidenceMetadata(
  store: Db,
  id: string,
  options: LiveStatusOptions,
): Promise<EvidenceMetadataResponse | null> {
  const stored = await store.run((q) => getEvidenceSteps(q, id));
  const owner = stored === null ? null : await store.run((q) => getWorkItemSteps(q, stored.itemId));
  if (owner === null || !visibleTo(options, owner)) return null;
  const issue = publicId(owner);
  const records = (
    await store.run((q) => listWorkItemsByStatesSteps(q, WORK_ITEM_STATES, options.sessionIds))
  ).filter((record) => publicId(record) === issue && visibleTo(options, record));
  const related = await evidenceFor(store, records, true);
  const evidence = related.find((entry) => entry.id === id);
  if (evidence === undefined) return null;
  return {
    source: "live",
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
    project: projectOf(records, options.project),
    evidence,
    related,
  };
}

async function readApprovalAsks(store: Db, options: LiveStatusOptions, questionId?: string) {
  const now = options.now?.() ?? new Date();
  const { viewer } = options;
  const { trail, records, asks } = await store.run(function* (q) {
    const found = new Map<string, WorkItemRecord>();
    const rows = yield* visualReviewAsksSteps(q, questionId);
    for (const id of new Set(rows.map((row) => row.itemId))) {
      const record = yield* getWorkItemSteps(q, id);
      if (record !== null && visibleTo(options, record)) found.set(id, record);
    }
    const member = viewer
      ? yield* workspaceMemberSteps(q, viewer.workspaceId, viewer.userId)
      : null;
    const mayAnswer = new Map<string, boolean>();
    for (const row of rows) {
      const record = found.get(row.itemId);
      if (!record || !viewer || !workspaceMemberUsable(member)) continue;
      const allowed =
        record.issue === null
          ? yield* sourcelessItemDeciderSteps(q, { ...viewer, itemId: record.id })
          : member.role === "admin" || row.answerers.includes(linkAnswererId(member));
      mayAnswer.set(row.questionId, allowed && row.open && record.state !== "paused");
    }
    return {
      trail: yield* reviewTrailSteps(q, [...found.keys()], now.getTime()),
      records: found,
      asks: rows
        .filter((row) => found.has(row.itemId))
        .map((row) => ({ ...row, mayAnswer: mayAnswer.get(row.questionId) ?? false })),
    };
  });
  const facts = new Map(
    (await store.run((q) => listWorkItemFactsSteps(q, [...records.keys()]))).map((fact) => [
      fact.itemId,
      fact,
    ]),
  );
  const requests = asks.flatMap((ask) => {
    const record = records.get(ask.itemId)!;
    const { visualReviews: reviews = [] } = visualReviewsOf(trail, record);
    const review = reviews.find((entry) => entry.questionId === ask.questionId);
    const ended = record.cancelRequested || isTerminalWorkItemState(record.state);
    if (review === undefined || (ended && questionId === undefined)) return [];
    const row: StatusApprovalRow = {
      questionId: ask.questionId,
      checkId: review.checkId,
      question: review.approval?.question ?? ask.title,
      items: review.approval?.items.length ?? review.evidenceIds.length,
      round: review.round,
      askedAt: review.askedAt,
      itemId: publicId(record),
      title: record.title?.trim() || publicId(record),
      owner: ownerName(facts.get(record.id)),
      mayAnswer: ask.mayAnswer && !ended,
    };
    return [{ row, record, reviews, open: ask.open && !ended }];
  });
  const head = {
    source: "live" as const,
    generatedAt: now.toISOString(),
    project: projectOf([...records.values()], options.project),
  };
  return { head, requests };
}

async function readApprovals(store: Db, options: LiveStatusOptions): Promise<ApprovalListResponse> {
  const { head, requests } = await readApprovalAsks(store, options);
  return { ...head, approvals: requests.map((request) => request.row) };
}

async function readApproval(
  store: Db,
  id: string,
  options: LiveStatusOptions,
): Promise<ApprovalDetailResponse | null> {
  const { head, requests } = await readApprovalAsks(store, options, id);
  const request = requests[0];
  if (request === undefined) return null;
  const reviews = request.reviews.filter((review) => review.checkId === request.row.checkId);
  const shown = new Set(reviews.flatMap((review) => review.evidenceIds));
  const evidence = await evidenceFor(store, [request.record]);
  return {
    ...head,
    approval: {
      ...request.row,
      open: request.open,
      reviews,
      evidence: evidence.filter((entry) => shown.has(entry.id)),
    },
  };
}

export function emptyApprovals(): ApprovalListResponse {
  return {
    source: "live",
    generatedAt: new Date().toISOString(),
    project: projectOf([], undefined),
    approvals: [],
  };
}

export function emptyEvidenceList(): EvidenceListResponse {
  return {
    source: "live",
    generatedAt: new Date().toISOString(),
    project: projectOf([], undefined),
    evidence: [],
  };
}

function toIssueDetail(detail: ItemDetail): IssueDetailResponse {
  return {
    source: detail.source,
    generatedAt: detail.generatedAt,
    project: detail.project,
    issue: detail.issue,
    costItemId: detail.costItemId,
    ...(detail.preview ? { preview: detail.preview } : {}),
    ...(detail.issueVm === undefined ? {} : { issueVm: detail.issueVm }),
    ...(detail.issueVmAttempts?.length ? { issueVmAttempts: detail.issueVmAttempts } : {}),
    earlierSessions: detail.items.filter((item) => item !== detail.issue),
    blocks: detail.blocks,
    risk: detail.risk,
    runs: detail.runs,
    questions: detail.questions,
    verdicts: detail.verdicts,
    agentChecks: detail.agentChecks,
    evidence: detail.evidence,
    ciRounds: detail.ciRounds,
    ciRuns: detail.ciRuns,
    mergeQueue: detail.mergeQueue,
    mergeHistory: detail.mergeHistory ?? [],
    dead: detail.dead ?? [],
    followUps: detail.followUps,
    ...(detail.filedFrom === undefined ? {} : { filedFrom: detail.filedFrom }),
    ...(detail.untrustedFeedback?.length ? { untrustedFeedback: detail.untrustedFeedback } : {}),
    ...(detail.session === undefined ? {} : { session: detail.session }),
    ...(detail.workspaceLimits ? { workspaceLimits: detail.workspaceLimits } : {}),
    ...(detail.timeCost === undefined ? {} : { timeCost: detail.timeCost }),
    ...(detail.split === undefined ? {} : { split: detail.split }),
    ...(detail.splitParent === undefined ? {} : { splitParent: detail.splitParent }),
    ...(detail.request === undefined ? {} : { request: detail.request }),
  };
}

function requestOf(record: WorkItemRecord): Pick<ItemDetail, "request"> {
  const issue = record.brief?.issue;
  const description = issue?.description?.trim() || null;
  const acceptanceCriteria = issue?.acceptanceCriteria?.trim() || null;
  return description || acceptanceCriteria ? { request: { description, acceptanceCriteria } } : {};
}

export type ListedRecordsOptions = {
  includeArchived?: boolean;
  allNativeFinished?: boolean;
};

/* Invariant: The items `/api/issues` lists, in `visible` order: every open item, finished native items until archived, and the `STATUS_RECENT_LIMIT` most recent other finished items within `STATUS_RECENT_MS`. `allNativeFinished: false` treats finished native items like any other finished item. */
export async function listedRecords(
  store: Db,
  visible: readonly WorkItemRecord[],
  facts: ReadonlyMap<string, WorkItemFact>,
  nowMs: number,
  changed: ReadonlyMap<string, number> | undefined = undefined,
  options: ListedRecordsOptions = {},
): Promise<WorkItemRecord[]> {
  const { includeArchived = false, allNativeFinished = true } = options;
  changed ??= await store.run(listLastWorkItemEventTimesSteps);
  const recent = new Set(
    visible
      .filter(
        (record) =>
          record.archivedAt === null &&
          isTerminalWorkItemState(record.state) &&
          (!allNativeFinished || !isNativeWorkItem(record)),
      )
      .map((record) => ({
        record,
        at: changed.get(record.id) ?? facts.get(record.id)?.createdAt ?? 0,
      }))
      .filter(({ at }) => nowMs - at <= STATUS_RECENT_MS)
      .sort((left, right) => right.at - left.at)
      .slice(0, STATUS_RECENT_LIMIT)
      .map(({ record }) => record.id),
  );
  return visible.filter((record) =>
    record.archivedAt !== null
      ? includeArchived
      : !isTerminalWorkItemState(record.state) ||
        (allNativeFinished && isNativeWorkItem(record)) ||
        recent.has(record.id),
  );
}

async function readItemDetail(
  store: Db,
  id: string,
  options: LiveStatusOptions,
): Promise<ItemDetail | null> {
  const { scope, blocks, records, visible, facts, current, ciRuns } = await readIssueScope(
    store,
    options,
    id,
    true,
  );
  if (scope.items.length === 0 || current === null) return null;
  let risk: StatusItemRisk | null;
  try {
    risk = await itemRisk(store, current, options);
  } catch (error) {
    journalCaught(error, "provider.itemRisk", current.record.id);
    risk = {
      tier: null,
      head: null,
      base: null,
      classifiedAt: null,
      paths: [],
      securityReview: null,
      approval: "Manual approval required",
    };
  }
  const env = options.env ?? process.env;
  const pawsHome = options.pawsHome ?? env.PAWS_HOME;
  const pulls = await pullFactsFor(store, records, pawsHome);
  const nowMs = (options.now?.() ?? new Date()).getTime();
  const { vm, phase, vmRegistry } = await store.run(function* (q) {
    const status = yield* itemIssueVmStatusSteps(q, current.record.id, nowMs);
    return { ...status, vmRegistry: q.vmProviders };
  });
  const attempts = await store.run((q) => itemIssueVmAttemptsSteps(q, current.record.id));
  const at = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  const workspaceLimits = effectiveItemLimits(
    await store.run((q) => readSettingSectionsSteps(q, ["item_limits"])),
  );
  let timeCost: StatusTimeCost | undefined;
  try {
    // Security: The time meter includes all attempts and subscription estimates. Members use their paid ledger.
    if (options.viewer === undefined || options.viewer.admin)
      timeCost = await readIssueTimeCost(store, {
        current: current.record,
        records,
        visible,
        facts,
        now: nowMs,
      });
  } catch (error) {
    journalCaught(error, "provider.timeCost", current.record.id);
  }
  const items = scope.items.map((item, index) => ({
    ...item,
    pr: withPullFacts(item.pr, pulls.get(records[index]!.id)),
  }));
  const issueIndex = Math.max(
    0,
    items.findIndex((item) => item.endedAt === undefined),
  );
  const previewRun = records[issueIndex]!.currentRunId;
  const preview = previewRun
    ? await store.run((q) => livePreviewSteps(q, records[issueIndex]!.id, previewRun, nowMs))
    : null;
  const viewer = options.viewer;
  const control = viewer
    ? await store.run((q) => searchControlSteps(q, records[issueIndex]!.id, viewer))
    : null;
  const detail = {
    ...(control ? { sessionSearch: { itemId: control.itemId, hidden: control.hidden } } : {}),
    ...(preview?.url
      ? {
          preview: {
            itemId: preview.itemId,
            runId: preview.runId,
            url: preview.url,
            ...(preview.head && !preview.approvedBy ? { head: preview.head } : {}),
          },
        }
      : {}),
    ...withoutOutputs({ ...scope, items }),
    issue: items[issueIndex]!,
    agentChecks: await agentChecksFor(store, records[issueIndex]!.currentRunId, env),
    costItemId: current.record.id,
    ...(timeCost === undefined ? {} : { timeCost }),
    ...(workspaceLimits.turns || workspaceLimits.spendUsd ? { workspaceLimits } : {}),
    ...(phase === null
      ? {}
      : {
          issueVm: {
            ...phase,
            provider: phase.provider ?? "unknown",
            ...issueVmProviderLabel(phase.provider, vmRegistry),
            state: vm === null || vm.state === "deleted" ? ("unknown" as const) : vm.state,
            since: new Date(phase.since).toISOString(),
          },
        }),
    issueVmAttempts: attempts.map((attempt) => ({
      ...attempt,
      ...issueVmProviderLabel(attempt.provider, vmRegistry),
      requestedAt: new Date(attempt.requestedAt).toISOString(),
      createdAt: at(attempt.createdAt),
      packagesAt: at(attempt.packagesAt),
      runnerInstallAt: at(attempt.runnerInstallAt),
      runnerOnlineAt: at(attempt.runnerOnlineAt),
      endedAt: at(attempt.endedAt),
    })),
    ciRuns: ciRuns.map(({ itemId: _, failedJobs, ...run }) => ({
      ...run,
      failedJobs: failedJobs?.map(({ name, tests }) => ({ name, tests: tests ?? [] })) ?? [],
    })),
    session: await store.run((q) => sessionTimelineSteps(q, current.record)),
    ...requestOf(current.record),
    untrustedFeedback: (
      await store.run((q) =>
        listUntrustedFeedbackSteps(
          q,
          records.map((record) => record.id),
          UNTRUSTED_FEEDBACK_SHOWN,
        ),
      )
    ).map((row) => ({
      kind: row.kind,
      authorLogin: row.authorLogin,
      linked: row.linked,
      permission: row.permission,
      url: row.url,
      body: row.body.slice(0, UNTRUSTED_FEEDBACK_BODY_SHOWN),
      createdAt: iso(row.createdAt),
    })),
    ...(await followUpsFor(
      store,
      options,
      records,
      pawsHome,
      options.sessionIds === undefined ? { all: visible, facts } : undefined,
    )),
    ...(await splitProps(store, options, records[issueIndex]!, visible, facts)),
    ...(await splitParentProps(store, records[issueIndex]!, visible, facts)),
  };
  if (!pawsHome || detail.verdicts.length === 0) return { ...detail, id, blocks, risk };
  const progress = await store.run((q) =>
    listCloseoutProgressSteps(
      q,
      records.map((record) => record.id),
    ),
  );
  const verdicts: typeof detail.verdicts = [];
  for (const verdict of detail.verdicts) {
    const record = records.find((entry) => publicId(entry) === verdict.itemId);
    const reviews = record
      ? await itemReviews(
          store,
          record.id,
          pawsHome,
          env,
          progress,
          (source) =>
            options.sessionIds === undefined || visible.some((entry) => entry.id === source),
        )
      : [];
    const issueMatch = record ? await issueMatchFor(store, record.id, env) : undefined;
    verdicts.push({
      ...verdict,
      ...(issueMatch ? { issueMatch } : {}),
      ...(reviews.length ? { reviews } : {}),
    });
  }
  return {
    ...detail,
    verdicts,
    id,
    blocks,
    risk,
  };
}

async function agentChecksFor(
  store: Db,
  runId: string | null,
  env: NodeJS.ProcessEnv,
): Promise<StatusAgentCheck[]> {
  if (runId === null) return [];
  const checks = new Map<string, StatusAgentCheck & { head: string }>();
  for (const { at, progress } of await listAgentCloseout(store, [runId])) {
    if (progress.type === "report") continue;
    const { id, head, attempt } = progress;
    if (progress.type === "started") {
      checks.set(id, {
        id,
        head,
        attempt,
        state: "running",
        startedAt: iso(at),
        finishedAt: null,
        detail: null,
      });
      continue;
    }
    const previous = checks.get(id);
    const startedAt =
      previous?.head === head && previous.attempt === attempt
        ? previous.startedAt
        : iso(at - progress.durationMs);
    const state = progress.state === "passed" ? "passed" : "failed";
    let detail = null;
    if (state === "failed") {
      const output = progress.stderr.trim() || progress.stdout.trim();
      detail = output
        ? redactCloseoutText(output, env).slice(-1000)
        : progress.timedOut
          ? "Timed out"
          : progress.state === "cancelled"
            ? "Cancelled"
            : progress.exitCode === null
              ? "Check failed"
              : `Exit code ${progress.exitCode}`;
    }
    checks.set(id, { id, head, attempt, state, startedAt, finishedAt: iso(at), detail });
  }
  return [...checks.values()].map(({ head: _, ...check }) => check);
}

const SECURITY_REVIEW_CHECK = "security-review";

async function itemRisk(
  store: Db,
  current: CurrentItem,
  options: LiveStatusOptions,
): Promise<StatusItemRisk | null> {
  const display = await options.riskApproval?.(current.record.id);
  const stored = display
    ? await store.run((q) => getCandidateRiskSteps(q, current.record.id, display.head))
    : await store.run((q) => latestCandidateRiskSteps(q, current.record.id));
  const step = current.progress?.steps.find((entry) => entry.id === SECURITY_REVIEW_CHECK);
  const check = current.verdict?.checks.find((entry) => entry.id === SECURITY_REVIEW_CHECK);
  const securityReview: StatusItemRisk["securityReview"] = step
    ? {
        state: checkState(step.state),
        detail: step.detail?.trim() || null,
        head: blank(current.progress!.head),
      }
    : check
      ? { state: check.state, detail: check.detail?.trim() || null, head: current.verdict!.headSha }
      : null;
  if (stored === null && securityReview === null && display == null) return null;
  const lists = new Map((stored?.matches ?? []).map((match) => [match.path, match.lists]));
  return {
    tier: stored?.tier ?? null,
    head: display?.head ?? stored?.head ?? null,
    base: stored?.base ?? null,
    classifiedAt: stored === null ? null : new Date(stored.classifiedAt).toISOString(),
    paths: (stored?.paths ?? []).map((path) => ({ path, lists: lists.get(path) ?? [] })),
    securityReview,
    ...(display
      ? { approval: display.detail }
      : stored?.tier === "high"
        ? { approval: "Manual approval required" }
        : {}),
  };
}

async function readCheckLog(
  store: Db,
  request: CheckLogRequest,
  options: LiveStatusOptions,
): Promise<CheckOutput | null> {
  const records = (
    await store.run((q) => listWorkItemsByStatesSteps(q, WORK_ITEM_STATES, options.sessionIds))
  ).filter((record) => publicId(record) === request.itemId && visibleTo(options, record));
  if (records.length === 0) return null;
  const ids = records.map((record) => record.id);
  const facts = new Map(
    (await store.run((q) => listWorkItemFactsSteps(q, ids))).map((fact) => [fact.itemId, fact]),
  );
  records.sort((left, right) => compareNewest(left, right, facts));
  const env = options.env ?? process.env;
  if (request.ci) {
    const round = (await ciRoundsFor(store, records, env)).find(
      (entry) => entry.itemId === request.itemId && entry.round === request.attempt,
    );
    const index = /^[1-9]\d*$/.test(request.checkId) ? Number(request.checkId) - 1 : -1;
    const check = round?.checks[index];
    return check?.logTail == null ? null : { stdout: check.logTail, stderr: "" };
  }
  const reads = await store.run(function* (q) {
    const rounds: CloseoutRound[] = [];
    for (const id of ids) rounds.push(...(yield* listCloseoutRoundsSteps(q, id)));
    return {
      jobs: yield* listJobsForItemsSteps(q, ids),
      progress: yield* listCloseoutProgressSteps(q, ids),
      rounds,
    };
  });
  const rows = await outboxForRecords(store, records);
  const progress = await withStepOutputs(reads.progress, new Set(ids), options.closeoutOutput);
  const nowMs = (options.now?.() ?? new Date()).getTime();
  const verdict = records
    .flatMap((record) =>
      verdictFor(
        record,
        rows,
        reads.jobs,
        progress,
        reads.rounds,
        nowMs,
        env,
        options.pawsHome ?? env.PAWS_HOME,
      ),
    )
    .at(0);
  if (!verdict) return null;
  const attempts: Array<Pick<StatusCloseoutAttempt, "number" | "checks">> = verdict.attempts?.length
    ? verdict.attempts
    : [{ number: Math.max(verdict.attempt, 1), checks: verdict.checks }];
  const check = attempts
    .find((entry) => entry.number === request.attempt)
    ?.checks.find((entry) => entry.id === request.checkId);
  if (!check) return null;
  return {
    stdout: check.stdout ?? "",
    stderr: check.stderr ?? "",
    ...(check.findings != null ? { findings: check.findings } : {}),
    ...(check.detail != null ? { detail: check.detail } : {}),
  };
}

function withoutOutputs(scope: IssueScope): IssueScope {
  return {
    ...scope,
    ciRounds: scope.ciRounds.map((round) => ({
      ...round,
      checks: round.checks.map((check, index) => ({
        ...check,
        logTail: summarizeEntry(check.logTail),
        ...(check.logTail != null
          ? {
              logPath: issueCheckLogPath(round.itemId, round.round, String(index + 1), {
                ci: true,
                full: true,
              }),
            }
          : {}),
      })),
    })),
    verdicts: scope.verdicts.map((verdict) => ({
      ...verdict,
      checks: verdict.checks.map(withoutOutput),
      ...(verdict.attempts ? { attempts: verdict.attempts.map(attemptWithoutOutput) } : {}),
    })),
  };
}

function attemptWithoutOutput(attempt: StatusCloseoutAttempt): StatusCloseoutAttempt {
  return { ...attempt, checks: attempt.checks.map(withoutOutput) };
}

function withoutOutput(check: StatusCheck): StatusCheck {
  const { stdout: _stdout, stderr: _stderr, ...rest } = check;
  return {
    ...rest,
    findings: summarizeEntry(check.findings),
    detail: summarizeEntry(check.detail),
  };
}

function summarizeEntry<T extends string | null | undefined>(value: T): T | string {
  if (value == null || new TextEncoder().encode(value).length <= 4096) return value;
  return `${value.slice(0, 512)}… (open the check log for full text)`;
}

export function emptyMergeQueue(): MergeQueueResponse {
  return {
    source: "live",
    generatedAt: new Date().toISOString(),
    project: projectOf([], undefined),
    entries: [],
    history: [],
    issues: [],
    pushOutages: [],
  };
}

export function emptyIssueList(): IssueListResponse {
  return {
    source: "live",
    generatedAt: new Date().toISOString(),
    project: projectOf([], undefined),
    issues: [],
  };
}

function emptyScope(now: Date, project: LiveStatusOptions["project"]): IssueScope {
  return {
    source: "live",
    generatedAt: now.toISOString(),
    project: projectOf([], project),
    items: [],
    runs: [],
    questions: [],
    verdicts: [],
    mergeQueue: [],
    evidence: [],
    ciRounds: [],
    dead: [],
  };
}

export async function readPushOutages(
  store: Db,
  options: Pick<LiveStatusOptions, "sessionIds"> = {},
): Promise<{ pushOutages?: StatusPushOutage[] }> {
  const outages = await visibleDiagnosticsAsync(
    store,
    options,
    await store.run(listPushOutagesSteps),
  );
  if (!outages.length) return {};
  return {
    pushOutages: outages.map((outage) => ({
      repository: outage.repository,
      since: iso(outage.startedAt),
      lastError: outage.lastError,
      nextProbeAt: iso(outage.nextProbeAt),
      installationUrl: outage.installationUrl,
    })),
  };
}

export async function visibleDiagnosticRepositories(
  store: Db,
  options: Pick<LiveStatusOptions, "sessionIds">,
): Promise<string[]> {
  const rows = await store.run(listPushOutagesSteps);
  const visible = await visibleDiagnosticsAsync(store, options, rows);
  return [...new Set(visible.map((row) => row.repository))].sort();
}

async function visibleDiagnosticsAsync<T extends { repository: string }>(
  store: Db,
  options: Pick<LiveStatusOptions, "sessionIds">,
  rows: T[],
): Promise<T[]> {
  const { sessionIds } = options;
  if (sessionIds === undefined) return rows;
  const repositories = rows.map((row) => row.repository);
  const allowed = await store.run((q) =>
    sessionRepositoriesAllowedSteps(q, sessionIds, repositories),
  );
  return rows.filter((row) => allowed.has(row.repository));
}

export async function visibleRecords(
  store: Db,
  options: LiveStatusOptions,
  facts: ReadonlyMap<string, WorkItemFact>,
): Promise<WorkItemRecord[]> {
  return (
    await store.run((q) => listWorkItemsByStatesSteps(q, WORK_ITEM_STATES, options.sessionIds))
  ).sort((left, right) => compareNewest(left, right, facts));
}

export async function visibleRecordsWithFacts(
  store: Db,
  options: LiveStatusOptions,
): Promise<{ visible: WorkItemRecord[]; facts: Map<string, WorkItemFact> }> {
  const records = await store.run((q) =>
    listWorkItemsByStatesSteps(q, WORK_ITEM_STATES, options.sessionIds),
  );
  const ids = options.sessionIds === undefined ? undefined : records.map((record) => record.id);
  const facts = new Map(
    (await store.run((q) => listWorkItemFactsSteps(q, ids))).map((fact) => [fact.itemId, fact]),
  );
  return { visible: records.sort((left, right) => compareNewest(left, right, facts)), facts };
}

async function listedOutbox(
  store: Db,
  options: LiveStatusOptions,
  records: readonly WorkItemRecord[],
  runIds: readonly string[],
): Promise<OutboxRow[]> {
  return store.run((q) =>
    listDashboardOutboxSteps(q, {
      itemIds: records.map((record) => record.id),
      runIds,
      sessionKeys: records.flatMap((record) =>
        record.sessionKey === null ? [] : [record.sessionKey],
      ),
      ...(options.sessionIds === undefined ? {} : { orderingKeys: options.sessionIds }),
    }),
  );
}

export async function outboxForRecords(
  store: Db,
  records: readonly WorkItemRecord[],
): Promise<OutboxRow[]> {
  const keys = new Set(records.map((record) => record.sessionKey ?? record.id));
  return store.run((q) => listOutboxForKeysSteps(q, [...keys]));
}

export function mergePlaces(
  queues: readonly MergeQueuePosition[],
  visible: readonly WorkItemRecord[],
): Map<string, StatusMergeQueue> {
  const recordsById = new Map(visible.map((record) => [record.id, record]));
  return new Map(
    queues.map((entry) => {
      const ahead = entry.nextItemId ? recordsById.get(entry.nextItemId) : undefined;
      return [
        entry.itemId,
        {
          repository: entry.repository,
          position: entry.position,
          total: entry.total,
          ahead: ahead ? publicId(ahead) : null,
          ...(entry.busy ? { rechecking: true } : {}),
        },
      ];
    }),
  );
}

type ScopedIssues = {
  scope: IssueScope;
  ciRuns: ReturnType<typeof listItemCiRunsSteps> extends Generator<unknown, infer Runs>
    ? Runs
    : never;
  blocks: string[];
  records: WorkItemRecord[];
  visible: WorkItemRecord[];
  facts: ReadonlyMap<string, WorkItemFact>;
  current: CurrentItem | null;
};

type CurrentItem = {
  record: WorkItemRecord;
  verdict: StatusVerdict | undefined;
  progress: CloseoutProgressRecord | null;
};

async function readIssueScope(
  store: Db,
  options: LiveStatusOptions,
  only?: string,
  outputs = false,
): Promise<ScopedIssues> {
  const read = outputs ? options.closeoutOutput : undefined;
  const issuesOnly = only === undefined;
  const now = options.now?.() ?? new Date();
  const generatedAt = now.toISOString();
  const facts = new Map(
    (await store.run(listWorkItemFactsSteps)).map((fact) => [fact.itemId, fact]),
  );
  const visible = await visibleRecords(store, options, facts);
  const listChanged = issuesOnly ? await store.run(listLastWorkItemEventTimesSteps) : undefined;
  const records =
    only === undefined
      ? await listedRecords(store, visible, facts, now.getTime(), listChanged, {
          includeArchived: true,
        })
      : visible.filter((record) => publicId(record) === only || record.id === only);
  if (records.length === 0)
    return {
      scope: emptyScope(now, options.project),
      ciRuns: [],
      blocks: [],
      records: [],
      visible,
      facts,
      current: null,
    };
  const ids = records.map((record) => record.id);
  const changed = listChanged ?? (await store.run((q) => listLastWorkItemEventTimesSteps(q, ids)));
  const listedRuns = await store.run((q) => listRunsForItemsSteps(q, ids));
  const rows = issuesOnly
    ? await listedOutbox(
        store,
        options,
        records,
        listedRuns.map((run) => run.id),
      )
    : await outboxForRecords(store, records);
  const jobs = await store.run((q) => listJobsForItemsSteps(q, ids));
  const itemsByIssue = latestByIssue(visible, facts);
  const itemsByRef = latestByDependencyRef(visible, facts);
  const visibleIds = new Set(visible.map((record) => record.id));
  const openQuestions = await store.run(listOpenQuestionsSteps);
  const env = options.env ?? process.env;
  const storedRuns = new Map<string, StoredRun[]>();
  for (const run of listedRuns)
    storedRuns.set(run.itemId, [...(storedRuns.get(run.itemId) ?? []), run]);
  const commands = issuesOnly ? [] : await store.run((q) => itemCommandsSteps(q, ids));
  const runs = await runsFor(records, storedRuns, commands, rows, generatedAt, store);
  const queue = new Map((await listQueuePositions(store)).map((entry) => [entry.itemId, entry]));
  const queues = await store.run((q) => listMergeQueuesSteps(q));
  const merging = mergePlaces(queues, visible);
  const holds = new Map(
    (await store.run((q) => listItemHoldsSteps(q))).map((hold) => [hold.itemId, hold]),
  );
  const asked = new Map<string, string>();
  for (const question of openQuestions)
    if (!asked.has(question.itemId)) asked.set(question.itemId, questionLine(question.body));
  const reads = await store.run((q) =>
    itemReadsSteps(
      q,
      records,
      itemsByRef,
      now.getTime(),
      !issuesOnly,
      visibleIds,
      options.viewerId,
      options.viewer ?? null,
    ),
  );
  const phases = await currentPhasesFor(store, records, options.sessionIds, now.getTime());
  const items: StatusItem[] = [];
  for (const record of records) {
    const item = toItem(
      reads,
      record,
      rows,
      runs,
      options.project?.repo,
      facts,
      queue,
      merging,
      jobs,
      storedRuns.get(record.id)?.length ?? 0,
    );
    const held = heldOf(record, holds);
    const session = sessionAttempt(reads, record, visible, itemsByIssue, storedRuns, facts);
    const history = historyFrom(
      record,
      facts,
      now.getTime(),
      reads.events.get(record.id) ?? [],
      reads.reruns.get(record.id) ?? [],
    );
    const active = reads.active.get(reads.works.get(record.id) ?? "");
    const doing = doingFrom(
      record,
      {
        hold: holds.get(record.id),
        question: asked.get(record.id) ?? null,
        lastChange: changed.get(record.id) ?? facts.get(record.id)?.createdAt ?? now.getTime(),
        now: now.getTime(),
      },
      reads.activity.get(record.id)!,
      record.state === "running" && active !== undefined ? (active ? "agent" : "preparing") : null,
      phases.get(record.id),
    );
    const ownerId = facts.get(record.id)?.ownerId;
    const relations = reads.relations.get(record.id) ?? null;
    const flow = reads.flows.get(record.id);
    items.push({
      ...item,
      ...(issuesOnly && ownerId != null ? { ownerId } : {}),
      ...held,
      ...session,
      ...history,
      ...doing,
      ...(relations === null ? {} : { relations }),
      ...(flow ? { flow } : {}),
      stageTimes: stageTimesOf(record),
    });
  }
  records.forEach((record, index) => {
    const currentPhase = phases.get(record.id);
    if (currentPhase) items[index]!.currentPhase = currentPhase;
  });
  const progress = issuesOnly
    ? []
    : await withStepOutputs(
        await store.run((q) => listCloseoutProgressSteps(q, ids)),
        new Set(ids),
        read,
      );
  const rounds = issuesOnly
    ? []
    : await store.run(function* (q) {
        const found: CloseoutRound[] = [];
        for (const id of ids) found.push(...(yield* listCloseoutRoundsSteps(q, id)));
        return found;
      });
  const merge = issuesOnly
    ? { mergeQueue: [], mergeHistory: undefined, mergeStatuses: new Map<string, MergeStatus>() }
    : await mergeQueueFor(store, {
        records: visible,
        listed: records,
        items,
        jobs,
        queues,
        generatedAt,
        now: now.getTime(),
        repo: options.project?.repo,
      });
  records.forEach((record, index) => {
    const status = merge.mergeStatuses.get(record.id);
    if (status) items[index]!.mergePhase = status.mergePhase;
  });
  const ciRuns = issuesOnly ? [] : await store.run((q) => listItemCiRunsSteps(q, ids));
  const ciUrl = (itemId: string, kind: "candidate" | "pull_request", head: string | null) =>
    ciRuns.find(
      (run) => run.itemId === itemId && run.kind === kind && (head === null || run.head === head),
    )?.url ?? null;
  const listed = new Set(items.map((item) => item.id));
  const recordVerdicts = new Map<string, StatusVerdict[]>();
  for (const record of issuesOnly ? [] : records) {
    const runId = storedRuns.get(record.id)?.[0]?.id;
    const verdicts: StatusVerdict[] = [];
    const mergeEntry = merge.mergeQueue.find((entry) => entry.itemId === publicId(record));
    const ci = mergeEntry?.ciWait;
    if (mergeEntry?.waitingFor === "ci" && ci?.startedAt)
      mergeEntry.waiting = {
        kind: "pr_ci",
        runUrl: ciUrl(record.id, "pull_request", ci.head),
        since: ci.startedAt,
      };
    for (const found of verdictFor(
      record,
      rows,
      jobs,
      progress,
      rounds,
      now.getTime(),
      env,
      only === undefined ? undefined : (options.pawsHome ?? env.PAWS_HOME),
    )) {
      const own = commands.filter((command) => command.itemId === record.id);
      const linked = withReviewRuns(found, own);
      const live =
        record.state === "verifying" || record.state === "running"
          ? await withCheckActivity(
              store,
              record,
              linked,
              own,
              progressFor(record, progress)?.updatedAt ?? null,
              reads.activity.get(record.id)!,
              (head) => ciUrl(record.id, "candidate", head),
              now.getTime(),
              options.checkActivity,
            )
          : linked;
      const verdict = runId === undefined ? live : { ...live, runId };
      verdicts.push(
        only === undefined
          ? verdict
          : await withRuleDetail(store, record.id, verdict, progress, evidenceRoot(options, env)),
      );
    }
    recordVerdicts.set(record.id, verdicts);
  }
  const scope: IssueScope = {
    source: "live",
    generatedAt,
    project: projectOf(visible, options.project),
    items,
    runs,
    questions: [],
    verdicts: records.flatMap((record) => recordVerdicts.get(record.id) ?? []),
    mergeQueue: merge.mergeQueue.filter((entry) => listed.has(entry.itemId)),
    ...(merge.mergeHistory === undefined
      ? {}
      : { mergeHistory: merge.mergeHistory.filter((entry) => listed.has(entry.itemId)) }),
    evidence: issuesOnly ? [] : await evidenceFor(store, records),
    ciRounds: issuesOnly ? [] : await ciRoundsFor(store, records, env),
    dead: issuesOnly ? [] : await deadFor(store, records),
  };
  if (!issuesOnly) {
    const questions = await questionsFor(
      store,
      records,
      (runId) => sessionRunId(runId, runs),
      openQuestions,
    );
    scope.questions = [];
    for (const question of questions)
      scope.questions.push(
        await withRiskDetail(
          store,
          await withBypassChecks(store, question, scope.verdicts, env),
          scope.verdicts,
        ),
      );
  }
  const blocks =
    only === undefined
      ? []
      : await blockedBy(store, only, visible, latestByDependencyRef(visible, facts));
  const current = records[0]!;
  return {
    scope,
    ciRuns,
    blocks,
    records,
    visible,
    facts,
    current: {
      record: current,
      verdict: recordVerdicts.get(current.id)?.[0],
      progress: progressFor(current, progress),
    },
  };
}

async function deadFor(
  store: Db,
  records: readonly WorkItemRecord[],
): Promise<StatusDeadDelivery[]> {
  const stored = await store.run((q) =>
    listDeadDeliveriesForItemsSteps(
      q,
      records.map((record) => record.id),
    ),
  );
  const found: StatusDeadDelivery[] = [];
  for (const record of records)
    for (const dead of stored.get(record.id) ?? [])
      found.push({
        itemId: publicId(record),
        kind: dead.kind,
        target: `${dead.kind}:${dead.id}`,
        name: dead.name,
        attempts: dead.attempts,
        lastError: dead.error,
        at: iso(dead.at),
        retryable: dead.retryable,
      });
  return found.sort((left, right) => left.at.localeCompare(right.at));
}

function sourceOf(reads: ItemReads, record: WorkItemRecord) {
  return itemSource(
    reads,
    record,
    record.sessionKey === null ? null : reads.sources.get(record.sessionKey),
  );
}

function sessionAttempt(
  reads: ItemReads,
  record: WorkItemRecord,
  records: readonly WorkItemRecord[],
  itemsByIssue: ReadonlyMap<string, WorkItemRecord>,
  storedRuns: ReadonlyMap<string, readonly StoredRun[]>,
  facts: ReadonlyMap<string, WorkItemFact>,
): Pick<StatusItem, "session" | "endedAt"> {
  const sessionId = record.sessionKey;
  const source = sourceOf(reads, record);
  const session =
    sessionId === null || source === null
      ? {}
      : {
          session: {
            id: sessionId,
            url: source.url,
            shared: [
              ...new Set(
                records
                  .filter(
                    (other) =>
                      other.sessionKey === sessionId &&
                      other.linearIssueId !== record.linearIssueId,
                  )
                  .map(publicId),
              ),
            ],
          },
        };
  if (itemsByIssue.get(issueGroupKey(record)) === record) return session;
  const last = storedRuns.get(record.id)?.at(-1);
  const endedAt = last?.updatedAt ?? facts.get(record.id)?.createdAt;
  return endedAt === undefined ? session : { ...session, endedAt: iso(endedAt) };
}

async function withStepOutputs(
  progress: CloseoutProgressRecord[],
  items: ReadonlySet<string>,
  read: CloseoutOutputReader | undefined,
): Promise<CloseoutProgressRecord[]> {
  if (read === undefined) return progress;
  return Promise.all(
    progress.map(async (row) =>
      items.has(row.itemId) ? { ...row, steps: await Promise.all(row.steps.map(read)) } : row,
    ),
  );
}

async function ciRoundsFor(
  store: Db,
  records: readonly WorkItemRecord[],
  env: NodeJS.ProcessEnv,
): Promise<StatusCiRound[]> {
  const stored = await store.run((q) =>
    listCiRoundsForItemsSteps(
      q,
      records.map((record) => record.id),
    ),
  );
  return records.flatMap((record) =>
    (stored.get(record.id) ?? []).map((round, index) => ({
      itemId: publicId(record),
      runId: round.runId,
      round: index + 1,
      head: round.head,
      next: round.next,
      fix: round.fix,
      fixLimit: round.fixLimit,
      recordedAt: new Date(round.recordedAt).toISOString(),
      checks: round.checks.map((check) => ({
        ...check,
        logTail: check.logTail === null ? null : redactCloseoutText(check.logTail, env),
      })),
    })),
  );
}

// Why: Evidence of the visible items only, so a reader without the item's session sees none of it.
async function evidenceFor(
  store: Db,
  records: readonly WorkItemRecord[],
  withVerdicts = false,
): Promise<StatusEvidence[]> {
  const byId = new Map(records.map((record) => [record.id, record]));
  const { stored, runs, decisions, uploads } = await store.run(function* (q) {
    const rows = yield* listEvidenceForItemsSteps(q, [...byId.keys()]);
    const found = new Map<string, StoredRun | null>(
      (yield* listRunsForItemsSteps(q, [...rows.keys()])).map((run) => [run.id, run]),
    );
    for (const row of [...rows.values()].flat())
      if (!found.has(row.runId)) found.set(row.runId, yield* getRunSteps(q, row.runId));
    const decided = withVerdicts ? yield* latestCloseoutDecisionsSteps(q, [...rows.keys()]) : null;
    const sent = yield* listEvidenceUploadsSteps(q, [...rows.keys()]);
    return { stored: rows, runs: found, decisions: decided, uploads: sent };
  });
  // Why: A file can go to more than one pull request. A deleted copy must show the link that still has it.
  const deleted = new Set(
    [...stored.values()].flat().flatMap((row) => (row.copyDeletedAt ? [row.id] : [])),
  );
  const uploadOf = new Map(
    uploads
      .filter(({ evidenceId, state }) => state === "confirmed" || !deleted.has(evidenceId))
      .map(({ evidenceId, id, state, url, error }) => [evidenceId, { id, state, url, error }]),
  );
  const verdictOf = (itemId: string, head: string) => {
    const decision = decisions?.get(`${itemId} ${head}`);
    const verdict = decision === undefined ? null : decisionOf(decision ?? "running");
    return verdict === null ? {} : { verdict };
  };
  const evidence = [...stored].flatMap(([itemId, rows]) =>
    rows.map((row): StatusEvidence => ({
      id: row.id,
      itemId: publicId(byId.get(itemId)!),
      runId: row.runId,
      checkId: row.checkId,
      attempt: row.attempt,
      kind: mediaKind(row.mediaType),
      mediaType: row.mediaType,
      displayName: row.displayName,
      sizeBytes: row.sizeBytes,
      headCommit: row.headCommit,
      publishedAt: new Date(row.createdAt).toISOString(),
      publisher: agentName(store, runs.get(row.runId)?.agent ?? "paws"),
      ...verdictOf(itemId, row.headCommit),
      ...(uploadOf.has(row.id) ? { upload: uploadOf.get(row.id)! } : {}),
      ...(row.copyDeletedAt ? { copyDeletedAt: new Date(row.copyDeletedAt).toISOString() } : {}),
    })),
  );
  return evidence.sort(
    (left, right) =>
      left.publishedAt.localeCompare(right.publishedAt) ||
      left.attempt - right.attempt ||
      left.id.localeCompare(right.id),
  );
}

const NO_CONTROL_STATES: readonly WorkItemRecord["state"][] = [
  "completed",
  "merged",
  "cancelled",
  "failed",
];

/* Why: The reviews of these items with the files, marks and running previews that they show. */
function* reviewTrailSteps(q: Q, itemIds: readonly string[], now: number) {
  const reviews = yield* listVisualReviewsForItemsSteps(q, itemIds);
  const previews = new Map<string, string>();
  for (const [itemId, rows] of reviews) {
    if (!rows.some((row) => row.approval?.show.some((item) => item.kind === "preview"))) continue;
    const url = (yield* latestPreviewSteps(q, itemId, now))?.live?.url;
    if (url) previews.set(itemId, url);
  }
  return {
    reviews,
    previews,
    evidence: yield* listEvidenceForItemsSteps(q, [...reviews.keys()]),
    marks: yield* listVisualReviewMarksForQuestionsSteps(
      q,
      [...reviews.values()].flat().map((review) => review.questionId),
    ),
  };
}
type ReviewTrail =
  ReturnType<typeof reviewTrailSteps> extends Generator<unknown, infer T> ? T : never;

type AgentNames = Readonly<{ agentName(agent: string): string }>;
type ItemReads = ReturnType<typeof itemReadsSteps> extends Generator<unknown, infer T> ? T : never;

function* itemReadsSteps(
  q: Q,
  records: readonly WorkItemRecord[],
  itemsByRef: ReadonlyMap<string, WorkItemRecord>,
  now: number,
  withRelations = false,
  visibleIds: ReadonlySet<string> = new Set(),
  viewerId?: string,
  viewer: LiveStatusOptions["viewer"] | null = null,
) {
  const ids = records.map((record) => record.id);
  const trail = yield* reviewTrailSteps(q, ids, now);
  const edges = yield* listTaskBlockersOfSteps(q, records.flatMap(dependencyRefs));
  const blockers = [...edges.values()].flat().flatMap((issue) => itemsByRef.get(issue)?.id ?? []);
  const works = yield* itemWorkRunsSteps(q, records);
  const running = [...works.values()].flatMap((runId) => runId ?? []);
  return {
    works,
    agentName: (agent: string) => agentName(q, agent),
    trackerLabels: q.trackerLabels,
    ...trail,
    fixes: yield* latestRiskFixesSteps(q, ids),
    risks: yield* latestCandidateRisksSteps(q, ids),
    blocked: new Set((yield* listBlockedConversationsSteps(q)).map((row) => row.itemId)),
    sources: yield* getLinearConversationSourcesSteps(
      q,
      records.flatMap((record) => record.sessionKey ?? []),
    ),
    edges,
    items: itemsByRef,
    merges: yield* listConfirmedMergeShasSteps(q, blockers),
    events: yield* listWorkItemEventRowsForItemsSteps(q, ids, HISTORY_LIMIT),
    reruns: yield* listCiRerunsForItemsSteps(q, ids),
    activity: yield* itemActivityFactsForItemsSteps(q, records, now),
    active: yield* runnerWorkActiveForRunsSteps(q, running),
    pauses: yield* usagePausesSteps(q, running),
    quotaChecks: yield* quotaCheckedAtSteps(q),
    origins: yield* listMcpWorkOriginViewsSteps(q, ids),
    relations: withRelations
      ? yield* relationsForRecordsSteps(q, records, visibleIds, viewerId)
      : new Map<string, StatusWorkRelations>(),
    flows: withRelations ? yield* flowsSteps(q, records) : new Map<string, StatusItem["flow"]>(),
    archiveEligible: yield* archiveEligibleItemIdsSteps(q, records, viewer ?? null),
  };
}

function* flowsSteps(
  q: Q,
  records: readonly WorkItemRecord[],
): Steps<Map<string, StatusItem["flow"]>> {
  const found = new Map<string, StatusItem["flow"]>();
  for (const { id, issue } of records) {
    const flow = issue ? yield* itemFlowSteps(q, id) : null;
    if (flow) found.set(id, { ...flow, waits: flow.waits && [...flow.waits] });
  }
  return found;
}

const EDITABLE_RELATION_STATES = new Set(["proposed", "queued", "failed", "manual"]);

function* relationsForRecordsSteps(
  q: Q,
  records: readonly WorkItemRecord[],
  visibleIds: ReadonlySet<string>,
  viewerId: string | undefined,
): Steps<Map<string, StatusWorkRelations>> {
  const found = new Map<string, StatusWorkRelations>();
  for (const record of records) {
    if (record.issue !== null || record.linearIssueId !== null) continue;
    const start = yield* workStartSteps(q, record.id);
    if (!start) continue;
    const nodes = yield* listItemBlockerNodesSteps(q, { id: record.id });
    const items = yield* listDependencyBlockerItemsSteps(q, nodes);
    const all = nodes.flatMap((node) => {
      const b = node.kind === "item" ? items.get(`${node.kind}:${node.ref}`)?.at(-1) : undefined;
      if (!b) return [];
      const unmet = b.cancelRequested !== 0 || !isBlockerSatisfied(b);
      return [{ key: b.key, itemId: b.id, unmet }];
    });
    const shown = all.filter((blocker) => visibleIds.has(blocker.itemId));
    const blocking = shown.filter((blocker) => blocker.unmet).map((blocker) => blocker.key);
    const hiddenUnmet = all.some((blocker) => blocker.unmet && !visibleIds.has(blocker.itemId));
    const parent = yield* workItemParentSteps(q, record.id);
    const managed = yield* managedRelationsSteps(q, record.id);
    const member =
      viewerId === undefined ? null : yield* workspaceMemberSteps(q, start.workspaceId, viewerId);
    const allowed = workspaceMemberUsable(member) && ["admin", "member"].includes(member.role);
    let readiness: StatusWorkRelations["readiness"] = "ready";
    if (blocking.length > 0 || hiddenUnmet) readiness = "blocked";
    if (record.state === "completed" || record.state === "merged") readiness = "finished";
    if (record.cancelRequested || record.state === "cancelled") readiness = "cancelled";
    let reason: string | null = null;
    if (viewerId === undefined) reason = "Sign in to Paws to edit relationships.";
    else if (!allowed) reason = "Only active workspace members can edit relationships.";
    else if (start.startedBy !== viewerId && start.proposedBy !== viewerId)
      reason =
        "Only the person who added this work, or who started it, can edit its relationships.";
    else if (isTerminalWorkItemState(record.state))
      reason = "Finished work can't change its relationships.";
    else if (!EDITABLE_RELATION_STATES.has(record.state))
      reason = "The work is in progress and can't change its relationships safely.";
    found.set(record.id, {
      version: start.version,
      dependsOn: [...new Set(shown.map((blocker) => blocker.key))],
      parentKey: parent && visibleIds.has(parent.id) ? parent.key : null,
      parentManaged: managed.parent !== null,
      readiness,
      blocking,
      canEdit: reason === null,
      reason,
    });
  }
  return found;
}

function originOf(reads: ItemReads, record: WorkItemRecord): Pick<StatusItem, "origin" | "start"> {
  const origin = reads.origins.get(record.id);
  if (origin === undefined) return {};
  const start: StatusItem["start"] =
    origin.owner !== null && origin.startedAt !== null
      ? {
          state: "started",
          owner: origin.owner,
          startedAt: new Date(origin.startedAt).toISOString(),
        }
      : origin.startRequestedAt !== null && record.state === "proposed"
        ? { state: "requested", requestedAt: new Date(origin.startRequestedAt).toISOString() }
        : undefined;
  return {
    origin: { via: "mcp", proposedBy: origin.proposer, client: origin.clientName },
    ...(start === undefined ? {} : { start }),
  };
}

function usageWaitOf(
  reads: ItemReads,
  record: WorkItemRecord,
  queue: ReadonlyMap<string, QueuePosition>,
): Pick<StatusItem, "usageWait"> {
  const pause = reads.pauses.get(reads.works.get(record.id) ?? "");
  const held = record.state === "queued" ? queue.get(record.id)?.waitingFor : null;
  const wait = pause
    ? { agent: pause.agent, until: pause.resetsAt ?? pause.resumeAt }
    : held?.kind === "quota" && held.agent
      ? { agent: held.agent, until: held.until ?? null }
      : null;
  if (!wait) return {};
  const checked = reads.quotaChecks.get(wait.agent);
  return {
    usageWait: {
      agent: reads.agentName(wait.agent),
      until: wait.until === null ? null : new Date(wait.until).toISOString(),
      checkedAt: checked === undefined ? null : new Date(checked).toISOString(),
    },
  };
}

function toItem(
  reads: ItemReads,
  record: WorkItemRecord,
  rows: readonly OutboxRow[],
  runs: readonly StatusRun[],
  repo: string | undefined,
  facts: ReadonlyMap<string, WorkItemFact>,
  queue: ReadonlyMap<string, QueuePosition>,
  merging: ReadonlyMap<string, StatusMergeQueue>,
  jobs: readonly Job[],
  attempts: number,
): StatusItem {
  const id = publicId(record);
  const runId = linkedRunId(record, runs);
  const pr = pullRequest(record, rows, repo);
  const fact = facts.get(record.id);
  const mergeQueue =
    record.state === "merge_queue" || record.state === "verifying"
      ? merging.get(record.id)
      : undefined;
  const githubQueue =
    record.state === "merge_queue" ? githubQueueOf(mergeJob(record.id, jobs)) : undefined;
  const blockers = blockersFrom(reads, record);
  const noControls = NO_CONTROL_STATES.includes(record.state) && !reads.blocked.has(record.id);
  const visualReviews = visualReviewsOf(reads, record);
  const riskCarryOver = riskCarryOverOf(reads, record);
  const origin = originOf(reads, record);
  const archivable = reads.archiveEligible.has(record.id);
  const source = sourceOf(reads, record);
  return {
    id,
    title: textOr(record.title, id),
    state: itemState(record.state),
    agent: runs.find((run) => run.id === runId)?.agent ?? "Paws",
    assignee: "Unassigned",
    owner: ownerName(fact) ?? (origin.start?.state === "started" ? origin.start.owner : null),
    project: itemProject(fact),
    blockers,
    attempts,
    branch: record.branchName.trim() ? record.branchName : null,
    runId,
    pr,
    links: pr === null ? [] : [{ label: `PR #${pr.number}`, href: pr.url }],
    ...(source === null ? {} : { source }),
    version: record.version,
    ...(record.archivedAt === null ? {} : { archivedAt: iso(record.archivedAt) }),
    ...(archivable ? { archivable: true } : {}),
    workItemId: record.id,
    ...(noControls ? { noControls: true } : {}),
    ...queueOf(record, queue),
    ...(mergeQueue ? { mergeQueue } : {}),
    ...(githubQueue ? { githubQueue } : {}),
    ...visualReviews,
    ...riskCarryOver,

    ...hostDiskFullOf(record, jobs),
    ...usageWaitOf(reads, record, queue),
    ...origin,
  };
}

function hostDiskFullOf(
  record: WorkItemRecord,
  jobs: readonly Job[],
): Pick<StatusItem, "hostDiskFull"> {
  if (isTerminalWorkItemState(record.state)) return {};
  const last = newest(jobs.filter((job) => readString(job.payload, "itemId") === record.id));
  const pending = last?.status === "pending" ? readString(last.payload, "lastError") : null;
  const reason = hostDiskFullReason(last?.lastError ?? pending);
  return reason === null ? {} : { hostDiskFull: reason };
}

export function queueOf(
  record: WorkItemRecord,
  queue: ReadonlyMap<string, QueuePosition>,
): Pick<StatusItem, "queue"> {
  const waiting = record.state === "queued" ? queue.get(record.id) : undefined;
  if (waiting === undefined) return {};
  return {
    queue: {
      position: waiting.position,
      busySlots: waiting.busySlots,
      totalSlots: waiting.totalSlots,
      ...(waiting.ownerCap === null ? {} : { ownerCap: waiting.ownerCap }),
      ...(waiting.waitingFor === null
        ? {}
        : {
            waitingFor: {
              kind: waiting.waitingFor.kind,
              text: waiting.waitingFor.text,
              ...(waiting.waitingFor.until === undefined
                ? {}
                : { until: waiting.waitingFor.until }),
            },
          }),
    },
  };
}

function riskCarryOverOf(
  reads: ItemReads,
  record: WorkItemRecord,
): { riskCarryOver?: StatusRiskCarryOver } {
  const fix = reads.fixes.get(record.id);
  if (fix === undefined || fix.paths.length > 0) return {};
  if (reads.risks.get(record.id)?.head !== fix.head) return {};
  return {
    riskCarryOver: {
      head: fix.head,
      approvedHead: fix.approvedHead,
      changed: fix.changed,
      reason: riskCarryOverReason(fix.approvedHead, fix.changed),
    },
  };
}

const TIMELINE_LIMIT = 200;
// Why: Enough rows for any item's whole history, so its state times start at its creation.
export const HISTORY_LIMIT = 100_000;

export function historyFrom(
  record: WorkItemRecord,
  facts: ReadonlyMap<string, WorkItemFact>,
  now: number,
  rows: readonly WorkItemEventRow[],
  reruns: readonly CiRerun[],
): { timeline?: StatusItemEvent[]; stateTimes?: StatusStateTimes } {
  const created = facts.get(record.id)?.createdAt;
  const stateTimes =
    created === undefined ? {} : { stateTimes: toStateTimes(totalsOf(record, created, rows, now)) };
  if (rows.length === 0 && reruns.length === 0) return stateTimes;
  const events: StatusItemEvent[] = [];
  const pending = [...reruns];
  const pushReruns = (until: number, state: string) => {
    while (pending.length && pending[0]!.at < until) {
      const rerun = pending.shift()!;
      events.push({
        at: iso(rerun.at),
        kind: "ci_rerun",
        from: state,
        to: state,
        event: "ci_rerun",
        reason: rerun.reason,
        actor: "agent",
        runIds: rerun.runIds,
      });
    }
  };
  for (const row of rows) {
    pushReruns(row.at, row.fromState);
    events.push({
      at: iso(row.at),
      kind: row.kind,
      from: row.fromState,
      to: row.toState,
      event: row.event,
      reason: row.reason,
      actor: row.actor,
    });
  }
  pushReruns(Number.POSITIVE_INFINITY, rows.at(-1)?.toState ?? record.state);
  return {
    timeline: events.slice(-TIMELINE_LIMIT),
    ...stateTimes,
  };
}

function totalsOf(
  record: WorkItemRecord,
  created: number,
  rows: readonly WorkItemEventRow[],
  now: number,
): StateTotals {
  return stateTotals(Math.min(created, rows[0]?.at ?? created), rows, record.state, now);
}

export async function mergedTimesFor(
  store: Db,
  visible: readonly WorkItemRecord[],
  facts: ReadonlyMap<string, WorkItemFact>,
  now: number,
  changed: ReadonlyMap<string, number> | undefined = undefined,
): Promise<{ mergedTimes?: StatusMergedTimes }> {
  const since = now - STATUS_RECENT_MS;
  changed ??= await store.run(listLastWorkItemEventTimesSteps);
  const recent = visible.filter((record) => (changed.get(record.id) ?? 0) >= since);
  const history = await store.run((q) =>
    listWorkItemEventRowsForItemsSteps(
      q,
      recent.flatMap((record) => (record.state === "merged" ? record.id : [])),
      HISTORY_LIMIT,
    ),
  );
  const merged: StateTotals[] = [];
  for (const record of visible) {
    const created = facts.get(record.id)?.createdAt;
    const last = changed.get(record.id);
    if (record.state !== "merged" || created === undefined || last === undefined || last < since)
      continue;
    merged.push(totalsOf(record, created, history.get(record.id) ?? [], now));
  }
  const times = mergedTimes(merged, since);
  return times === null ? {} : { mergedTimes: times };
}

export function doingFrom(
  record: WorkItemRecord,
  input: { hold: ItemHold | undefined; question: string | null; lastChange: number; now: number },
  facts: ItemActivityFacts,
  phase: DoingPhase | null,
  currentPhase?: StatusCurrentPhase,
): Pick<StatusItem, "doing" | "activeMs"> {
  const doing = doingOf({ ...input, state: record.state, facts, phase, currentPhase });
  const activeMs = Math.max(0, Math.round(record.awakeMs));
  return doing === undefined ? { activeMs } : { doing, activeMs };
}

function stageTimesOf(record: WorkItemRecord): StatusStageTimes {
  return {
    implementation: { ms: record.implementMs, limitMs: record.maxAwakeMs },
    fixes: { ms: record.fixMs, limitMs: record.maxFixMs },
    closeout: { ms: record.closeoutMs, limitMs: record.maxCloseoutMs },
  };
}

export function questionLine(body: string): string {
  const line = body.trim().split("\n", 1)[0]!.trim();
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

export function heldOf(
  record: WorkItemRecord,
  holds: ReadonlyMap<string, ItemHold>,
): { held?: StatusHeld } {
  const hold = record.state === "queued" ? holds.get(record.id) : undefined;
  return hold
    ? {
        held: {
          reason: hold.reason,
          blockers: hold.blockers,
          ...(hold.files ? { files: hold.files } : {}),
        },
      }
    : {};
}

function approvalItems(
  items: readonly ApprovalItem[],
  preview: string | undefined,
): StatusApprovalItem[] {
  return items.map((item) => {
    const { title } = item;
    if (item.kind === "text") return { kind: item.kind, title, text: item.text };
    if (item.kind === "preview")
      return { kind: item.kind, title, ...(preview ? { url: preview } : {}) };
    if (item.kind !== "compare") return { kind: item.kind, title, evidenceId: item.file.id };
    return {
      kind: item.kind,
      title,
      before: item.before.id,
      after: item.after.id,
      ...(item.difference ? { difference: item.difference.id } : {}),
    };
  });
}

function visualReviewsOf(
  reads: ReviewTrail,
  record: WorkItemRecord,
): { visualReviews?: StatusVisualReview[] } {
  const reviews = reads.reviews.get(record.id) ?? [];
  if (reviews.length === 0) return {};
  const commits = new Map(
    (reads.evidence.get(record.id) ?? []).map((row) => [row.id, row.headCommit]),
  );
  const rounds = visualReviewRounds(reviews);
  const visualReviews: StatusVisualReview[] = [];
  for (const [index, review] of reviews.entries()) {
    const round = rounds[index]!;
    const marks = (reads.marks.get(review.questionId) ?? []).map((mark) => ({
      id: mark.id,
      evidenceId: mark.evidenceId,
    }));
    visualReviews.push({
      questionId: review.questionId,
      checkId: review.checkId,
      round,
      state: review.outcome ?? "waiting",
      evidenceIds: review.evidenceIds,
      commit:
        review.headCommit ||
        review.evidenceIds.map((id) => commits.get(id)).findLast(Boolean) ||
        null,
      askedAt: iso(review.createdAt),
      answeredBy: review.answeredBy || null,
      answeredAt: review.answeredAt === null ? null : iso(review.answeredAt),
      feedback: review.feedback?.trim() || null,
      ...(marks.length ? { marks } : {}),
      ...(review.carried.length
        ? {
            carried: review.carried.map((entry) => ({
              ...entry,
              approvedAt: iso(entry.approvedAt),
            })),
          }
        : {}),
      ...(review.approval
        ? {
            approval: {
              question: review.approval.question,
              draw: review.approval.draw === true,
              ...(review.approval.changes
                ? { files: review.approval.changes.files.map((file) => file.path) }
                : {}),
              items: approvalItems(
                review.approval.show,
                review.outcome === null ? reads.previews.get(record.id) : undefined,
              ),
            },
          }
        : {}),
    });
  }
  return { visualReviews };
}

export function visualReviewRounds(reviews: readonly VisualReviewRecord[]): number[] {
  const rounds = new Map<string, number>();
  return reviews.map((review) => {
    const full =
      review.carried.length > 0 &&
      review.evidenceIds.every((id) => review.carried.some((entry) => entry.evidenceId === id));
    const round = Math.max(1, (rounds.get(review.checkId) ?? 0) + (full ? 0 : 1));
    rounds.set(review.checkId, round);
    return round;
  });
}

function githubQueueOf(job: Job | undefined): StatusGitHubQueue | undefined {
  if (job === undefined || (job.status !== "pending" && job.status !== "running")) return undefined;
  const payload = job.payload;
  if (typeof payload !== "object" || payload === null) return undefined;
  const value = (payload as Record<string, unknown>).githubQueue;
  if (typeof value !== "object" || value === null) return undefined;
  const watch = value as Record<string, unknown>;
  if (watch.queued !== true || typeof watch.line !== "string" || typeof watch.state !== "string")
    return undefined;
  const position =
    typeof watch.position === "number" && Number.isInteger(watch.position) && watch.position >= 1
      ? watch.position
      : null;
  return { position, state: watch.state, line: watch.line };
}

async function runsFor(
  records: readonly WorkItemRecord[],
  attempts: ReadonlyMap<string, readonly StoredRun[]>,
  commands: readonly ItemCommand[],
  rows: readonly OutboxRow[],
  generatedAt: string,
  store: Db,
): Promise<StatusRun[]> {
  const byItem = new Map(records.map((record) => [record.id, record]));
  const activityRows = indexActivityRows(rows);
  const currents = new Map(
    [...attempts].map(([itemId, stored]) => [
      itemId,
      stored.find((run) => run.id === byItem.get(itemId)!.currentRunId) ?? stored.at(-1)!,
    ]),
  );
  const ids = [...currents.values()].map((run) => run.id);
  const reads = await store.run(function* (q) {
    return {
      agentName: (agent: string) => agentName(q, agent),
      turns: yield* listLinearTurnsForItemsSteps(q, [...attempts.keys()]),
      pauses: yield* usagePausesSteps(q, ids),
      runners: yield* runRunnerNamesSteps(q, ids),
      profiles: yield* runProfilesSteps(q, ids),
    };
  });
  const earlierIds = [...attempts].flatMap(([itemId, stored]) => {
    const snapshot = reads.profiles.get(currents.get(itemId)!.id) as RouteSnapshot | undefined;
    return snapshot?.routeDisabled &&
      typeof (snapshot.route as { none?: unknown } | null)?.none === "string"
      ? stored.map((run) => run.id).filter((id) => id !== currents.get(itemId)!.id)
      : [];
  });
  const earlier = earlierIds.length
    ? await store.run((q) => runProfilesSteps(q, earlierIds))
    : new Map<string, unknown>();
  const runs: StatusRun[] = [];
  for (const [itemId, stored] of attempts) {
    const record = byItem.get(itemId)!;
    const first = stored[0]!;
    const current = currents.get(itemId)!;
    const activity = activityFor(
      reads,
      reads.turns.get(itemId) ?? [],
      record,
      stored,
      commands.filter((command) => command.itemId === itemId && command.purpose === "review"),
      activityRows.for(record, stored),
      generatedAt,
    );
    const recent = activity.at(-1);
    const paused = record.currentRunId === current.id ? reads.pauses.get(current.id) : undefined;
    const pause = paused === undefined ? null : usagePauseOf(reads, paused, generatedAt);
    const reviewer = runReviewer(reads, reads.profiles.get(current.id));
    const runner = reads.runners.get(current.id) ?? null;
    const route = runRoute(
      reads,
      reads.profiles.get(current.id),
      stored.map((run) => earlier.get(run.id)).reverse(),
    );
    runs.push({
      id: first.id,
      attempts: stored.map((run) => run.id),
      itemId: publicId(record),
      state: stored.some((run) => run.id === record.currentRunId)
        ? runState(record, current.status)
        : "done",
      agent: reads.agentName(current.agent),
      reviewer,
      runner,
      startedAt: iso(first.createdAt, generatedAt),
      attempt: record.checkpoint?.turn ?? 0,
      summary: recent?.text ?? textOr(record.title, publicId(record)),
      activity,
      links: [],
      ...(pause ? { usagePause: pause } : {}),
      ...(route ? { route } : {}),
    });
  }
  return runs;
}

type RouteSnapshot = { route?: unknown; routeDisabled?: unknown } | null;

function matchedRoute(reads: AgentNames, route: unknown) {
  const body = route as {
    name?: unknown;
    preset?: unknown;
    checks?: unknown;
    reasons?: unknown;
    unrouted?: { agent?: unknown; model?: unknown };
  } | null;
  if (typeof body?.name !== "string" || !body.name.trim()) return null;
  if (typeof body.preset !== "string" || !body.preset.trim()) return null;
  const reasons = Array.isArray(body.reasons)
    ? body.reasons.filter(
        (reason): reason is string => typeof reason === "string" && !!reason.trim(),
      )
    : [];
  const agent = body.unrouted?.agent;
  const model = body.unrouted?.model;
  const unrouted =
    typeof agent === "string" && agent.trim()
      ? reads.agentName(agent) + (typeof model === "string" && model.trim() ? ` ${model}` : "")
      : "the default implementer";
  return { name: body.name, preset: body.preset, reasons, checks: body.checks, unrouted };
}

function runRoute(
  reads: AgentNames,
  stored: unknown,
  earlier: readonly unknown[],
): StatusRunRoute | undefined {
  if (typeof stored !== "object" || stored === null) return undefined;
  const snapshot = stored as RouteSnapshot;
  const disabled =
    snapshot?.routeDisabled === "scope_exceeded"
      ? "scope exceeded"
      : snapshot?.routeDisabled === "escalated"
        ? "person chose the default"
        : null;
  const route = snapshot?.route;
  if (typeof route !== "object" || route === null) return undefined;
  const none = (route as { none?: unknown }).none;
  const matched =
    matchedRoute(reads, route) ??
    (disabled && typeof none === "string"
      ? (earlier
          .map((entry) => matchedRoute(reads, (entry as RouteSnapshot)?.route))
          .find((found) => found !== null) ?? null)
      : null);
  if (matched)
    return {
      name: matched.name,
      preset: matched.preset,
      reasons: matched.reasons,
      ...(typeof matched.checks === "string" ? { checks: matched.checks } : {}),
      ...(disabled ? { restarted: { on: matched.unrouted, reason: disabled } } : {}),
    };
  return typeof none === "string" && none.trim() ? { none } : undefined;
}

export function usagePauseOf(
  reads: AgentNames,
  pause: UsagePause,
  generatedAt: string,
): StatusUsagePause {
  return { agent: reads.agentName(pause.agent), resumeAt: iso(pause.resumeAt, generatedAt) };
}

function runReviewer(reads: AgentNames, stored: unknown): string {
  const reviewer = (stored as { profiles?: { reviewer?: { agent?: unknown } } } | null | undefined)
    ?.profiles?.reviewer?.agent;
  return isAgentId(reviewer) ? reads.agentName(reviewer) : "Unknown";
}

async function blockedBy(
  store: Db,
  only: string,
  visible: readonly WorkItemRecord[],
  itemsByRef: ReadonlyMap<string, WorkItemRecord>,
): Promise<string[]> {
  const blocked = new Set<string>();
  const satisfied = new Map<string, boolean>();
  for (const edge of await store.run((q) => listTaskBlocksSteps(q))) {
    const blocker = itemsByRef.get(edge.blocker);
    if (blocker === undefined || publicId(blocker) !== only) continue;
    if (!satisfied.has(blocker.id))
      satisfied.set(blocker.id, await blockerSatisfied(store, blocker));
    if (!satisfied.get(blocker.id)) blocked.add(edge.blocked);
  }
  const blocks: string[] = [];
  for (const record of visible)
    if (
      publicId(record) !== only &&
      dependencyRefs(record).some((ref) => blocked.has(ref)) &&
      !blocks.includes(publicId(record))
    )
      blocks.push(publicId(record));
  return blocks;
}

async function blockerSatisfied(store: Db, blocker: WorkItemRecord): Promise<boolean> {
  const merge = await store.run((q) => getConfirmedRemoteMergeSteps(q, blocker.id));
  return isBlockerSatisfied({
    ...blocker,
    mergeSha: merge?.mergeSha ?? null,
  });
}

export function blockersFrom(
  reads: Pick<ItemReads, "edges" | "items" | "merges">,
  record: WorkItemRecord,
): string[] {
  const ids: string[] = [];
  for (const ref of dependencyRefs(record).flatMap((own) => reads.edges.get(own) ?? [])) {
    const blocker = reads.items.get(ref);
    if (blocker === undefined) continue;
    const mergeSha = reads.merges.get(blocker.id) ?? null;
    if (isBlockerSatisfied({ ...blocker, mergeSha })) continue;
    const id = publicId(blocker);
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/* Why: The refs that a stored dependency can name this item by: its own id, and its tracker issue. */
export function dependencyRefs(
  record: Pick<WorkItemRecord, "id" | "issue" | "linearIssueId">,
): string[] {
  const issue = record.issue?.externalId ?? record.linearIssueId;
  return issue === null ? [record.id] : [record.id, issue];
}

/* Why: Attempts of one tracker issue share a group; work without an issue is its own group. */
function issueGroupKey(record: Pick<WorkItemRecord, "id" | "linearIssueId">): string {
  return record.linearIssueId ?? record.id;
}

export function latestByIssue(
  records: readonly WorkItemRecord[],
  facts: ReadonlyMap<string, WorkItemFact>,
): Map<string, WorkItemRecord> {
  return latestBy(records, facts, (record) => [issueGroupKey(record)]);
}

export function latestByDependencyRef(
  records: readonly WorkItemRecord[],
  facts: ReadonlyMap<string, WorkItemFact>,
): Map<string, WorkItemRecord> {
  return latestBy(records, facts, dependencyRefs);
}

function latestBy(
  records: readonly WorkItemRecord[],
  facts: ReadonlyMap<string, WorkItemFact>,
  keys: (record: WorkItemRecord) => string[],
): Map<string, WorkItemRecord> {
  const byKey = new Map<string, WorkItemRecord>();
  for (const record of records)
    for (const key of keys(record)) {
      const current = byKey.get(key);
      if (current === undefined || newerItem(record, current, facts)) byKey.set(key, record);
    }
  return byKey;
}

function newerItem(
  candidate: WorkItemRecord,
  current: WorkItemRecord,
  facts: ReadonlyMap<string, WorkItemFact>,
): boolean {
  const candidateAt = facts.get(candidate.id)?.createdAt ?? 0;
  const currentAt = facts.get(current.id)?.createdAt ?? 0;
  if (candidateAt !== currentAt) return candidateAt > currentAt;
  return candidate.id > current.id;
}

function compareNewest(
  left: WorkItemRecord,
  right: WorkItemRecord,
  facts: ReadonlyMap<string, WorkItemFact>,
): number {
  const delta = (facts.get(right.id)?.createdAt ?? 0) - (facts.get(left.id)?.createdAt ?? 0);
  if (delta !== 0) return delta;
  if (left.id === right.id) return 0;
  return left.id < right.id ? 1 : -1;
}

function ownerName(fact: WorkItemFact | undefined): string | null {
  const name = fact?.owner?.trim() ?? "";
  return name.length > 0 ? name : null;
}

export function itemProject(fact: WorkItemFact | undefined): StatusItem["project"] {
  const id = fact?.projectId?.trim() ?? "";
  const name = fact?.projectName?.trim() ?? "";
  if (id.length === 0 || name.length === 0) return null;
  return { id, name };
}

const BYPASS_OUTPUT_LINES = 8;

async function withBypassChecks(
  store: Db,
  question: StatusQuestion,
  verdicts: readonly StatusVerdict[],
  env: NodeJS.ProcessEnv,
): Promise<StatusQuestion> {
  const ask = question.linkAsk;
  if (ask?.kind !== "bypass" && ask?.kind !== "rule") return question;
  const recovery = await store.run((q) => getCloseoutRecoverySteps(q, question.id));
  if (recovery === null) return question;
  const bypassChecks = await store.run((q) => listCloseoutBypassChecksSteps(q, question.id));
  const verdict = verdicts.find(
    (entry) => entry.itemId === question.itemId && entry.headSha === recovery.head,
  );
  const shown = verdict?.checks ?? [];
  const tail = (output: string | null | undefined) =>
    output?.trim().split("\n").slice(-BYPASS_OUTPUT_LINES).join("\n") ?? "";
  return {
    ...question,
    linkAsk: {
      ...ask,
      bypass: {
        policyDigest: recovery.policyDigest,
        passed: shown.filter((check) => check.state === "passed").map((check) => check.id),
        checks: bypassChecks.map((stored) => {
          const check = shown.find((entry) => entry.id === stored.checkId);
          return {
            id: stored.checkId,
            kind: stored.kind || check?.kind || "",
            state: stored.state,
            attempt: stored.attempt ?? check?.attempt ?? null,
            finding:
              check?.findings?.trim() ||
              tail(check?.stderr) ||
              tail(check?.stdout) ||
              redactCloseoutText(stored.message, env) ||
              check?.detail ||
              "",
          };
        }),
      },
    },
  };
}

async function withRiskDetail(
  store: Db,
  question: StatusQuestion,
  verdicts: readonly StatusVerdict[],
): Promise<StatusQuestion> {
  const ask = question.linkAsk;
  if (ask?.kind !== "risk") return question;
  const itemId = (await store.run((q) => getLinkAskSteps(q, question.id)))?.itemId;
  const risk = itemId ? await store.run((q) => getCandidateRiskSteps(q, itemId, ask.head)) : null;
  const fix = itemId ? await store.run((q) => getRiskFixSteps(q, itemId, ask.head)) : null;
  const since = fix !== null && fix.paths.length > 0 ? fix : null;
  const verdict = verdicts.findLast(
    (entry) => entry.itemId === question.itemId && entry.headSha === ask.head,
  );
  return {
    ...question,
    linkAsk: {
      ...ask,
      risk: {
        paths: since?.paths ?? risk?.paths ?? [],
        ...(since ? { since: since.approvedHead } : {}),
        summary: verdict?.summary ?? "",
        findings: (verdict?.checks ?? []).flatMap((check) =>
          check.kind === "review" && check.findings?.trim()
            ? [{ id: check.id, finding: check.findings.trim() }]
            : [],
        ),
      },
    },
  };
}

export async function questionsFor(
  store: Db,
  records: readonly WorkItemRecord[],
  runIdOf: (runId: string | null) => string | null,
  openQuestions: readonly OpenQuestionRecord[],
  only?: string,
): Promise<StatusQuestion[]> {
  const byId = new Map(records.map((record) => [record.id, record]));
  const asked: { question: OpenQuestionRecord; record: WorkItemRecord }[] = [];
  const seen = new Set<string>();
  for (const question of openQuestions) {
    const record = byId.get(question.itemId);
    if (record === undefined || seen.has(question.id)) continue;
    seen.add(question.id);
    if (only !== undefined && question.id !== only) continue;
    asked.push({ question, record });
  }
  if (asked.length === 0) return [];
  const ids = asked.map(({ question }) => question.id);
  const sessions = [...new Set(asked.map(({ question }) => question.sessionId))];
  const reads = await store.run(function* (q) {
    const commentsWaiting = new Map<string, string | null>();
    for (const { record } of asked)
      if (record.state === "awaiting_input")
        commentsWaiting.set(record.id, yield* commentsWaitingLineSteps(q, record.id));
    return {
      trackerLabels: q.trackerLabels,
      asks: yield* getLinkAsksSteps(q, ids),
      kinds: yield* openQuestionKindsSteps(q, ids),
      failed: yield* questionDeliverySteps(q, ids),
      sources: yield* getLinearConversationSourcesSteps(q, sessions),
      waiting: commentsWaiting,
    };
  });
  const links = (session: string, record: WorkItemRecord): StatusQuestion["links"] => {
    const source = itemSource(reads, record, reads.sources.get(session));
    return source?.url ? [{ label: `Answer in ${source.label}`, href: source.url }] : [];
  };
  const questions: StatusQuestion[] = [];
  for (const { question, record } of asked) {
    const parsed = parseQuestion(question.body);
    const linkAsk = reads.asks.get(question.id) ?? null;
    const kind = reads.kinds.get(question.id);
    questions.push({
      id: question.id,
      ...(reads.failed.has(question.id)
        ? { undeliveredTo: reads.failed.get(question.id)!.undeliveredTo }
        : {}),
      itemId: publicId(record),
      runId: runIdOf(question.runId) ?? runIdOf(record.currentRunId),
      title: linkAsk?.title ?? (parsed.title || question.body),
      body: linkAsk?.detail ?? (parsed.body || question.body),
      context: [reads.waiting.get(record.id) ?? "", linkAsk ? "" : parsed.context]
        .filter((part) => part !== "")
        .join("\n\n"),
      ...(linkAsk && linkAsk.closedAt === null
        ? {
            linkAsk: {
              kind: linkAsk.kind,
              head: linkAsk.headCommit,
              title: linkAsk.title,
              detail: linkAsk.detail,
              link: linkAsk.link,
              ...(linkAsk.rounds === null
                ? {}
                : {
                    rounds: {
                      rounds: linkAsk.rounds.rounds,
                      open: linkAsk.rounds.open,
                      bugClass: linkAsk.rounds.bugClass,
                      limit: linkAsk.rounds.limit,
                      ...(linkAsk.rounds.split ? { split: true } : {}),
                      ...(linkAsk.rounds.split && linkAsk.rounds.recommendSplit
                        ? { recommendSplit: linkAsk.rounds.recommendSplit }
                        : {}),
                    },
                  }),
              ...(linkAsk.spend === null ? {} : { spend: spendAsk(linkAsk.spend) }),
              decisions: linkAskDecisions(linkAsk),
            },
          }
        : {}),
      kind: "decision",
      urgency: "blocking",
      options: question.options,
      recommendedOption: null,
      askedAt: iso(question.createdAt),
      claimedBy: null,
      links: links(question.sessionId, record),
      answerable: kind !== undefined && PAWS_ANSWER_KINDS.has(kind),
    });
  }
  return questions;
}

async function splitProps(
  store: Db,
  options: LiveStatusOptions,
  record: WorkItemRecord,
  visible: readonly WorkItemRecord[],
  facts: ReadonlyMap<string, WorkItemFact>,
): Promise<{ split?: StatusSplit }> {
  // Why: A child's questions come from the viewer's own question list, so the parent page shows no question the viewer could not open on the child's page.
  const split = await splitFor(store, record, visible, facts, async (itemIds) => {
    const wanted = new Set(itemIds);
    const byItem = new Map<string, StatusQuestion[]>();
    for (const { issue: _, ...question } of (await readQuestionList(store, options)).questions)
      if (wanted.has(question.itemId))
        byItem.set(question.itemId, [...(byItem.get(question.itemId) ?? []), question]);
    return byItem;
  });
  return split === undefined ? {} : { split };
}

async function splitParentProps(
  store: Db,
  record: WorkItemRecord,
  visible: readonly WorkItemRecord[],
  facts: ReadonlyMap<string, WorkItemFact>,
): Promise<{ splitParent?: StatusSplitParent }> {
  const splitParent = await splitParentFor(store, record, visible, facts);
  return splitParent === undefined ? {} : { splitParent };
}

const PAWS_ANSWER_KINDS: ReadonlySet<string> = new Set([
  "agent",
  "clarification",
  "repository",
  "runner-wait",
  "time-limit",
  "closeout-help",
  "ci-help",
  "split",
  "push-outage",
  "policy-outage",
]);

function verdictFor(
  record: WorkItemRecord,
  rows: readonly OutboxRow[],
  jobs: readonly Job[],
  progress: readonly CloseoutProgressRecord[],
  rounds: readonly CloseoutRound[],
  nowMs: number,
  env: NodeJS.ProcessEnv,
  pawsHome?: string,
): StatusVerdict[] {
  const live = progressFor(record, progress);
  const base = baseVerdict(record, rows, jobs);
  if (base === null) return [];
  const report = pawsHome ? readRulecheckReport(pawsHome, record) : undefined;
  if (!live) return [withRulecheckCheck(base, report)];
  const verdict = withProgress(base, live, nowMs, env);
  const attempts = attemptsFor(record, progress, rounds, live, verdict, nowMs, env);
  if (!unfinished(live) && report?.rulecheck.mode === "enforce" && !sameCandidate(base, live)) {
    const stopped = withRulecheckCheck(base, report);
    if (stopped !== base)
      return [
        {
          ...stopped,
          attempts: [
            ...attempts,
            {
              number: attempts.length + 1,
              decision: stopped.decision,
              baseSha: stopped.baseSha,
              headSha: stopped.headSha,
              policyDigest: stopped.policyDigest ?? null,
              startedAt: report.recordedAt,
              checks: stopped.checks,
            },
          ],
        },
      ];
  }
  return [withRulecheckCheck({ ...verdict, attempts }, report)];
}

function baseVerdict(
  record: WorkItemRecord,
  rows: readonly OutboxRow[],
  jobs: readonly Job[],
): StatusVerdict | null {
  const best = verdictCandidates(record, rows, jobs)
    .sort((left, right) => left.at - right.at || left.score - right.score)
    .at(-1);
  return best ? toVerdict(record, best) : impliedVerdict(record);
}

export function closeoutState(
  record: WorkItemRecord,
  rows: readonly OutboxRow[],
  jobs: readonly Job[],
  progress: readonly CloseoutProgressState[],
): OverviewIssue["verdict"] {
  const base = baseVerdict(record, rows, jobs);
  if (base === null) return null;
  const live = progressFor(record, progress);
  return {
    decision: live ? progressDecision(base, live) : base.decision,
    attempt: base.attempt,
    maxAttempts: base.maxAttempts,
    failingCheck: base.failingCheck,
  };
}

function attemptsFor(
  record: WorkItemRecord,
  progress: readonly CloseoutProgressRecord[],
  rounds: readonly CloseoutRound[],
  live: CloseoutProgressRecord,
  verdict: StatusVerdict,
  nowMs: number,
  env: NodeJS.ProcessEnv,
): StatusCloseoutAttempt[] {
  const mine = progress
    .filter((row) => row.itemId === record.id && row.id !== live.id)
    .sort((left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id));
  const starts = rounds
    .filter((round) => round.itemId === record.id)
    .map((round) => round.startedAt);
  return [...mine, live].map((row, index) => ({
    number: index + 1,
    ...(starts.length === 0
      ? {}
      : { round: 1 + starts.filter((start) => start <= row.startedAt).length }),
    decision:
      row === live
        ? verdict.decision
        : unfinished(row)
          ? "running"
          : (mapDecision(row.decision) ?? "running"),
    startedAt: new Date(row.startedAt).toISOString(),
    baseSha: blank(row.base),
    headSha: blank(row.head),
    policyDigest: blank(row.policyDigest),
    checks:
      row === live
        ? verdict.checks
        : row.steps
            .filter((step) => step.state !== "skipped")
            .map((step) => toLiveCheck(step, nowMs, env, row)),
    ...withSkippedRules(row === live ? (verdict.skippedRules ?? []) : skippedRules(row)),
  }));
}

function withSkippedRules(skipped: string[]): { skippedRules?: string[] } {
  return skipped.length > 0 ? { skippedRules: skipped } : {};
}

function evidenceRoot(options: LiveStatusOptions, env: NodeJS.ProcessEnv): string | null {
  const home = options.pawsHome ?? env.PAWS_HOME;
  return home ? join(home, "closeout", "evidence") : null;
}

function progressFor<T extends CloseoutProgressState>(
  record: WorkItemRecord,
  progress: readonly T[],
): T | null {
  const all = progress.filter((row) => row.itemId === record.id);
  const mine = all.filter((row) => row.decision !== "superseded");
  if (mine.length === 0) return latestProgress(all);
  const running = mine.filter((row) => row.steps.some((step) => step.state === "running"));
  if (running.length > 0) return latestProgress(running);
  return latestProgress(mine);
}

function latestProgress<T extends CloseoutProgressState>(rows: readonly T[]): T | null {
  return (
    [...rows]
      .sort((left, right) => left.updatedAt - right.updatedAt || left.id.localeCompare(right.id))
      .at(-1) ?? null
  );
}

function unfinished(row: CloseoutProgressState): boolean {
  if (row.decision === "superseded") return false;
  if (row.decision === null || row.finishedAt === null) return true;
  if (row.steps.some((step) => step.state === "running")) return true;
  return (
    row.updatedAt > row.finishedAt &&
    row.steps.some((step) => step.state === "pending" || step.state === "running")
  );
}

function sameCandidate(verdict: StatusVerdict, live: CloseoutProgressState): boolean {
  const verdictHead = (verdict.headSha ?? "").trim().toLowerCase();
  const liveHead = live.head.trim().toLowerCase();
  if (verdictHead.length === 0 || liveHead.length === 0 || verdictHead !== liveHead) return false;
  const verdictPolicy = (verdict.policyDigest ?? "").trim();
  if (verdictPolicy.length === 0) return true;
  return verdictPolicy === live.policyDigest;
}

function withProgress(
  verdict: StatusVerdict,
  live: CloseoutProgressRecord,
  nowMs: number,
  env: NodeJS.ProcessEnv,
): StatusVerdict {
  const checks = live.steps
    .filter((step) => step.state !== "skipped")
    .map((step) => toLiveCheck(step, nowMs, env, live));
  const skipped = skippedRules(live);
  const failing = checks.find(
    (check) => check.state === "failed" || check.state === "blocked" || check.state === "exhausted",
  );
  const fromProgress = mapDecision(live.decision);
  const open = unfinished(live);
  const attached = attachedTo(verdict, live);
  const decision = progressDecision(verdict, live);
  return {
    ...verdict,
    decision,
    sealed: !open && decision !== "running",
    summary: open ? "Closeout is running." : attached ? verdict.summary : liveSummary(fromProgress),
    baseSha: blank(live.base) ?? (attached ? verdict.baseSha : null),
    headSha: blank(live.head) ?? (attached ? verdict.headSha : null),
    checks: checks.length > 0 ? checks : attached ? verdict.checks : [],
    failingCheck:
      decision === "accepted" ? null : (failing?.id ?? (attached ? verdict.failingCheck : null)),
    policyDigest: blank(live.policyDigest),
    policyPath: live.policyPath,
    ...(skipped.length > 0 ? { skippedRules: skipped } : {}),
  };
}

function attachedTo(verdict: StatusVerdict, live: CloseoutProgressState): boolean {
  const fromProgress = mapDecision(live.decision);
  return (
    !unfinished(live) &&
    sameCandidate(verdict, live) &&
    (fromProgress === null || fromProgress === verdict.decision)
  );
}

function progressDecision(verdict: StatusVerdict, live: CloseoutProgressState): VerdictDecision {
  if (unfinished(live)) return "running";
  return mapDecision(live.decision) ?? (attachedTo(verdict, live) ? verdict.decision : "running");
}

function liveSummary(decision: VerdictDecision | null): string {
  if (decision === "accepted") return "Closeout accepted.";
  if (decision === "rejected") return "Closeout rejected.";
  if (decision === "exhausted") return "Closeout exhausted its retry budget.";
  if (decision === "blocked") return "Closeout stopped and needs a person.";
  return "Closeout is running.";
}

function toLiveCheck(
  step: CloseoutStepRecord,
  nowMs: number,
  env: NodeJS.ProcessEnv,
  row: CloseoutProgressRecord,
): StatusCheck {
  const end = step.finishedAt ?? nowMs;
  const stage = step.kind === "review" && step.command.startsWith(VERIFY_STAGE_PREFIX);
  return {
    id: step.id,
    kind: stage ? "verify" : isRuleStep(step, row) ? "rule" : step.kind,
    state: step.state,
    command: stage
      ? step.command.slice(VERIFY_STAGE_PREFIX.length).trim() || step.id
      : step.command,
    detail: step.detail,
    attempt: step.attempt,
    timeoutSeconds: step.timeoutSeconds,
    elapsedMs:
      step.durationMs ?? (step.startedAt === null ? null : Math.max(0, end - step.startedAt)),
    exitCode: step.exitCode,
    timedOut: step.timedOut,
    timeoutReason: step.timeoutReason,
    stdout: redactCloseoutText(step.stdout, env),
    stderr: redactCloseoutText(step.stderr, env),
    truncated: step.truncated,
    findings: step.findings === null ? null : redactCloseoutText(step.findings, env),
    logPath: step.logPath,
    evidencePath: step.evidencePath,
    active: step.state === "running",
    ...(step.state === "running"
      ? {
          liveTail: step.liveTail === null ? null : redactCloseoutText(step.liveTail, env),
          liveAt: step.liveAt,
        }
      : {}),
    ...(step.id === "test"
      ? { selectedFileCount: closeoutSelectedFileCount(step.testSelection) }
      : {}),
    tokens: step.tokens ?? null,
    ...(step.failedTests
      ? {
          failedTests: {
            total: step.failedTests.total,
            shown: step.failedTests.shown.map((test) => ({
              ...test,
              message: redactCloseoutText(test.message, env),
            })),
          },
        }
      : {}),
    ...(step.testSelection ? { testSelection: step.testSelection } : {}),
  };
}

function mapDecision(decision: string | null): VerdictDecision | null {
  if (decision === "superseded") return "blocked";
  if (decision === null) return null;
  return decisionOf(decision);
}

type VerdictCandidate = {
  at: number;
  score: number;
  decision: VerdictDecision;
  summary: string;
  head: string | null;
};

function verdictCandidates(
  record: WorkItemRecord,
  rows: readonly OutboxRow[],
  jobs: readonly Job[],
): VerdictCandidate[] {
  const found: VerdictCandidate[] = [];
  for (const row of rows) {
    const parsed = verdictKey(record.id, row.idempotencyKey);
    if (parsed) {
      const summary = readString(row.payload, "body") ?? "";
      const decision = decisionOf(parsed.outcome) ?? decisionFromSummary(summary);
      if (decision && summary.trim()) {
        found.push({
          at: row.createdAt,
          score: summary.includes("Items:") ? 1 : 0,
          decision,
          summary,
          head: parsed.head,
        });
      }
    }
    if (row.idempotencyKey === `${record.id}:exhausted`) {
      const summary = readString(row.payload, "body") ?? "";
      if (summary.trim()) {
        found.push({
          at: row.createdAt,
          score: 0,
          decision: "exhausted",
          summary,
          head: null,
        });
      }
    }
  }
  for (const job of jobs) {
    if (!isMergeJob(job.queue) || readString(job.payload, "itemId") !== record.id) continue;
    const summary = readString(job.payload, "summary");
    if (!summary?.trim()) continue;
    found.push({
      at: job.createdAt,
      score: summary.includes("Items:") ? 1 : 0,
      decision: decisionFromSummary(summary) ?? "accepted",
      summary,
      head: readString(job.payload, "head"),
    });
  }
  return found;
}

function toVerdict(record: WorkItemRecord, candidate: VerdictCandidate): StatusVerdict {
  const checks = parseChecks(candidate.summary);
  const attempt = attemptOf(candidate.summary);
  const failing = checks.find((check) => check.state === "failed");
  return {
    itemId: publicId(record),
    decision: candidate.decision,
    attempt,
    maxAttempts: Math.max(MAX_CLOSEOUT_ATTEMPTS, attempt),
    summary: candidate.summary.trim(),
    failingCheck: candidate.decision === "accepted" ? null : (failing?.id ?? null),
    baseSha: shaField(candidate.summary, "Base") ?? blank(record.checkpoint?.baseSha),
    headSha:
      shaField(candidate.summary, "Head") ??
      blank(candidate.head) ??
      blank(record.checkpoint?.wipCommit),
    sealed: candidate.decision !== "running",
    checks,
    links: [],
  };
}

function impliedVerdict(record: WorkItemRecord): StatusVerdict | null {
  const decision = impliedDecision(record.state);
  if (decision === null) return null;
  const summary =
    decision === "running"
      ? "Closeout is running."
      : decision === "exhausted"
        ? "Closeout exhausted its retry budget."
        : "Closeout accepted.";
  return {
    itemId: publicId(record),
    decision,
    attempt: 1,
    maxAttempts: MAX_CLOSEOUT_ATTEMPTS,
    summary,
    failingCheck: null,
    baseSha: blank(record.checkpoint?.baseSha),
    headSha: blank(record.checkpoint?.wipCommit),
    sealed: decision !== "running",
    checks: [],
    links: [],
  };
}

function impliedDecision(state: WorkItemRecord["state"]): VerdictDecision | null {
  switch (state) {
    case "verifying":
      return "running";
    case "merge_queue":
    case "merged":
      return "accepted";
    default:
      return null;
  }
}

type MergeQueueInput = {
  records: readonly WorkItemRecord[];
  listed?: readonly WorkItemRecord[];
  items: readonly Pick<StatusItem, "id" | "pr">[];
  jobs: readonly Job[];
  queues: readonly MergeQueuePosition[];
  generatedAt: string;
  now: number;
  repo: string | undefined;
};

async function mergeQueueFor(store: Db, input: MergeQueueInput) {
  const { records, jobs, generatedAt } = input;
  const items = new Map(input.items.map((item) => [item.id, item]));
  const places = new Map(input.queues.map((entry) => [entry.itemId, entry]));
  const ids = (input.listed ?? records).map((record) => record.id);
  const reads = ids.length
    ? await store.run(function* (q) {
        return {
          bound: yield* listWorkItemRepositoriesSteps(q, ids),
          kept: yield* listTaskMergeSettingsSteps(q, ids),
          merges: yield* listConfirmedRemoteMergesSteps(q, ids),
          waits: yield* mergeWaitsSteps(q, ids),
        };
      })
    : {
        bound: new Map(),
        kept: new Map(),
        merges: new Map(),
        waits: new Map<string, WaitRecord>(),
      };
  const settingsOf = (itemId: string) => mergeSettings(reads.kept.get(itemId));
  const repositoryOf = (record: WorkItemRecord): string | null => {
    const bound = reads.bound.get(record.id);
    return (
      (bound ? repositoryIdOf(bound) : null) ??
      places.get(record.id)?.repository ??
      pullRepository(items.get(publicId(record))?.pr?.url) ??
      input.repo ??
      null
    );
  };
  const paths = await store.run(latestCandidatePathsSteps);
  const mergeStatuses = await store.run((q) =>
    mergeStatusesSteps(q, input.listed ?? records, jobs, reads.waits),
  );
  const waiting: StatusMergeEntry[] = [];
  for (const record of input.listed ?? records) {
    if (record.state !== "merge_queue" && !(record.state === "verifying" && places.has(record.id)))
      continue;
    const job = mergeJob(record.id, jobs);
    const place = places.get(record.id);
    const wait = reads.waits.get(record.id);
    const reason =
      record.state === "verifying"
        ? "closeout"
        : place?.nextItemId
          ? "ahead"
          : wait?.reason === "review_unreadable" || wait?.reason === "github_review"
            ? "review"
            : wait?.reason === "branch_update" ||
                wait?.reason === "review" ||
                wait?.reason === "rate_limit" ||
                wait?.reason === "flow" ||
                wait?.reason === "ahead"
              ? wait.reason
              : "ci";
    const ahead = place?.nextItemId
      ? records.find((candidate) => candidate.id === place.nextItemId)
      : undefined;
    const repository = repositoryOf(record);
    const enqueued = place
      ? iso(place.readyAt, generatedAt)
      : enqueuedAt(record.id, jobs, generatedAt);
    const accepted = acceptedAt(record.id, jobs, generatedAt);
    const diskFull = hostDiskFullReason(job?.lastError ?? null);
    const needsSlot = waitsForRunnerSlot(record.id, jobs);
    const code: StatusMergeWait | null = diskFull
      ? { code: "disk_full" }
      : needsSlot
        ? { code: "runner_slot" }
        : reason === "ahead" || reason === "closeout" || !wait
          ? null
          : mergeWaitFact(wait.detail);
    const detail =
      diskFull ??
      (needsSlot
        ? SLOT_WAIT_DETAIL
        : reason === "ahead"
          ? ahead
            ? `Starts when ${aheadLabel(ahead, items)} merges`
            : null
          : reason === "closeout"
            ? "Re-checking, keeps its place."
            : (wait?.line ?? null));
    const ciWait = mergeStatuses.get(record.id)?.ciWait;
    waiting.push({
      ...(ciWait ? { ciWait } : {}),
      ...(code ? { wait: code } : {}),
      position: place?.position ?? null,
      itemId: publicId(record),
      repository,
      enqueuedAt: enqueued,
      acceptedAt: accepted,
      waitingFor: reason,
      detail,
      settings: settingsOf(record.id),
      steps: mergeSteps(job),
      ...(reason === "ahead" && ahead
        ? {
            after: {
              itemId: publicId(ahead),
              files: (paths.get(record.id) ?? []).filter((path) =>
                paths.get(ahead.id)?.includes(path),
              ),
            },
          }
        : {}),
    });
  }
  waiting.sort(
    (left, right) =>
      compareRepositories(left.repository, right.repository) ||
      (left.position ?? Number.MAX_SAFE_INTEGER) - (right.position ?? Number.MAX_SAFE_INTEGER) ||
      left.acceptedAt.localeCompare(right.acceptedAt) ||
      left.itemId.localeCompare(right.itemId),
  );
  const since = input.now - DAY_MS;
  const history: StatusMergeOutcome[] = [];
  for (const record of input.listed ?? records) {
    if (record.state === "merged" || record.state === "completed") {
      const merge = reads.merges.get(record.id);
      if (!merge || merge.confirmedAt < since) continue;
      history.push({
        itemId: publicId(record),
        repository: `${merge.repositoryOwner}/${merge.repositoryName}`,
        outcome: "merged",
        reason: null,
        at: iso(merge.confirmedAt, generatedAt),
        settings: settingsOf(record.id),
      });
      continue;
    }
    if (!BACK_WITH_AGENT_STATES.has(record.state) || places.has(record.id)) continue;
    const back = backWithAgent(record.id, jobs);
    if (!back || back.at < since) continue;
    const repository = repositoryOf(record);
    history.push({
      itemId: publicId(record),
      repository,
      outcome: "back_with_agent",
      reason: back.reason,
      at: iso(back.at, generatedAt),
      settings: settingsOf(record.id),
    });
  }
  history.sort((left, right) => right.at.localeCompare(left.at));
  return { mergeQueue: waiting, mergeHistory: history, mergeStatuses };
}

function compareRepositories(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left.localeCompare(right);
}

function aheadLabel(
  record: WorkItemRecord,
  items: ReadonlyMap<string, Pick<StatusItem, "pr">>,
): string {
  const pr = items.get(publicId(record))?.pr;
  return pr ? `#${pr.number}` : publicId(record);
}

function pullRepository(url: string | undefined): string | null {
  return (url && readHostAddress("change", url)?.repository) || null;
}

function mergeSettings(kept: TaskMergeSettings | undefined): StatusMergeSettings {
  if (!kept) return { order: "queue", mainMoved: "ci", rule: null };
  const sources = isRecord(kept.resolved.sources) ? kept.resolved.sources : {};
  const rule = isRecord(kept.resolved.rule) ? readString(kept.resolved.rule, "label") : null;
  const ruled = sources.order === "rule" || sources.mainMoved === "rule";
  return { order: kept.order, mainMoved: kept.mainMoved, rule: ruled ? rule : null };
}

function backWithAgent(
  itemId: string,
  jobs: readonly Job[],
): { reason: "ci_failed" | "conflict"; at: number } | null {
  const resume = newest(
    jobs.filter(
      (job) => job.queue === RESUME_QUEUE && readString(job.payload, "itemId") === itemId,
    ),
  );
  const reason = readString(resume?.payload, "reason");
  if (!resume || (reason !== "ci-failed" && reason !== "rebase-conflict")) return null;
  const merge = newest(
    jobs.filter((job) => isMergeJob(job.queue) && readString(job.payload, "itemId") === itemId),
  );
  if (merge && merge.createdAt > resume.createdAt) return null;
  return { reason: reason === "ci-failed" ? "ci_failed" : "conflict", at: resume.createdAt };
}

function newest(jobs: readonly Job[]): Job | undefined {
  return jobs.reduce<Job | undefined>(
    (best, job) =>
      best === undefined ||
      job.createdAt > best.createdAt ||
      (job.createdAt === best.createdAt && job.id > best.id)
        ? job
        : best,
    undefined,
  );
}

function acceptedAt(itemId: string, jobs: readonly Job[], generatedAt: string): string {
  const mine = (queue: (name: string) => boolean) =>
    jobs.filter((job) => queue(job.queue) && readString(job.payload, "itemId") === itemId);
  const resumed = newest(mine((name) => name === RESUME_QUEUE))?.createdAt ?? -1;
  const since = mine(isMergeJob).filter((job) => job.createdAt > resumed);
  const first = since.reduce<Job | undefined>(
    (best, job) => (best === undefined || job.createdAt < best.createdAt ? job : best),
    undefined,
  );
  return first === undefined
    ? enqueuedAt(itemId, jobs, generatedAt)
    : iso(first.createdAt, generatedAt);
}

function waitsForRunnerSlot(itemId: string, jobs: readonly Job[]): boolean {
  return jobs.some(
    (job) =>
      job.status === "pending" &&
      (job.queue === RESUME_QUEUE || job.queue === REVERIFY_QUEUE) &&
      readString(job.payload, "itemId") === itemId &&
      (runnerCapacityWait(job.payload)?.runnerIds.length ?? 0) > 0,
  );
}

export function mergeJob(itemId: string, jobs: readonly Job[]): Job | undefined {
  const mine = jobs.filter(
    (job) => isMergeJob(job.queue) && readString(job.payload, "itemId") === itemId,
  );
  const open = mine.filter((job) => job.status === "pending" || job.status === "running");
  const pool = open.length > 0 ? open : mine;
  return [...pool].sort((left, right) => right.id - left.id)[0];
}

function enqueuedAt(itemId: string, jobs: readonly Job[], generatedAt: string): string {
  const mine = jobs.filter(
    (job) => isMergeJob(job.queue) && readString(job.payload, "itemId") === itemId,
  );
  const oldest = mine.reduce<Job | undefined>((best, job) => {
    if (best === undefined || job.createdAt < best.createdAt) return job;
    return best;
  }, undefined);
  return oldest === undefined ? generatedAt : iso(oldest.createdAt, generatedAt);
}

type MergeStatus = Pick<StatusItem, "mergePhase"> & Pick<StatusMergeEntry, "ciWait">;

export function* mergeStatusesSteps(
  q: Q,
  records: readonly WorkItemRecord[],
  jobs: readonly Job[],
  waits: ReadonlyMap<string, WaitRecord>,
) {
  const statuses = new Map<string, MergeStatus>();
  for (const record of records) {
    if (record.state !== "merge_queue") continue;
    const job = mergeJob(record.id, jobs);
    const merging =
      mergeSteps(job).every((step) => step.state === "done") ||
      (yield* mergeCallInFlightSteps(q, record.id));
    statuses.set(
      record.id,
      merging
        ? { mergePhase: "merging" }
        : waits.get(record.id)?.reason === "ci"
          ? { mergePhase: "ci", ciWait: ciWaitFor(job?.payload, waits.get(record.id)!.since) }
          : { mergePhase: "queued" },
    );
  }
  return statuses;
}

function ciWaitFor(input: unknown, start: number): StatusCiWait {
  const payload = isRecord(input) ? input : {};
  const checks = waitingChecks(payload.ciWaitChecks);
  return {
    head: blank(readString(payload, "ciWaitHead")),
    startedAt: typeof start === "number" ? iso(start, "") || null : null,
    checks,
    ...checkCounts(checks),
  };
}

function waitingChecks(input: unknown): StatusCiWait["checks"] {
  if (!Array.isArray(input)) return [];
  const checks: StatusCiWait["checks"] = [];
  for (const check of input as unknown[]) {
    if (!isRecord(check)) return [];
    const { name, state, required, url, startedAt, completedAt } = check;
    const mappedState =
      state === "queued" ? "running" : CI_CHECK_STATES.find((value) => value === state);
    if (
      typeof name !== "string" ||
      !name.trim() ||
      mappedState === undefined ||
      typeof required !== "boolean" ||
      (url !== null && typeof url !== "string") ||
      (startedAt !== null && typeof startedAt !== "string") ||
      (completedAt !== null && typeof completedAt !== "string")
    )
      return [];
    checks.push({
      name,
      state: mappedState,
      required,
      url,
      startedAt: state === "queued" ? null : startedAt,
      completedAt,
      logTail: null,
      logSource: null,
    });
  }
  return checks;
}

function mergeSteps(job: Job | undefined): StatusMergeEntry["steps"] {
  if (job === undefined || job.status === "pending" || job.status === "cancelled") {
    return MERGE_STEPS.map((name) => ({ name, state: "wait" as const, detail: null }));
  }
  if (job.status === "dead") {
    return MERGE_STEPS.map((name, index) => ({
      name,
      state: "wait" as const,
      detail: index === 0 ? blank(job.lastError) : null,
    }));
  }
  if (job.status === "running") {
    return [
      { name: MERGE_STEPS[0], state: "run", detail: null },
      { name: MERGE_STEPS[1], state: "wait", detail: null },
      { name: MERGE_STEPS[2], state: "wait", detail: null },
    ];
  }
  return MERGE_STEPS.map((name) => ({ name, state: "done", detail: null }));
}

export function indexActivityRows(rows: readonly OutboxRow[]) {
  const position = new Map<OutboxRow, number>();
  const byKeyOwner = new Map<string, OutboxRow[]>();
  const bySession = new Map<string, OutboxRow[]>();
  const add = (index: Map<string, OutboxRow[]>, key: string, row: OutboxRow) => {
    const list = index.get(key);
    if (list) list.push(row);
    else index.set(key, [row]);
  };
  rows.forEach((row, at) => {
    if (row.op !== "activity") return;
    position.set(row, at);
    const parts = row.idempotencyKey.split(":");
    add(byKeyOwner, (parts[0] === "cap" || parts[0] === "fail" ? parts[1] : parts[0]) ?? "", row);
    if (row.orderingKey !== null) add(bySession, row.orderingKey, row);
  });
  return {
    for(record: WorkItemRecord, stored: readonly StoredRun[]): OutboxRow[] {
      const found = new Set<OutboxRow>([
        ...(byKeyOwner.get(record.id) ?? []),
        ...stored.flatMap((run) => byKeyOwner.get(run.id) ?? []),
        ...(record.sessionKey === null ? [] : (bySession.get(record.sessionKey) ?? [])),
      ]);
      return [...found].sort((left, right) => position.get(left)! - position.get(right)!);
    },
  };
}

export function recentAgentMessage(
  record: WorkItemRecord,
  runs: readonly StoredRun[],
  index: ReturnType<typeof indexActivityRows>,
) {
  let message: { id: number; at: string; preview: string } | undefined;
  for (const row of index.for(record, runs)) {
    if (
      row.op !== "activity" ||
      readString(row.payload, "kind") !== "thought" ||
      (message && message.id > row.createdAt)
    )
      continue;
    // Security: A shared session key alone does not identify the recipient of an update.
    if (
      !row.idempotencyKey.startsWith(record.id + ":") &&
      !runs.some((run) => row.idempotencyKey.startsWith(run.id + ":"))
    )
      continue;
    const text = readString(row.payload, "body")?.trim();
    if (text) message = { id: row.createdAt, at: iso(row.createdAt), preview: text.slice(0, 240) };
  }
  return message;
}

function activityFor(
  reads: AgentNames,
  turns: readonly StoredLinearTurn[],
  record: WorkItemRecord,
  stored: readonly StoredRun[],
  reviews: readonly ItemCommand[],
  rows: readonly OutboxRow[],
  generatedAt: string,
): StatusActivity[] {
  const lines: Array<{ at: number; line: StatusActivity }> = [];
  for (const row of rows) {
    if (!stored.some((run) => concerns(row, record, run.id))) continue;
    const body = readString(row.payload, "body")?.trim() ?? "";
    if (!body) continue;
    const kind = activityKind(readString(row.payload, "kind"));
    lines.push({ at: row.createdAt, line: { at: iso(row.createdAt), kind, text: body } });
  }
  for (const turn of turns)
    lines.push({
      at: turn.createdAtMs,
      line: {
        at: iso(turn.createdAtMs, generatedAt),
        kind: "prompt",
        text: `${turnAuthor(turn.payload)} replied.`,
      },
    });
  for (const run of stored)
    lines.push({
      at: run.createdAt,
      line: {
        at: iso(run.createdAt, generatedAt),
        kind: "system",
        text:
          run.kind === "recheck"
            ? "Closeout re-check started."
            : `${run.kind === "review" ? "Review" : "Implementation"} started with ${reads.agentName(run.agent)}.`,
      },
    });
  // Why: One review can take several commands: a question again after a bad answer, or another try.
  const rounds = new Set<string>();
  for (const { round, check, agent, startedAt } of reviews)
    if (rounds.size !== rounds.add(round).size)
      lines.push({
        at: startedAt,
        line: {
          at: iso(startedAt, generatedAt),
          kind: "system",
          text: `Review ${check} started with ${reads.agentName(agent)}.`,
        },
      });
  return lines.sort((left, right) => left.at - right.at).map((entry) => entry.line);
}

function turnAuthor(payload: string): string {
  try {
    const name = (JSON.parse(payload) as { agentActivity?: { user?: { name?: unknown } } })
      .agentActivity?.user?.name;
    return typeof name === "string" && name.trim() ? name.trim() : "Someone";
  } catch (caughtError2) {
    journalCaught(caughtError2, "provider.turnAuthor.parse", null);
    return "Someone";
  }
}

function concerns(row: OutboxRow, record: WorkItemRecord, runId: string): boolean {
  if (row.op !== "activity") return false;
  const key = row.idempotencyKey;
  if (key.startsWith(`${runId}:`) || key.startsWith(`${record.id}:`)) return true;
  if (key.startsWith(`cap:${record.id}:`) || key.startsWith(`fail:${record.id}:`)) return true;
  const body = readString(row.payload, "body") ?? "";
  return (
    record.sessionKey !== null && row.orderingKey === record.sessionKey && body.includes(record.key)
  );
}

export function pullRequest(
  record: WorkItemRecord,
  rows: readonly OutboxRow[],
  repo: string | undefined,
): StatusPullRequest | null {
  const prefix = `${record.id}:pr:`;
  const row = latest(rows, (candidate) => candidate.idempotencyKey.startsWith(prefix));
  if (row === undefined) return null;
  const number = Number(row.idempotencyKey.slice(prefix.length));
  if (!Number.isInteger(number) || number < 1) return null;
  const body = readString(row.payload, "body") ?? "";
  const matched = /https?:\/\/[^\s)]+/.exec(body)?.[0]?.replace(/[.,)]+$/, "");
  const fromBody = matched ? httpUrl(matched) : null;
  if (fromBody) return { number, url: fromBody };
  const url = repo ? hostAddress("change", { repository: repo, number }) : null;
  return url ? { number, url } : null;
}

function projectOf(
  records: readonly WorkItemRecord[],
  project: LiveStatusOptions["project"],
): StatusProject {
  return {
    name: textOr(project?.name ?? "", "Paws"),
    team: textOr(project?.team ?? "", teamFrom(records)),
    repo: textOr(project?.repo ?? "", "local"),
    workspace: project?.workspace === undefined ? null : project.workspace,
  };
}

function teamFrom(records: readonly WorkItemRecord[]): string {
  const counts = new Map<string, number>();
  for (const record of records) {
    const team = record.teamName?.trim();
    if (team) counts.set(team, (counts.get(team) ?? 0) + 1);
  }
  let best = "";
  let count = 0;
  for (const [prefix, seen] of counts) {
    if (seen > count) {
      best = prefix;
      count = seen;
    }
  }
  return best || "Paws";
}

export function itemState(state: WorkItemRecord["state"]): ItemState {
  switch (state) {
    case "planning":
    case "proposed":
      return "planning";
    case "queued":
      return "queued";
    case "running":
    case "recovering":
      return "running";
    case "awaiting_input":
      return "awaiting_input";
    case "verifying":
      return "verifying";
    case "merge_queue":
      return "merge_queue";
    case "merged":
      return "merged";
    case "completed":
      return "completed";
    case "paused":
    case "cancelled":
      return "stopped";
    case "failed":
    case "manual":
      return "needs_human";
  }
}

export function runState(record: WorkItemRecord, status: string): RunState {
  if (record.state === "awaiting_input") return "awaiting_input";
  if (record.state === "paused") return "paused";
  if (status === "lost" || record.state === "cancelled" || record.state === "failed")
    return "stopped";
  if (record.state === "verifying" || record.checkpoint?.phase === "verifying") return "verifying";
  if (
    status === "ended" ||
    record.state === "completed" ||
    record.state === "merged" ||
    record.state === "merge_queue" ||
    record.state === "manual"
  ) {
    return "done";
  }
  return "running";
}

function linkedRunId(record: WorkItemRecord, runs: readonly StatusRun[]): string | null {
  return sessionRunId(record.currentRunId, runs);
}

function sessionRunId(runId: string | null, runs: readonly StatusRun[]): string | null {
  if (runId === null) return null;
  return runs.find((run) => run.id === runId || run.attempts?.includes(runId))?.id ?? null;
}

export function publicId(record: WorkItemRecord): string {
  return textOr(record.key, record.id);
}

export function agentName(q: Pick<Q, "agentProviders">, agent: string): string {
  const trimmed = agent.trim();
  const id = trimmed.toLowerCase();
  if (!id || id === "paws") return "Paws";
  const name = agentLabel(q, id);
  return name === id ? trimmed : name;
}

function isMergeJob(queue: string): boolean {
  return queue === MERGE_QUEUE || queue.startsWith(`${MERGE_QUEUE}.`);
}

function verdictKey(itemId: string, key: string): { head: string; outcome: string } | null {
  const prefix = `${itemId}:verdict:`;
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const split = rest.lastIndexOf(":");
  if (split <= 0) return null;
  const head = rest.slice(0, split);
  const outcome = rest.slice(split + 1);
  if (!head || !outcome) return null;
  return { head, outcome };
}

function parseQuestion(body: string): { title: string; body: string; context: string } {
  const footer = "Reply with one of the options, or answer in your own words.";
  let text = body.trim();
  if (text.endsWith(footer)) text = text.slice(0, -footer.length).trim();
  const parts = text.split(/\n\n/);
  const question = parts[0]?.trim() ?? "";
  const context = parts.slice(1).join("\n\n").trim();
  const title = question.split("\n")[0]?.trim() ?? "";
  return { title, body: question || title, context };
}

function parseChecks(summary: string): StatusCheck[] {
  const checks: StatusCheck[] = [];
  for (const line of summary.split("\n")) {
    const match = /^- (.+?) \(([^)]+)\): ([A-Za-z_]+)(?: attempt \d+)?\s+[—-]\s+(.*)$/.exec(
      line.trim(),
    );
    const id = match?.[1]?.trim();
    const kind = match?.[2]?.trim();
    const state = match?.[3]?.trim();
    if (!match || !id || !kind || !state || checkState(state) === "skipped") continue;
    const detail = match[4]?.trim() ?? "";
    checks.push({
      id,
      kind: checkKind(kind),
      state: checkState(state),
      command: id,
      detail: detail || null,
    });
  }
  return checks;
}

function checkKind(kind: string): CheckKind {
  const value = kind.toLowerCase();
  if (value === "review") return "review";
  if (value === "verify") return "verify";
  if (value === "setup") return "setup";
  if (value === "evidence") return "evidence";
  if (value === "rule") return "rule";
  return "command";
}

function checkState(state: string): CheckState {
  const value = state.toLowerCase();
  if (
    value === "passed" ||
    value === "failed" ||
    value === "running" ||
    value === "pending" ||
    value === "skipped" ||
    value === "blocked" ||
    value === "exhausted"
  ) {
    return value;
  }
  return "failed";
}

function decisionOf(outcome: string): VerdictDecision | null {
  switch (outcome.toLowerCase()) {
    case "accepted":
    case "rejected":
    case "exhausted":
    case "running":
    case "blocked":
      return outcome.toLowerCase() as VerdictDecision;
    case "invalid":
    case "fix_failed":
      return "blocked";
    default:
      return null;
  }
}

function decisionFromSummary(summary: string): VerdictDecision | null {
  const line = summary.split("\n").find((entry) => entry.startsWith("Closeout:"));
  if (line === undefined) return null;
  return decisionOf(line.slice("Closeout:".length).trim());
}

function attemptOf(summary: string): number {
  const caller = intField(summary, "Caller attempt");
  if (caller !== null) return caller;
  const evaluations = intField(summary, "Evaluations");
  if (evaluations !== null) return evaluations;
  const fixes = intField(summary, "Fix attempts");
  if (fixes !== null) return fixes + 1;
  return 1;
}

function intField(summary: string, label: string): number | null {
  const value = lineField(summary, label);
  if (value === null) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return null;
  return parsed;
}

function shaField(summary: string, label: string): string | null {
  return blank(lineField(summary, label) ?? undefined);
}

function lineField(summary: string, label: string): string | null {
  const prefix = `${label}:`;
  const line = summary.split("\n").find((entry) => entry.startsWith(prefix));
  if (line === undefined) return null;
  const value = line.slice(prefix.length).trim();
  return value || null;
}

function activityKind(kind: string | null): ActivityKind {
  if (
    kind === "thought" ||
    kind === "action" ||
    kind === "tool" ||
    kind === "elicitation" ||
    kind === "system" ||
    kind === "ok" ||
    kind === "err" ||
    kind === "prompt"
  ) {
    return kind;
  }
  if (kind === "error") return "err";
  if (kind === "response") return "ok";
  return "system";
}

function latest(
  rows: readonly OutboxRow[],
  match: (row: OutboxRow) => boolean,
): OutboxRow | undefined {
  let found: OutboxRow | undefined;
  for (const row of rows) {
    if (!match(row)) continue;
    if (found === undefined || row.id > found.id) found = row;
  }
  return found;
}

function readString(payload: unknown, key: string): string | null {
  if (!isRecord(payload)) return null;
  const value = payload[key];
  return typeof value === "string" ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function iso(ms: number, fallback = new Date(0).toISOString()): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return fallback;
  return date.toISOString();
}

function blank(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "none") return null;
  return trimmed;
}

export function textOr(value: string, fallback: string): string {
  const trimmed = value.trim();
  return trimmed || fallback;
}

function httpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch (caughtError3) {
    journalCaught(caughtError3, "provider.httpUrl.toString", null);
    return null;
  }
}
