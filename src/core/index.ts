export const SUPPORTED_AGENTS = ["claude", "codex", "opencode"] as const;
export type SupportedAgent = (typeof SUPPORTED_AGENTS)[number];
export const isSupportedAgent = (id: string): id is SupportedAgent =>
  SUPPORTED_AGENTS.some((agent) => agent === id);
/* Why: Paws needs a stored sign-in to place work of these agents. */
export const CENTRAL_SIGN_IN_AGENTS: readonly string[] = ["claude", "codex"];
export function isRoutedAccount(agent: string, method: string | null, modelPin: string | null) {
  return (
    modelPin !== null || ((agent === "claude" || agent === "codex") && method === "openrouter")
  );
}
export function evidenceModel(
  identity: { provider: string; model: string } | undefined,
  requested?: string | null,
) {
  return identity?.model ?? requested ?? null;
}
export {
  AGENT_LOCKFILE_LIMIT,
  lockedVersion,
  readAgentLockfile,
  type LockedPackage,
} from "./agent-lockfile";
export type { IssueBrief, WorkBrief } from "./brief";
export {
  INFERENCE_PROTOCOLS,
  isInferenceAddress,
  type InferenceProtocol,
} from "./inference-protocol";
export { MODELS_DEV_URL } from "./models-dev";
export { sameModel } from "./same-model";
export { fixesLine, publishedPullRequestBody, pullRequestBody } from "./change-text";
export { isIssueKey, isClosingLine, LINEAR_PROVIDER, type IssueRef } from "./identity";
export {
  closesIssue,
  PAWS_KEY_MAX,
  PAWS_KEY_PREFIX,
  pawsKey,
  pawsKeyPrefixCandidates,
  pullRequestTitleFor,
  WORK_KEY_FORMAT,
} from "./paws-key";
export {
  type ConnectionChangedEvent,
  type IssueClosedEvent,
  type IssueClosedOutcome,
  type SourceIssue,
} from "./source-events";
export {
  PROPOSED_PRIORITIES,
  CODE_CHANGES_ONLY,
  CODE_NEEDS_REPOSITORY,
  type ProposedPriority,
} from "./task";
export { validateSubIssueDrafts, type FiledSubIssue, type SubIssueDraft } from "./plan";
export {
  checkSubIssueSections,
  parseSubIssue,
  renderSubIssue,
  type SubIssueSections,
} from "./sub-issue-format";
export {
  parseRemainingParts,
  parseRemainingSubIssues,
  remainingPartDrafts,
  withLeftForLater,
  type RemainingPart,
} from "./remaining";
export type {
  CandidateRepository,
  RepositoryBinding,
  RepositoryHints,
  RepositorySuggestion,
} from "./repository";
export type {
  DependencyEdge,
  EpicSnapshot,
  IssueSchedulingMetadata,
  SubIssue,
} from "./issue-snapshot";
export type {
  ActionDetails,
  ActivityKind,
  ProgressUpdate,
  SelectOption,
  SessionPlanStep,
  SessionUpdate,
  SessionUrl,
} from "./session-update";
export {
  BLOCKING_QUESTION_EVENT,
  IN_FLIGHT_ITEM_STATES,
  TERMINAL_WORK_ITEM_STATES,
  WORK_ITEM_EVENTS,
  WORK_ITEM_STATES,
  holdsExecution,
  isBlockerSatisfied,
  isTerminalWorkItemState,
} from "./states";
export type { WorkItemEvent, WorkItemState } from "./states";
export {
  COMPLETE_WITHOUT_CHANGE,
  NOTHING_TO_PUBLISH_REASON,
  DELIVERIES,
  isLocalRepository,
  type Delivery,
  type LocalRepositoryId,
} from "./delivery";
export { RESTART_REASONS, type RestartReason, type WorkItemEventKind } from "./item-events";
export { WORK_ITEM_EDGES, transition } from "./transition";
export type { Checkpoint, RunKind, RunStatus } from "./types";
export { FakeClock, systemClock, type Clock } from "./clock";
export { sleep } from "./sleep";
export {
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_CAP_MS,
  DEFAULT_LEASE_MS,
  retryBackoffMs,
} from "./backoff";
export {
  DEFAULT_MAX_AWAKE_MS,
  agentStage,
  awakeCapReached,
  stageLimits,
  stageReached,
  capActivityText,
  formatAwakeBreakdown,
  timeLimitQuestion,
  unacceptedTimeLimitQuestion,
  TIME_LIMIT_EXTENSION_MS,
  TIME_LIMIT_CONTINUE,
  TIME_LIMIT_MERGE,
  TIME_LIMIT_OPTIONS,
  TIME_LIMIT_VERIFYING_REASON,
  TIME_LIMIT_IN_TURN_CLOSEOUT_REASON,
  UNACCEPTED_TIME_LIMIT_OPTIONS,
  type AwakeBreakdown,
  type StageLimits,
  type TimeStage,
} from "./caps";
export { CommandBus, parseWorkCommand, type WorkCommand } from "./commands";
export { WAKE_GAP_MS } from "./limits";
export { JOB_KIND, MERGE_WORK, OUTBOX_ACTIVITY, isMergeWork } from "./kinds";
export { RETIRED_AGENT_NAMES } from "./retired-agents";
export {
  decideStartup,
  hasVerificationCandidate,
  isAwakeItemState,
  awakeCategory,
  countsAwakeTime,
  type AwakeCategory,
  type StartupDecision,
} from "./recovery";
export { handoffNote } from "./handoff";

export {
  appBotCommitIdentity,
  appCommitBot,
  commitIdentityEnv,
  type MemberGitHubIdentity,
  type AppBotIdentity,
  type GitCommitIdentity,
} from "./commit-identity";
export { repositoryIdOf } from "./repository-access";
export type {
  CommitBot,
  GitAccess,
  HostAnswer,
  RepositoryAccess,
  RepositoryId,
} from "./repository-access";

export {
  candidateBases,
  CHECKPOINT_COMMIT_MESSAGE,
  checkpointRef,
  checkpointStart,
  cleanMainMerge,
  COAUTHOR_REJECTION,
  commitAttributionCheck,
  commitUsesAppBot,
  commitCoauthorTrailers,
  IDENTITY_REJECTION,
  commitPolicyMessage,
  policyCoauthors,
  storedCommitBot,
  storedCommitPolicy,
  policyPullRequestCredit,
  validateCommitAttribution,
  assertDescendsFromAny,
  type GitCommitPolicy,
  type StoredGitCommitPolicy,
} from "./commit-policy";

export { delegationHasOpenWork, delegationIssueIdSql, parentTaskKeySql } from "./delegation";

export {
  PawsShutdown,
  RunnerCommandRejectedError,
  RunnerSlotsBusyError,
  UserFacingError,
} from "./user-facing-error";
export {
  AgentHungError,
  RemoteRunTimedOut,
  HANG_ASK_AFTER,
  MAX_STARTUP_RETRIES,
  MAX_TRANSIENT_RETRIES,
  RUNNER_CAPACITY_WAIT_MS,
  RunnerCapacityWait,
  RUNNER_UPGRADE_WAIT_MS,
  RunnerUpgradeWait,
  RunnerModelUnavailable,
  type RunnerAccountLimit,
  ReviewerModelConflict,
  RunnerSetupRequired,
  RunnerUnavailableError,
  RunnerBlockedError,
  RunnerRepositoryRefused,
  type RunnerRepositoryRefusal,
  type RunnerSetupNeed,
  AgentServiceError,
  formatBytes,
  normalizeFailure,
  HostDiskFullError,
  RecoveryBudgetExhausted,
  recoveryBudgetIn,
  type RecoveryStop,
  hostDiskFullReason,
  isAgentServiceError,
  isDiskFullText,
  isHostDiskFull,
  isTransient,
  placementWaitMs,
  resumeRetrySpreadMs,
  isTransientGitError,
  retryNote,
  retryAfterMs,
  SavedWorkNotOnBranch,
  SavedWorkRewritten,
  transientRetryDelayMs,
} from "./failure";
export { mergeQueueLine, ordinal, queueLine } from "./queue-line";
export {
  HOOK_AGENTS,
  HOOK_EVENTS,
  HOOK_EVENT_LABELS,
  HOOK_TIMEOUT_DEFAULT_SECONDS,
  WORKSPACE_HOOK_LIMIT,
  workspaceHookProblem,
  type HookAgent,
  type HookEvent,
  type WorkspaceHook,
} from "./hooks";

export {
  journal,
  journalCaught,
  journalItemId,
  journalReason,
  journalRejection,
  setJournalSink,
} from "./journal";
export { errorSummary, isTransientDatabaseError, withPostgresReason } from "./error-summary";
export { startPhaseClock } from "./start-phases";
export {
  HIGH_RISK_GLOBS_MAX,
  HIGH_RISK_PATHS_FILE,
  HIGH_RISK_PATHS_FILE_MAX_BYTES,
  classifyRiskByList,
  highRiskGlobError,
  parseHighRiskPathsFile,
  riskCarryOverReason,
  riskLine,
  type RiskClassification,
  type RiskMatch,
  type RiskTier,
} from "./risk";
export { routeFits } from "./route";
export { findingPlace, reviewFindingKey, type ReviewFindingStatus } from "./review-finding";

export {
  BRIEF_PLACEHOLDERS,
  briefValues,
  briefSectionSizes,
  briefTemplateProblem,
  defaultBriefTemplate,
  renderWorkContext,
  type WorkContextInput,
} from "./brief-template";
export { renderWorkBrief } from "./render-brief";

export {
  OUT_OF_MEMORY_MOVE_BODY,
  OUT_OF_MEMORY_REASON,
  OUT_OF_MEMORY_RETRY,
  OUT_OF_MEMORY_RETRY_BODY,
  OUT_OF_MEMORY_STOP,
  RETRY_NEW_VM,
  RUNNER_OVERLOADED_REASON,
} from "./out-of-memory";
export {
  apiKeyUsedUp,
  quotaSignal,
  USAGE_LIMIT_RETRY_MS,
  usageLimitCause,
  usageLimitNotice,
  type QuotaSignal,
} from "./quota";
export { cleanLogLines, logTail } from "./check-log";
export { mapLimited } from "./map-limited";
export { ULID_PATTERN, ulid } from "./ulid";
export { assertQuestionOwner, StaleQuestionOwner } from "./question-owner";
export {
  blockerLabelHold,
  type BlockerHold,
  isRepositoryName,
  repositoryMentions,
  MAX_WORK_ITEM_PROJECT_LENGTH,
  workItemLabels,
  workItemProject,
  workItemSourceLabels,
  workItemSourceRef,
  type WorkItemProject,
} from "./work-scope";
export type { VmCapacity, VmRate, VmSize, VmCatalogue, VmProviderCatalogue } from "./vm-catalogue";
export { branchForIssue, squashCommitMessage } from "./branch-names";
export { cachedRepositoryPermission, type RepositoryPermission } from "./repository-permission";
export { githubHttpsUrl, parseGitHubRemote } from "./repository-url";
export { CodeHostError, isCodeHostError } from "./code-host-error";
export { IssueSourceRateLimit, isIssueSourceRateLimit } from "./issue-source-rate-limit";
