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
export type { IssueBrief, WorkBrief, AcceptanceSnapshot } from "./brief";
export {
  INFERENCE_PROTOCOLS,
  isInferenceAddress,
  type InferenceProtocol,
  type InferenceHelpers,
  type HelperPost,
  type HelperReply,
  type HelperOperation,
  type HelperFailure,
  type GenerateHelper,
  validInferenceHelpers,
} from "./inference-protocol";
export { sameModel, type ModelFamily } from "./same-model";
export { fixesLine, publishedPullRequestBody, pullRequestBody } from "./change-text";
export { isIssueKey, isClosingLine, LINEAR_PROVIDER, type IssueRef } from "./identity";
export {
  closesIssue,
  PAWS_KEY_PREFIX,
  pawsKey,
  pawsKeyPrefixCandidates,
  pullRequestTitleFor,
  WORK_KEY_FORMAT,
} from "./paws-key";
export {
  ISSUE_CLOSED_OUTCOMES,
  type ConnectionChangedEvent,
  type IssueClosedEvent,
  type IssueClosedOutcome,
  type SourceIssue,
} from "./source-events";
export { PROPOSED_PRIORITIES, CODE_NEEDS_REPOSITORY, type ProposedPriority } from "./task";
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
  TERMINAL_WORK_ITEM_STATES,
  WORK_ITEM_EVENTS,
  WORK_ITEM_STATES,
  holdsSlot,
  lifeOf,
  isOpen,
  saidOf,
  isBlockerSatisfied,
  isTerminalWorkItemState,
  isAt,
  isOver,
  whereOf,
  OPEN_PLACES,
  UNDER_WAY,
  OVER,
  statesAt,
  isOverAt,
  PLACES,
  placeOf,
} from "./states";
export {
  WORK_LIVES,
  WORK_REASONS,
  WORK_STEPS,
  type Said,
  type WorkLife,
  type WorkStep,
} from "./work-said";
export type { Where, Work, WorkAt, WorkItemEvent, WorkItemState } from "./states";
export {
  COMPLETE_WITHOUT_CHANGE,
  NOTHING_TO_PUBLISH_REASON,
  DELIVERIES,
  isLocalRepository,
  type Delivery,
  type LocalRepositoryId,
} from "./delivery";
export { POLICY_OUTAGE_REASONS, policyOutageCause, type PolicyOutageReason } from "./policy-outage";
export {
  RESTART_REASONS,
  WORK_ITEM_EVENT_KINDS,
  type RestartReason,
  type WorkItemEventKind,
} from "./item-events";
export * from "./workflow-states";
export * from "./issue-vm-states";
export * from "./closeout-states";
export * from "./shown-states";
export { PLUGIN_KINDS, type PluginKind } from "./plugin-kinds";
export {
  TURN_BEGINS,
  WORK_ITEM_EDGES,
  isWorkPlace,
  movesOf,
  type Moved,
  stepOf,
  stepsAt,
  takesEvent,
  transition,
  workAtPlace,
  type WorkPlace,
} from "./transition";
export {
  BLOCK,
  RUN_MOVES,
  STEP_MOVES,
  assertRunMove,
  assertStepMove,
  blockOf,
  list,
  namesOf,
  wantsMerge,
  workStepOf,
  type Block,
  type StepsOfWork,
} from "./work-steps";
export {
  RUN_KINDS,
  RUN_STATUSES,
  type BypassRequest,
  type Checkpoint,
  type CheckpointPhase,
  type RunKind,
  type RunStatus,
} from "./types";
export { FakeClock, systemClock, type Clock } from "./clock";
export { sleep, untilAborted } from "./sleep";
export { mapText, storable, storableJson } from "./storable";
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
  TIME_STAGES,
} from "./caps";
export { CommandBus, parseWorkCommand, type WorkCommand } from "./commands";
export { WAKE_GAP_MS } from "./limits";
export { JOB_KIND, MERGE_WORK, OUTBOX_ACTIVITY, isMergeWork } from "./kinds";
export {
  decideStartup,
  hasVerificationCandidate,
  isAwake,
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
  CommitAttributionRejected,
  commitAttributionCheck,
  commitUsesAppBot,
  commitCoauthorTrailers,
  commitSessionTrailer,
  sessionTrailer,
  identityViolationText,
  rejectedAttribution,
  REJECTED_COMMITS,
  commitPolicyMessage,
  policyCoauthors,
  policyPullRequestCredit,
  validateCommitAttribution,
  assertDescendsFromAny,
  type CommitAttribution,
  type GitCommitPolicy,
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
  CloseoutWaiting,
  TurnAway,
  type FollowedTurn,
  type PausedTurn,
  RunnerModelUnavailable,
  type RunnerAccountLimit,
  ReviewerModelConflict,
  RunnerSetupRequired,
  RunnerUnavailableError,
  RunnerBlockedError,
  type AgentSignInNeed,
  type RunnerSetupNeed,
  AgentServiceError,
  formatBytes,
  normalizeFailure,
  HostDiskFullError,
  RecoveryBudgetExhausted,
  recoveryBudgetIn,
  type RecoveryStop,
  hostDiskFullReason,
  isDiskFullText,
  isHostDiskFull,
  isFailedCall,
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
export { githubQueueLine, mergeQueueLine, ordinal, OWNER_CAP_WAIT, queueLine } from "./queue-line";

export {
  journal,
  journalCaught,
  journalItemId,
  journalReason,
  journalRejection,
  setJournalItemSource,
  setJournalSink,
} from "./journal";
export {
  errorSummary,
  isTransientDatabaseError,
  isUniqueViolation,
  withPostgresReason,
} from "./error-summary";
export { startPhaseClock } from "./start-phases";
export {
  BUILT_IN_HIGH_RISK_GLOBS,
  RULE_FILE_PATHS,
  classifyRisk,
  loadedRuleFiles,
  ruleFolderPaths,
  HIGH_RISK_GLOBS_MAX,
  RULE_FILE_CHOICE_CHANGED,
  WORKFLOW_FILES,
  classifyRuleFiles,
  highRiskGlobError,
  riskCarryOverReason,
  riskLine,
  type RiskClassification,
  type RiskMatch,
  type RuleFileGlob,
  type RiskTier,
} from "./risk";
export { routeFits } from "./route";
export { reviewFindingKey, VERIFY_STAGE_PREFIX } from "./review-finding";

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
export { USAGE_LIMIT_RETRY_MS, usageLimitCause, usageLimitNotice } from "./quota";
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
export { parseGitHubRemote } from "./repository-url";
export {
  hostAddress,
  hostAddressesOf,
  hostedRepository,
  readHostAddress,
  useHostAddresses,
  type HostAddresses,
} from "./host-address";
export { CodeHostError, isCodeHostError } from "./code-host-error";
export {
  IssueSourceRateLimit,
  isIssueSourceRateLimit,
  issueSourceRateLimitIn,
} from "./issue-source-rate-limit";
export * from "./merge-wait";
export * from "./closeout-result";
export * from "./slot-wait";
export * from "./waits";
export * from "./hold-line";
export * from "./approval";
export { inertMarkdown } from "./inert-markdown";
export * from "./occurrence";
