/**
 * Closeout draft 0.1 seam.
 *
 * Public surface is the frozen types, the spec pin (`SPEC_VERSION`,
 * `SPEC_COMMIT`), and the operations the gate calls: `validate`, `run`,
 * `addReview`, `decision`, and `digest`.
 */

export { SPEC_COMMIT, SPEC_VERSION } from "./types";

export type {
  Artifact,
  CandidateIdentity,
  CiCheckConclusion,
  CiProvenance,
  CiResult,
  TurnPass,
  CarriedPass,
  CommandExec,
  CommandRecord,
  CommandRunRequest,
  CommandRunResult,
  CommandRunner,
  DecisionDocument,
  DecisionItem,
  DecisionName,
  DecisionPolicy,
  DecisionWarning,
  EarlierFinding,
  EvidenceApproval,
  EvidenceApprovalMode,
  EvidenceInvalid,
  EvidenceMedia,
  EvidenceRecord,
  EvidenceSnapshot,
  EvidenceStore,
  Finding,
  Gate,
  Independence,
  ItemState,
  PolicyCommand,
  PolicyDocument,
  PolicyEvidence,
  PolicyFile,
  PolicyIdentity,
  PolicyImport,
  PolicyItem,
  PolicyPreview,
  PolicyLoadResult,
  PolicyPaths,
  PolicyReview,
  PolicyRule,
  ReviewScope,
  PolicySetupStep,
  PolicySource,
  ProducerIdentity,
  PublishedEvidence,
  ResolvedCommand,
  ResolvedEvidence,
  ResolvedPreview,
  ResolvedItem,
  ResolvedPolicy,
  ResolvedPolicyAbsent,
  ResolvedPolicyPresent,
  ResolvedRequirement,
  ResolvedReview,
  ResolvedRule,
  ResolvedSetup,
  ResolvedUnsupported,
  RerunCiMode,
  RerunPolicy,
  RetryPolicy,
  RetryScope,
  RuleOnFail,
  Reviewer,
  ReviewProducer,
  ReviewRecord,
  ReviewRequest,
  ReviewResult,
  Severity,
  SpecVersion,
} from "./types";

export { credentialSecrets, pullRequestDraftKey, usesPullRequestDraft } from "./run/env";
export type { PullRequestDraft } from "./run/env";
export type {
  CloseoutOutputStream,
  CloseoutProgress,
  CloseoutProgressIdentity,
  CloseoutProgressStep,
  CloseoutStepKind,
  CloseoutStepState,
} from "./run/progress";
export { scrubText } from "./run/scrub";
export {
  addReview,
  approvalRules,
  ciMappings,
  decision,
  digest,
  candidatePolicyDigest,
  candidatePolicyDigests,
  policyCheckPaths,
  policyFixBudget,
  mainFixBudget,
  mainNarrowAfterLines,
  mainRerun,
  type RerunCommand,
  DEFAULT_NARROW_AFTER_LINES,
  preExistingFindings,
  fixAttemptLimit,
  fixesLeft,
  mergeResultPolicyError,
  trustedMergeResultPolicyError,
  retryBaseline,
  reviewRecordsSince,
  reviewRequirements,
  policySummary,
  diskMirrorMain,
  NOT_FETCHED_MESSAGE,
  reviewRoundFindings,
  run,
  setAsideUnreadableReviews,
  trustedPolicyFiles,
  trustedMirrorMain,
  useGitReader,
  trustedChangedPaths,
  trustedOriginMain,
  trustedRootFiles,
  trustedRootFilesAt,
  trustedKnownMain,
  validate,
  visualReviewRequirements,
  workspacePolicyFiles,
} from "./facade";
export { coversAnyPath, type SinceRun } from "./since";
export { CARRIED_PREFIX, carriedMessage, POLICY_VALID_ID } from "./evaluate/evaluate";
export { POLICY_SCHEMA_SUMMARY } from "./policy/schema-summary";
export { approvalsAtHead, fixChangedPaths, samePatch } from "./published";
export { previewAccept } from "./preview";
export type { PreviewAccept, PreviewAcceptInput } from "./preview";
export {
  decodePolicyFiles,
  encodePolicyFiles,
  encodePolicyChunk,
  decodePolicyChunk,
} from "./policy/transfer";
export type { PolicyFilesLoad, RootFilesLoad } from "./policy/load";
export type {
  AddReviewInput,
  AddReviewResult,
  DecisionInput,
  DigestResult,
  PolicyDigests,
  PolicyUnreadable,
  ReviewIntake,
  RunRequest,
  ValidateResult,
  PolicySummary,
  PolicySummaryCheck,
} from "./facade";

export {
  earlierFindings,
  isPreExisting,
  loadReviewMaterial,
  parseChangedLines,
  parseLocation,
  renderEarlierFindings,
  renderReviewPrompt,
} from "./review/index";
export type { ChangedLines, FindingLocation, ReviewMaterial } from "./review/index";
export {
  createFakeReviewCommandRunner,
  createReviewCommandRunner,
  createReviewer,
  FINDING_FORMAT,
  findingsJsonSchema,
  formatFixFeedback,
  parseFindings,
  parseReviewEvents,
  reaskArgv,
  REVIEW_COMMAND_RULE,
  REVIEW_INSTRUCTIONS_BYTES,
  reviewArgv,
  reviewInstructions,
  runReviewCommand,
} from "./review/index";
export type {
  FeedbackRecord,
  InvalidReview,
  RecordedReview,
  FakeReviewCommandRunner,
  ReviewCommandAgent,
  ReviewCommandOptions,
  ReviewCommandOutcome,
  ReviewCommandReply,
  ReviewCommandRequest,
  ReviewCommandResult,
  ReviewCommandRunner,
  ReviewerOptions,
  ReviewRunResult,
} from "./review/index";

export type { PawsCommandRunner, LoggedCommandRequest } from "./run/exec";
export { CommandWithheldError } from "./run/exec";
export { storedProofScenarios, stdoutProofScenarios } from "./run/proof-scenarios";
export {
  PROBE_TIMEOUT_SECONDS,
  executeProbe,
  probeArgv,
  probeArtifactPath,
  writeProbeLog,
} from "./run/probe";
export type { ProbeExecution, ProbeRunner, ProbeRunRequest, ProbeRunResult } from "./run/probe";
export type { CloseoutCommandPort } from "./run/run";
export {
  createCloseoutSession,
  type SessionCommandResult,
  type SessionRuleResult,
  type CloseoutSession,
  type CloseoutSessionOptions,
  type CloseoutSessionEvent,
  type CloseoutSessionCheck,
  type CloseoutFocus,
} from "./session";
export { useEvidenceRecordObjects } from "./evidence/index";
export type { EvidenceRecordObjects } from "./evidence/index";
export { runTestCheck, type FailedTest, type TestAdapter, type TestPlan } from "./tests";
