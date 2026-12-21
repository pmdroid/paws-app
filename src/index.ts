import { openHetznerUiProfile } from "./issue-vm";
import { mcpConnectionLive } from "./mcp-oauth";
import { verifyVmWorkspaceAdmin, type VmPluginSettings } from "./settings";
import { workspaceWebhookDeliverer } from "./workspace-webhooks";
import { registerCostExport } from "./cost-export";
import { registerInfraCosts } from "./infra-costs";
import { revokeTokensInText } from "./mcp-oauth";
import { assetPath, buildVersion, compiled } from "./assets";
import { checkApiKey, checkClaudeToken, createAccountUsage, createAgentAuth } from "./agent-auth";
import {
  browserSetupRuntime,
  forgetSetupToken,
  resolveLinearClient,
  SETUP_TOKEN_FILE,
  setupLink,
  setupToken,
} from "./onboarding";
import {
  createFindingGrouping,
  registerFindingGrouping,
  workspaceGroupingSources,
} from "./finding-groups";
import { shutdownPaws, stopPawsComponents } from "./shutdown";
import { journalCaught } from "./journal";
import { startWorkFromIssue } from "./work-start";
import { handleUnhandledRejection } from "./process";
import { startBrowserOnboarding } from "./onboarding-start";
import { createBrowserOnboarding } from "./onboarding";
import { runRunnerCli } from "./runner-cli";
import { createAccountManagement } from "./account-management";
import { join } from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { createOnboardingReadiness } from "./onboarding-readiness";
import {
  createMemberVmHttp,
  createMemberVmProvisioning,
  chooseVmProvider,
  usableVmProvider,
  registerMemberVmDeleteJob,
  registerMemberVmJob,
  type VmProviderUsabilitySource,
} from "./member-vm";
import {
  boatKeyCheck,
  createVmProviderChecks,
  exeDevKeyCheck,
  VM_PROVIDER_CHECK_EVERY_MS,
  VM_PROVIDER_CHECK_JOB,
} from "./vm-provider-checks";
import {
  createBoat,
  createExeDev,
  isProvisioningError,
  ProvisioningError,
  exeDevTokenReader,
  tailscaleAuthKeyReader,
  latestRunnerRelease,
  type ExeDev,
  type ExeDevBootstrap,
  type VmProvider,
  type BoatProvider,
} from "./provisioning";
import {
  envelopeSubkey,
  moveCredentialGrants,
  loadSecretKey,
  readSecretFile,
  saveSecret,
  secretFileExists,
  storeSecretKeys,
  useDatabaseSecrets,
  completeSecretStart,
  migrateAgentCredentials,
  openSecret,
  readAgentCredentialSteps,
  sealSecret,
} from "./credentials";
import { ArtifactRejectedError, mirrorPath } from "./acp";
import { createRunnerModelCatalog, repositoryProfileSteps } from "./runner-models";
import {
  createRepositoryVmReader,
  readMirrorRepositoryConfig,
  resolveRepositoryMergeSettings,
  type RepositoryConfigReader,
} from "./repository-config";
import { useGitReader } from "./closeout-spec";
import { useEvidenceRecordObjects } from "./closeout-spec";
import {
  closeoutRecordObjects,
  createEvidenceStore,
  EvidenceRejectedError,
  uploadLocalCloseoutEvidence,
  uploadLocalEvidence,
  closeoutLogStorage,
  uploadLocalCloseoutLogs,
  removeEvidenceFile,
  type EvidenceObjects,
} from "./evidence";
import {
  createS3RunFileObjects,
  createS3RunnerFileObjects,
  withSealedRunFileObjects,
} from "./run-files";
import {
  ensureLayout,
  LINEAR_WORKSPACE_REQUIRED,
  databaseUrlOf,
  roleOf,
  importLegacyGitHubApp,
  loadRuntime,
  startupSettings,
  resolveAgentProfiles,
  loadEnv,
  loadSettings,
  issueVmSettings,
  patchIssueVmPluginOptions,
  linearSessionDetail,
  readSettingSections,
  ignoredAgentDefaults,
  MEMBER_VM_PROVIDERS,
  memberVmKeyReadable,
  readMemberVmSizes,
  readVmProviderToken,
  experimentalSettings,
  resolveTimeLimits,
  loadRunnerRoles,
  loadRunnerUrl,
  pawsPaths,
  readMergeSettings,
  readQueueSettings,
  MERGE_OVERRIDES_IGNORED,
  signInModeOf,
  useSettingsStore,
  SETTINGS_CONVERSION,
  SETTINGS_SECTIONS,
  type EnvSource,
  type PawsEnv,
  type PawsPaths,
  type RuntimeConfig,
} from "./config";
import {
  type LinearCommand,
  type GitCommitPolicy,
  type Clock,
  connectionChangeResetsAccess,
  isTransient,
  JOB_KIND,
} from "./core";
import {
  workspaceMemberUsable,
  enqueueCommandSteps,
  getWorkItemSteps,
  listRepositoryCandidatesSteps,
  journal,
  getWorkItemRepositoryChoiceSteps,
  getWorkItemRepositoryAnswerSteps,
  getTaskModeSteps,
  taskRequiresRepositorySteps,
  listWorkItemsSteps,
  countLinearRequest,
  linearBudgetStore,
  UnknownDatabaseError,
  claimSettingSteps,
  readSettingSteps,
  updateSettingSteps,
  convertConfigSettingsSteps,
  settingSectionsStore,
  openPawsStore,
  duplicateAgentAccountsSteps,
  PgliteInUseError,
  type PawsStore,
  prepareShutdown,
  COMMAND_DELIVERY_MS,
  bindInstance,
  INSTANCE_HEARTBEAT_MS,
  roleComponents,
  roleRunsJobs,
  RUN_TAKEOVER_JOB,
  RUN_TAKEOVER_MS,
  refreshRepositoryCatalog,
  startLoops,
  submitCommand,
  type JobLoop,
  type WorkItemRecord,
  type IssueVmProvider,
  type Q,
  runnerHasCapacitySteps,
  workspaceMemberSteps,
  issueVmSpendSettingsSteps,
  saveIssueVmSpendSettingsSteps,
  enabledRunnerIdsSteps,
  listWorkspaceIds,
  missingSnapshotTargetsSteps,
  webhookIntakeItemSteps,
  keepTaskLinearReadSteps,
  applyLinearIssueLabelsSteps,
  applyLinearIssueProjectSteps,
  applyLinearUserChangeSteps,
  commandInstance,
  delegatedLinearUserIdSteps,
  CLOSEOUT_POLICY_REFRESH,
  enqueueCloseoutPolicyRefresh,
  githubConnectionSteps,
  enqueueJobOnce,
  shortenRecurringJob,
  maintainPglite,
  jobRunAtByKeySteps,
  getLinearSessionAccessSteps,
  getLinearSessionInstallationSteps,
  getLinearSessionSteps,
  getPullRequestDraftSteps,
  getWorkItemRepositorySteps,
  getWorkspaceSteps,
  listSkillsSteps,
  openDelegationWorkspaceIdSteps,
  submitCommandSteps,
  workItemForSessionSteps,
  workspaceForOrganizationSteps,
  claimLinearDeliverySteps,
  effectiveLinearPluginPathSteps,
  recordLinearWatchSteps,
  workspaceLinearMemberSteps,
  latestCloseoutProgressMarkerSteps,
  listWorkspaceMembersSteps,
  syncSteps,
  workspaceUserLinearIdSteps,
  type Db,
  clearUsagePausesSteps,
  emitJobReady,
  heartbeatInstanceSteps,
  isLinearAppRevokedSteps,
  jobInstanceElsewhereSteps,
  recoverOnStartup,
  registerInstanceSteps,
  runPendingJobNowSteps,
  runRunnerAvailability,
  stopInstanceSteps,
  takeOverGoneRuns,
  enqueueRunnerSetupChecks,
  type Steps,
  githubBlobCache,
  memberVmProviderId,
  observeDb,
  onCommittedTransition,
  standaloneWorkspace,
} from "./db";
import {
  METRICS_FLUSH_EVERY_MS,
  QUEUE_DEPTH_EVERY_MS,
  QUEUE_DEPTH_JOB,
  flushMetrics,
  observeDbCalls,
  recordDuration,
  recordQueueDepths,
  setGauge,
} from "./metrics";
import { doctorChecks, realProbe } from "./doctor";
import type { IssueProviderInstance, IssueSource, PluginInstallation } from "./plugins";
import {
  authorizeWorkspaceMemberByEmail,
  createIssueIntake,
  type IssueIntakeHandlers,
} from "./issue-intake";
import { createIssueSources } from "./issue-sources";
import {
  ALERTS_EXPORT_EVERY_MS,
  ALERTS_EXPORT_JOB,
  createDeployLagCheck,
  deployLagUnavailable,
  exportAlerts,
  readAlertExportWorkspaceId,
  runningDeployIncludes,
} from "./alerts";
import { runInstallCli } from "./installer";
import {
  createGitHubTokenProvider,
  createGitHubInstallationCheck,
  createWorkspaceGitHubActivation,
  type ActiveGitHubApp,
  type GitHubTokenProvider as AuthTokenProvider,
} from "./auth";
import {
  checkRepositoryWriteAccess,
  checkRepositoryReadAccess,
  createFetchGitHubClient,
  createRunnerReleaseLookup,
  repositoriesRequiringUpToDate,
  listAppRepositories,
  createGitHubApp,
  revokeInstallationToken,
  githubHttpsUrl,
  createGitHubGitReader,
  createGitHubSnapshotReader,
  branchContains,
  githubSourceRepository,
  parseGitHubRemote,
  readRef,
  readCommit,
  useGitTempDirectory,
  usePublicationRepositories,
  type GitHubBinding,
  type GitHubTokenProvider,
  cachedRepositoryPermission,
  readCollaboratorPermission,
} from "./github";
import { startHost, createLagWatchdog, createProcessMetrics } from "./host";
import { recoverRunnerWorkStall } from "./runner-work";
import {
  checkRedelegation,
  createInboxStore,
  REDELEGATION_CHECK_DELAY_MS,
  linearBudgetIsLow,
  linearCaller,
  linearCallerFor,
  linearItem,
  openLinear,
  importLinearTokenFile,
  createLinearAuth,
  createLinearSource,
  gateLinearSource,
  isLinearSourceInstance,
  type LinearAuth,
  linearNeedsReconnect,
  readStoredToken,
  linearConnectionChangedEvent,
  linearIssueClosedEvent,
  parseLinearAdministration,
  parseLinearIssueClosed,
  parseLinearIssueLabelsChange,
  parseLinearIssueProjectChange,
  parseLinearUndelegation,
  parsePolledUndelegation,
  parseLinearUserChange,
  cacheLinearMemberships,
  isLinearSource,
  sessionCreatedKey,
  type AcceptedLinearEvent,
  type TrackerAdapter,
  webhookIssue,
  LinearIntakeRefusedError,
  type HootIssueScope,
  type IntakeDecision,
  POLL_DUE_CURSOR,
  POLL_INTERVAL_FAILING_MS,
  type LinearRunning,
  createLinearPathRouter,
  LINEAR_ISSUE_PROVIDER,
} from "./linear";
import {
  acceptGitHubDelivery,
  itemCiJob,
  type PullCommentFilter,
  attachOrchestrator,
  refreshCloseoutPolicySummary,
  reportIssueVmPhaseSteps,
  createLinearArtifactReader,
  repositoryAtPath,
  repositoryAnswer,
  LinearTaskAccess,
  authorizeLinearTask,
  handleLinearAdministration,
  closeClosedIssueTasks,
  FAILED_ISSUE_SWEEP_JOB,
  FAILED_ISSUE_SWEEP_MS,
  sweepFailedIssues,
  stopUndelegatedIssue,
  refreshLinearNotificationContext,
  type Orchestrator,
  type OrchestratorOptions,
  type RepositoryBinding,
  type GitHubDenial,
  type GitHubIntegration,
  teamMemberDenialSteps,
  teamRepositoryDenial,
  riskGateOn,
  RISK_GATE_NEEDS_PUBLIC_URL,
  POLICY_BLOCK_CHECK_JOB,
  POLICY_BLOCK_CHECK_MS,
  HAND_MERGE_SWEEP_JOB,
  HAND_MERGE_SWEEP_MS,
  repositoryGrant,
  recordMissingProjectTeams,
  createRepositoryGit,
  importLinearUploadManifests,
  backfillRunProfiles,
  repositoryCommentFilter,
} from "./loop";
import {
  PROBE_COLLECT_JOB,
  createProbeCollection,
  handleProbeCollectionRequest,
  probeCollectionAllowedSteps,
} from "./probe-collector";
import {
  handleLinkAskAnswer,
  handleSessionTimeline,
  handleNeedsInput,
  handleQuestionAnswer,
  QUESTION_ANSWER_JOB,
  runQueuedAnswer,
} from "./questions";
import {
  handleSessionMessage,
  runQueuedSessionMessage,
  SESSION_MESSAGE_JOB,
} from "./session-controls";
import { createFindingIssueRoute } from "./finding-issues";
import { dashboardUrl } from "./dashboard-links";
import {
  BLOCKED_RELATIONS_POLL_MS,
  createBlockerCheckRoute,
  createItemReconciler,
  createRelationsPolls,
  createParentDelegations,
  createPublicationGate,
  createPublicationReadiness,
  RELATIONS_POLL_MS,
  liftCheckHoldsSteps,
  liftStartupPausesSteps,
  mainCommitRepository,
} from "./intake";
import { createExecutionControls, EXECUTION_CONTROL_JOB } from "./execution-controls";
import { createSessionMirror, sessionPageActs } from "./session-mirror";
import {
  createIssueVmDrivers,
  createHetznerIssueVmRuntime,
  DEFAULT_MONTHLY_LIMIT_USD,
  enabledIssueVmProviders,
  issueVmProviderVmId,
  createIssueVmSweep,
  ISSUE_VM_ADVANCE_JOB,
  ISSUE_VM_SWEEP_EVERY_MS,
  ISSUE_VM_SWEEP_JOB,
  issueVmAdvanceJobVm,
  canCreateIssueVmSteps,
  issueVmPlacementSteps,
  type IssueVmDrivers,
} from "./issue-vm";
import {
  createAdmission,
  registerScheduler,
  workspaceAdmitsStarts,
  saveSchedulingContextSteps,
  type StoredSessionMove,
} from "./scheduler";
import {
  createRunnerPlacement,
  createRunnerPlacementBrowser,
  itemOwnerEligibleRunnerSteps,
  itemOwnerHasEligibleRunnerSteps,
  itemRunnerVerdictsOutcomeSteps,
  itemRunnerVerdictsSteps,
  ownRunnerFreeSteps,
  createRunnerHostRefusals,
  itemOwnerRunnerSetupNeedSteps,
  itemOwnerScopeSteps,
  itemRepositoryAllowedOnSteps,
  itemRepositoryRefusalsSteps,
  itemRepositoryRunnerSteps,
} from "./runner-placement";
import { releaseVersionFromPath } from "./runner-protocol";
import {
  createHootIntegration,
  createIssueVmDebug,
  loadHootIntegration,
  parseIssueVmDebugScope,
  startServer,
} from "./server";
import { activeAgentFleet, activeRunnerReadiness, linearWebhookSecret } from "./settings";
import {
  createLocalRetroArtifactObjects,
  createRetroArtifacts,
  createSharedRetroArtifactObjects,
  retroReaderAccessSteps,
  withRetroReaderIndexes,
} from "./retros";
import { createStorageUsage } from "./storage-usage";
import {
  TRACES_EXPORT_EVERY_MS,
  TRACES_EXPORT_JOB,
  createTelemetry,
  exportItemTraces,
  itemTransitionLogs,
  readTelemetrySettings,
  telemetryHeader,
} from "./telemetry";
import { handleVmHostRunnerRequest } from "./vm-hosts";
import { sweepTemporaryFiles } from "./storage-cleanup";
import { createCostsHandler } from "./costs";
import { createRunnerHostMetrics } from "./runner-host-metrics";
import { createImprovementsHttp, improvementJobs } from "./improvements";
import { itemReviews } from "./dashboard";
import {
  createSkillResolver,
  createSkillUpdates,
  repairSkillBundles,
  SKILL_BUNDLE_LIMIT,
  SKILL_UPDATE_INTERVAL,
} from "./skills";
import { createAgentCatalog, createNpmRegistry } from "./agent-catalog";
import { AGENT_UPDATES_JOB, AGENT_UPDATES_TICK_MS, createAgentUpdates } from "./agent-updates";
import {
  loadPublicTls,
  loadRunnerTls,
  publicTlsProxy,
  validatePublicTls,
  reloadPublicTls,
  PUBLIC_TLS_RESTART_EXIT,
} from "./deployment";
import {
  canAct,
  isWorkspaceAdmin,
  startWorkspaceAccess,
  delegatorCommitCredit,
  delegatorPullRequestToken,
  createWorkspaceAssignments,
  createWorkspaceMemberSync,
  WORKSPACE_MEMBER_SYNC_EVERY_MS,
  WORKSPACE_MEMBER_SYNC_JOB,
  type WorkspacePrincipal,
} from "./workspace";
import {
  ensureRunnerCoordinator,
  openRunnerCoordinator,
  openRunnerServices,
  type RunnerHttp,
  type RunnerRepositoryAccessOptions,
  type RunnerServiceOptions,
  type RunnerServices,
} from "./runner-coordinator";
import { createRunnerSessionMoves } from "./runner-control";
import { memberVmRunnerControl } from "./member-vm-control";
import { moveWorkItemFilesToObjects } from "./work-files";
import { cacheRepositoryCredentials } from "./runner-repository-access";
import { rebaseCommitTitle, rebaseOnRunner } from "./runner-repository-commands";
import {
  encryptRunnerEvents,
  loadRunnerEventKey,
  pruneCloseoutLogs,
  pruneLoopQueues,
  pruneRunnerEvents,
  pruneRunnerTables,
  RUNNER_EVENT_ENCRYPT_JOB,
  RUNNER_EVENT_KEY_FILE,
  RUNNER_EVENT_PRUNE_EVERY_MS,
  RUNNER_EVENT_PRUNE_JOB,
  runnerTurnWaitHandler,
} from "./runner-work";
import {
  encryptRunnerTranscripts,
  loadRunnerTranscriptKey,
  RUNNER_TRANSCRIPT_ENCRYPT_JOB,
  RUNNER_TRANSCRIPT_KEY_FILE,
  type RunnerTranscriptObjects,
} from "./runner-transcripts";
import {
  AGENT_SESSION_KEY_FILE,
  createLocalAgentSessionObjects,
  createS3AgentSessionObjects,
  loadAgentSessionKey,
} from "./agent-sessions";
import {
  createLocalRunBundleObjects,
  createS3RunBundleObjects,
  loadRunBundleKey,
  publishStoredBundle,
  RUN_BUNDLE_KEY_FILE,
  RunBundleCorruptError,
  type RunBundles,
} from "./runner-bundles";
import {
  loadRunnerTranscriptStores,
  loadRunnerTranscriptS3,
  runRunnerTranscriptStorageCli,
} from "./runner-transcript-config";
import {
  localStorageNote,
  requireSharedObjects,
  requireSharedSettings,
  SharedStorageError,
  storageModeOf,
  verifySharedKey,
  type SharedObjects,
} from "./shared-storage";
import {
  backfillSharedStorage,
  formatStorageBackfillReport,
  storageBackfillComplete,
} from "./storage-backfill";
import {
  createRemoteAgentRunner,
  createConversationTurns,
  createRepositorySummaries,
  repositorySummaryAllowedSteps,
  createRemoteSessionAgentRunner,
  createFindingGroupHelper,
  fetchRunnerCandidate,
  type GitHubCommits,
  PUBLICATION_RECOVERY_JOB,
  publicationRecoveryHandler,
  type PublishReceipt,
  remoteCommandsGoneSteps,
  type StoredCheckpoint,
  storedSessionMoveSteps,
} from "./runner-backend";

const ACCEPTED: IntakeDecision = { outcome: "accepted" };
const NOT_DELEGATED = {
  outcome: "refused",
  reason: "The issue is no longer delegated to Paws.",
  quiet: true,
} satisfies IntakeDecision;
const MEMBERS_ONLY: IntakeDecision = {
  outcome: "refused",
  reason: "Only active members of the Paws workspace can work with Paws.",
};

export type PawsProcess = {
  env: PawsEnv;
  paths: PawsPaths;
  store: Db;
  server: Bun.Server<undefined>;
  catchUp: () => Promise<void>;
  ready: Promise<void>;
  stop: () => Promise<void>;
  sharedObjects: SharedObjects | null;
};

export type StartOptions = {
  /** Trusted registrations supplied by the host, never by repository config. */
  pluginInstallations?: readonly PluginInstallation[];
  /** Trusted issue provider instances supplied by the host. None are built in yet. */
  issueProviders?: readonly IssueProviderInstance[];
  /** Source plugins a workspace can connect from Workspace › Integrations. */
  issueSources?: readonly IssueSource[];
  /** Starts work for an authorised start request. Without it, the start command starts it. */
  issueStart?: IssueIntakeHandlers["start"];
  /**
   * Load the Linear plugin, as the `paws` command does. It loads whenever Linear is connected and
   * takes a workspace's Linear work only once that workspace is on the plugin path. Off in tests.
   */
  linearPlugin?: boolean;
  server?: Bun.Server<undefined>;
  hostClock?: Clock;
  commitPolicyForItem?: (item: WorkItemRecord) => Promise<GitCommitPolicy>;
  runnerRepositoryAccess?: RunnerRepositoryAccessOptions;
  runnerTranscriptObjects?: RunnerTranscriptObjects;
  evidenceObjects?: EvidenceObjects;
  refreshRepositories?: boolean;
  /** Read npm once a day for the coding agent version catalog. Off in tests. */
  refreshAgentCatalog?: boolean;
  /** Replaces the exe.dev client and VM bootstrap behind Create VM. Tests pass the fakes. */
  memberVm?: { exeDev: ExeDev; bootstrap: ExeDevBootstrap; pollMs?: number };
  issueVmDrivers?: IssueVmDrivers;
  healthStatfs?: (path: string) => { bavail: number; blocks: number; bsize: number };
};

const LOOPBACK = "127.0.0.1";
const SKILL_UPDATES_KEY = "skills.updates";
const SETTINGS_REFRESH_MS = 5_000;
const WORKER_NEEDS_SETUP =
  "Paws setup is not complete or Linear needs reconnecting. Finish it on a web process, then start this worker.";

function checkStartup(envSource: EnvSource, execution: string | undefined) {
  const settings = startupSettings(envSource);
  const publicDashboard = envSource.PAWS_PUBLIC_DASHBOARD === "1";
  const githubSignIn = readSignIn(envSource, publicDashboard) === "github";
  const proxy = publicTlsProxy(envSource);
  const tls =
    proxy || !roleComponents(settings.role).web
      ? undefined
      : publicDashboard
        ? validatePublicTls(envSource)
        : loadPublicTls(envSource);
  const { listener: runnerConfig, dispatch: runnerDispatch } = loadRunnerRoles(
    envSource,
    settings.env,
    settings.role,
    execution,
  );
  if (execution === "remote" && runnerDispatch === null)
    throw new Error("Remote execution requires runner HTTPS and GitHub App repository access.");
  if (runnerConfig !== null && !publicDashboard)
    throw new Error("Runner control requires the public HTTPS dashboard.");
  const runnerTls = runnerConfig === null ? undefined : loadRunnerTls(runnerConfig, tls, proxy);
  if (publicDashboard) {
    const origin = settings.publicUrl === null ? null : new URL(settings.publicUrl);
    if (
      origin === null ||
      origin.protocol !== "https:" ||
      origin.username !== "" ||
      origin.password !== "" ||
      origin.pathname !== "/" ||
      origin.search !== "" ||
      origin.hash !== ""
    )
      throw new Error("Public dashboard requires an HTTPS origin in PAWS_PUBLIC_URL.");
  }
  return {
    settings,
    publicDashboard,
    githubSignIn,
    proxy,
    tls,
    runnerConfig,
    runnerDispatch,
    runnerTls,
  };
}

/**
 * `PAWS_SIGN_IN` picks how people sign in to the public dashboard: `linear` (the default) or
 * `github`, which runs Paws without a Linear installation and admits only invited people.
 */
function readSignIn(envSource: EnvSource, publicDashboard: boolean): "linear" | "github" {
  const value = signInModeOf(envSource);
  if (value === null) throw new Error('PAWS_SIGN_IN must be "linear" or "github".');
  if (value === "github" && !publicDashboard)
    throw new Error("PAWS_SIGN_IN=github requires PAWS_PUBLIC_DASHBOARD=1.");
  return value;
}

async function loadSecretRuntime(envSource: EnvSource, paths: PawsPaths) {
  await storeSecretKeys(
    [
      "runner-file.key",
      RUNNER_EVENT_KEY_FILE,
      RUNNER_TRANSCRIPT_KEY_FILE,
      AGENT_SESSION_KEY_FILE,
      RUN_BUNDLE_KEY_FILE,
    ].map((name) => join(paths.secretsDir, name)),
  );
  const runtime = loadRuntime(envSource);
  if (runtime.configError !== null) throw new Error(runtime.configError);
  return runtime;
}

/** Open ~/.paws, migrate, recover in-flight work, and listen on 127.0.0.1. */
export async function startPaws(source?: EnvSource, options?: StartOptions): Promise<PawsProcess> {
  const envSource = source ?? process.env;
  const hootConfig = loadHootIntegration(envSource);
  const issueVmDebugScope = parseIssueVmDebugScope(envSource.PAWS_ISSUE_VM_DEBUG);
  const memberVmSizes = readMemberVmSizes(envSource);
  const execution = envSource.PAWS_EXECUTION;
  if (execution === "local") throw new Error("Paws places work on a remote runner.");
  if (execution !== undefined && execution !== "remote")
    throw new Error("PAWS_EXECUTION must be remote.");
  const startup = checkStartup(envSource, execution);
  const { publicDashboard, githubSignIn, proxy, tls, runnerConfig, runnerDispatch, runnerTls } =
    startup;
  const { databaseUrl } = startup.settings;
  const components = roleComponents(startup.settings.role);
  const storageMode = storageModeOf(envSource);
  if (storageMode === "shared") requireSharedSettings(envSource, databaseUrl);
  else {
    const note = localStorageNote(roleOf(envSource));
    if (note !== null) journal(note);
  }
  const paths = pawsPaths(startup.settings.env.home);
  ensureLayout(paths);
  useGitTempDirectory(paths.tmpDir);
  usePublicationRepositories(paths.publicationDir);
  const database = await withDatabaseSecrets(
    await openPawsStore({ url: databaseUrl, pgliteDir: paths.pgliteDir }),
    databaseUrl,
    paths.secretsDir,
    true,
    storageMode === "shared" ? () => verifySharedKey(paths.secretsDir) : undefined,
  );
  let runtime = await importLegacyGitHubApp(paths.home, envSource)
    .then(() => loadSecretRuntime(envSource, paths))
    .catch(async (error: unknown) => {
      await database.close().catch(() => undefined);
      throw error;
    });
  const browserSetup = await browserSetupRuntime(database.store, runtime, envSource);
  if (browserSetup.error !== null) {
    await database.close();
    throw new Error(browserSetup.error);
  }
  runtime = browserSetup.runtime;
  if (runnerConfig !== null) {
    const ensured = await ensureRunnerCoordinator(runnerConfig.root).catch(
      async (error: unknown) => {
        await database.close().catch(() => undefined);
        throw error;
      },
    );
    if (ensured.created)
      journal(`Runner authority initialized. Command key: ${ensured.signingKeys[0].keyId}`);
  }
  const env = { ...runtime.env, host: publicDashboard ? runtime.env.host : LOOPBACK };
  let repositoryAccess = options?.runnerRepositoryAccess;
  const placeOnRunner = runnerDispatch !== null;
  const recordDbCall = observeDbCalls({ log: journal });
  const store = observeDb(database.store, (ms, site) => {
    recordDuration("db.transaction", {}, ms);
    recordDbCall(ms, site);
  });
  const s3 = await Promise.try(() =>
    options?.runnerTranscriptObjects ? null : loadRunnerTranscriptS3(paths.home),
  ).catch(async (error: unknown) => {
    await database.close().catch(() => undefined);
    throw error;
  });
  const sharedObjects = await Promise.try(async () => {
    if (storageMode === "local") return null;
    const objects = requireSharedObjects(paths.home, paths.secretsDir);
    await objects.check();
    return objects;
  }).catch(async (error: unknown) => {
    await database.close().catch(() => undefined);
    throw error;
  });
  const transcriptStorage = options?.runnerTranscriptObjects
    ? { objects: options.runnerTranscriptObjects, stores: [options.runnerTranscriptObjects] }
    : runnerDispatch !== null
      ? loadRunnerTranscriptStores(paths.home, s3)
      : undefined;
  const transcriptObjects = transcriptStorage?.objects;
  await importLinearUploadManifests(store, paths.secretsDir);
  const linearArtifactObjects = () => sharedObjects;
  await importLinearTokenFile(store, paths.secretsDir, runtime.linearTokenFile);
  await store.run(clearUsagePausesSteps);
  for (const duplicate of await store.run(duplicateAgentAccountsSteps))
    journal(
      `Member ${duplicate.ownerUserId} has ${duplicate.count} ${duplicate.agent} accounts in workspace ${duplicate.workspaceId}. Remove all but one.`,
    );
  let linearReconnect = false;
  const reconnectNeeded = Promise.withResolvers<void>();
  const needsReconnect = (error: unknown) => {
    if (!linearNeedsReconnect(error)) return false;
    if (!linearReconnect)
      journalCaught(error, "index.startPaws.linear", null, "Linear needs reconnecting");
    linearReconnect = true;
    reconnectNeeded.resolve();
    return true;
  };
  const linearClient = () => resolveLinearClient(store, paths.secretsDir, envSource);
  const linearClientId = async () => (await linearClient()).clientId ?? "";
  const linearRevoked = async () => {
    const { clientId, reconnect } = await linearClient();
    if (reconnect) return true;
    const identity = { oauthClientId: clientId, organizationId: runtime.linearOrganizationId };
    return store.run((q) => isLinearAppRevokedSteps(q, identity));
  };
  if (
    publicDashboard &&
    !githubSignIn &&
    (browserSetup.pending ||
      runtime.linearClientId === null ||
      (await linearRevoked()) ||
      (runtime.linearAccessToken === null &&
        (await readStoredToken(store, paths.secretsDir)) === null))
  ) {
    const reconnect = await linearRevoked();
    if (!components.web) {
      await database.close();
      throw new Error(WORKER_NEEDS_SETUP);
    }
    return startBrowserOnboarding(
      runtime,
      tls,
      (server) => startPaws(envSource, { ...options, server }),
      envSource,
      database,
      reconnect,
      browserSetup.pending,
    );
  }
  const instance = await store.run((q) =>
    registerInstanceSteps(q, {
      role: runtime.role,
      host: hostname(),
      version: installedPawsVersion(),
      now: Date.now(),
      pid: process.pid,
    }),
  );
  bindInstance(store, instance.id);
  // The upgrade drops saved reviewer fallback and helper defaults; journal what it dropped.
  let ignoredDefaults: string | undefined;
  try {
    await store.transaction((q) =>
      convertConfigSettingsSteps(q, {
        ...SETTINGS_CONVERSION,
        upgrade: (sections) => {
          ignoredDefaults = ignoredAgentDefaults(sections["agents"]);
          return SETTINGS_CONVERSION.upgrade(sections);
        },
      }),
    );
  } catch (error) {
    await database.close();
    throw error;
  }
  const savedSettings = await useSettingsStore(
    paths.home,
    settingSectionsStore(store, SETTINGS_SECTIONS),
    startup.settings.env.defaults,
  );
  // The first-party VM providers are core infrastructure. The experimental flag
  // only controls additional installations and never interrupts VM cleanup.
  const vmPlugins = await Promise.try(async () => {
    const pluginModule = await import("./plugins");
    const registry = pluginModule.createPluginRegistry([
      { definition: pluginModule.exeDevVmDefinition },
      { definition: pluginModule.boatVmDefinition },
      { definition: pluginModule.hetznerVmDefinition },
    ]);
    const experimental = experimentalSettings(paths.home).pluginSystem
      ? pluginModule.createPluginRegistry(options?.pluginInstallations ?? [])
      : null;
    const hetznerUi = await openHetznerUiProfile(store, envSource);
    const hetznerConfig = hetznerUi.config;
    const hetznerTokenPath = join(paths.secretsDir, "hetzner-token");
    const readHetznerToken = () => readSecretFile(hetznerTokenPath, false)?.trim() || null;
    const hetznerTokenReadable = () => {
      try {
        return readHetznerToken() !== null;
      } catch {
        // Keep the installed driver available for cleanup once the operator restores the token.
        return false;
      }
    };
    // This persistent, installation-scoped claim is never expired. If a firewall
    // POST was ambiguous, a later create must recover the matching provider row.
    const firewallClaimKey = `hetzner.firewall.claim.${hetznerConfig?.installationId}`;
    const hetzner = hetznerConfig
      ? pluginModule.createHetznerVmPlugin(
          hetznerConfig,
          {
            readToken: readHetznerToken,
            firewallClaims: {
              read: () => store.run((q) => readSettingSteps(q, firewallClaimKey)),
              claim: (value) =>
                store.transaction((q) => claimSettingSteps(q, firewallClaimKey, value, Date.now())),
            },
          },
          {
            runnerVersion: hetznerConfig.runnerVersion,
            runnerSha256: hetznerConfig.runnerSha256,
            controlPlaneUrl: hetznerConfig.controlPlaneUrl,
            runnerApiUrl: hetznerConfig.runnerApiUrl,
            serverCa: readFileSync(hetznerConfig.serverCaFile, "utf8"),
          },
        )
      : null;
    const admin = verifyVmWorkspaceAdmin(store);
    const profileSettings = {
      description: {
        ...pluginModule.hetznerVmProfileSettings,
        fields: pluginModule.hetznerVmProfileSettings.fields.map((field) => ({
          ...field,
          choices: hetznerUi.profiles,
        })),
      },
      canEdit: async (actor) =>
        !secretFileExists(hetznerTokenPath) &&
        (await admin(actor)) &&
        (await hetznerUi.profileUnclaimed()),
      values: async () => ({ profile: null }),
      save: async (actor, { profile }) => {
        if (
          typeof profile !== "string" ||
          secretFileExists(hetznerTokenPath) ||
          !(await admin(actor))
        )
          throw new Error("Hetzner profile installation is not permitted.");
        await hetznerUi.select(profile);
      },
    } satisfies VmPluginSettings;
    const placementSettings = {
      description: pluginModule.hetznerVmPlacementSettings,
      canEdit: admin,
      values: async () => ({ placement: await hetznerUi.requested() }),
      save: async (actor, { placement }) => {
        if (typeof placement !== "boolean" || !(await admin(actor)))
          throw new Error("Hetzner placement changes are not permitted.");
        await hetznerUi.setPlacement(placement);
      },
    } satisfies VmPluginSettings;
    const tokenSettings = {
      description: pluginModule.hetznerVmSettings,
      canEdit: async (actor) =>
        !!hetznerConfig && !secretFileExists(hetznerTokenPath) && (await admin(actor)),
      values: async () => ({}),
      save: async (actor, { apiToken }) => {
        if (!hetznerConfig || typeof apiToken !== "string" || !(await admin(actor)))
          throw new Error("Hetzner initial setup is not permitted.");
        // Preserve the allocation account through cleanup; never rotate from UI.
        await saveSecret(hetznerTokenPath, apiToken, true);
      },
    } satisfies VmPluginSettings;
    const settings = {
      exeDev: {
        description: pluginModule.exeDevVmSettings,
        canEdit: admin,
        values: async () => {
          const { exeDevImage, exeDevStandalone } = issueVmSettings(
            loadSettings(paths.home).issueVm,
          );
          return { exeDevImage, exeDevStandalone };
        },
        save: async (actor, { exeDevImage, exeDevStandalone }) => {
          if (!(await admin(actor)))
            throw new Error("exe.dev installation setup is not permitted.");
          await patchIssueVmPluginOptions(paths.home, {
            exeDevImage: typeof exeDevImage === "boolean" ? exeDevImage : undefined,
            exeDevStandalone: typeof exeDevStandalone === "boolean" ? exeDevStandalone : undefined,
          });
        },
      },
      boat: {
        description: pluginModule.boatVmSettings,
        canEdit: admin,
        values: async ({ workspaceId }) => ({
          snapshot:
            (await store.run((q) => issueVmSpendSettingsSteps(q, workspaceId)))?.boatSnapshot ??
            null,
        }),
        save: async (actor, { snapshot }) => {
          if (typeof snapshot !== "string" || !(await admin(actor)))
            throw new Error("Boat snapshot changes are not permitted.");
          const { workspaceId, userId } = actor;
          await store.transaction((q) =>
            saveIssueVmSpendSettingsSteps(q, {
              workspaceId,
              changes: { boatSnapshot: snapshot || null },
              defaultLimitUsd: DEFAULT_MONTHLY_LIMIT_USD,
              updatedBy: userId,
              now: Date.now(),
            }),
          );
        },
      },
    } satisfies Record<string, VmPluginSettings>;
    return {
      ...registry,
      settings,
      experimental,
      hetzner,
      hetznerConfig,
      hetznerTokenReadable,
      hetznerUi,
      hetznerSettings: () =>
        hetznerUi.profiles.length > 0
          ? profileSettings
          : hetznerUi.selected && hetznerTokenReadable()
            ? placementSettings
            : tokenSettings,
      createExeDevVmPlugin: pluginModule.createExeDevVmPlugin,
      createBoatVmPlugin: pluginModule.createBoatVmPlugin,
    };
  }).catch(async (error: unknown) => {
    savedSettings.release();
    try {
      await store.run((q) => stopInstanceSteps(q, instance.id, Date.now()));
    } finally {
      await database.close();
    }
    throw error;
  });
  if (ignoredDefaults) journal(ignoredDefaults);
  runtime = (await browserSetupRuntime(store, loadRuntime(envSource), envSource)).runtime;
  let refreshTelemetry: (() => Promise<void>) | undefined;
  const settingsTimer = setInterval(() => {
    void savedSettings
      .refresh()
      .catch((error: unknown) => journalCaught(error, "index.startPaws.refreshSettings", null));
    void refreshTelemetry?.().catch((error: unknown) =>
      journalCaught(error, "index.startPaws.refreshTelemetry", null),
    );
  }, SETTINGS_REFRESH_MS);
  settingsTimer.unref?.();
  const releaseSettings = () => {
    clearInterval(settingsTimer);
    savedSettings.release();
  };
  try {
    if (loadSettings(paths.home).ignoredMergeOverrides) journal(MERGE_OVERRIDES_IGNORED);
  } catch (error) {
    journalCaught(error, "index.startPaws.ignoredMergeOverrides", null);
  }
  const reconnectLinear =
    publicDashboard && !githubSignIn
      ? createBrowserOnboarding({
          db: store,
          home: paths.home,
          origin: runtime.publicUrl!,
          clientId: null,
          clientSecret: null,
          client: linearClient,
          expectedOrganizationId: runtime.linearOrganizationId,
          reconnect: true,
          installed() {
            linearReconnect = false;
          },
        })
      : null;
  const appActivation = createWorkspaceGitHubActivation(store, runtime.env.home, envSource);
  const resolveApp = (repository: string) => appActivation.resolve(repository);
  const repositoryReadCheck = createGitHubInstallationCheck({
    home: runtime.env.home,
    env: envSource,
    resolve: resolveApp,
  });
  /** The GitHub App's OAuth client, for GitHub sign-in and commit attribution. */
  const githubAppClient = () => {
    try {
      const { clientId, clientSecret } = appActivation.template();
      return { clientId, clientSecret };
    } catch (error) {
      journalCaught(error, "index.startPaws.template", null);
      return undefined;
    }
  };
  const snapshotReader = createGitHubSnapshotReader({
    locate: (name) => {
      const repository = repositoryBinding(name);
      const binding =
        repository && githubBinding(authProvider(runtime, repository, "read", resolveApp));
      return binding ? { ...binding, owner: repository.owner, repo: repository.repo } : null;
    },
  });
  repositoryAccess ??= runnerRepositoryAccess(runtime, resolveApp);
  repositoryAccess &&= {
    ...repositoryAccess,
    granted: repositoryGrant({ store, reader: snapshotReader }),
  };
  const githubGitReader = createGitHubGitReader({
    locate: async (path) => {
      const repository = await repositoryAtPath(store, paths.home, path);
      if (!repository) return null;
      const { owner, repo } = repository;
      const binding = githubBinding(authProvider(runtime, repository, "read", resolveApp));
      return binding ? { ...binding, owner, repo } : null;
    },
    blobs: githubBlobCache(store),
  });
  const readRepositoryConfig = (name: string) => {
    const [owner, repo] = name.split("/");
    return readMirrorRepositoryConfig(
      mirrorPath(paths.home, owner ?? "", repo ?? ""),
      githubGitReader,
    );
  };
  const commentFilter = pullCommentFilter(runtime, paths.home, resolveApp, readRepositoryConfig);
  const readRepositoryVm = async (name: string) => {
    const { vm, error } = await readRepositoryConfig(name);
    return { ...vm, ...(error === undefined ? {} : { error }) };
  };
  const issueVmRepositoryFile = createRepositoryVmReader(githubGitReader, (error) =>
    journalCaught(error, "index.issueVmRepositoryFile", null),
  );
  useGitReader(githubGitReader);
  if (components.worker) {
    // Before this instance's runs can move to another one, store the profiles only its home has.
    await backfillRunProfiles(store, paths.home);
    await recoverOnStartup(store, Date.now(), undefined, instance.id, { role: runtime.role });
  }
  const abort = new AbortController();
  let orchestrator: Orchestrator | null = null;
  let reconciler: ReturnType<typeof createItemReconciler> | null = null;
  let blockerChecks: ReturnType<typeof createBlockerCheckRoute> | null = null;
  let publication: ReturnType<typeof createPublicationReadiness> | null = null;
  let executionControls: ReturnType<typeof createExecutionControls> | null = null;
  const repositories = runtime.repos
    .map(repositoryBinding)
    .filter((value): value is RepositoryBinding => value !== null);
  const listCatalog = async () => {
    const client = createFetchGitHubClient();
    const lists = await Promise.all(
      (await appActivation.installations()).map((app) =>
        listAppRepositories({
          client,
          appId: app.appId,
          installationId: app.installationId!,
          privateKeyPem: app.privateKeyPem,
          signal: abort.signal,
        }),
      ),
    );
    return lists.flat();
  };
  const periodic: {
    queue: string;
    everyMs: number;
    atStartup?: boolean;
    startup?: () => Promise<void>;
    run: (signal: AbortSignal) => Promise<unknown>;
  }[] = [];
  const signInChecks = {
    apiKeySteps: function* (q: Q, accountId: string) {
      const stored = yield* readAgentCredentialSteps(q, paths.secretsDir, accountId);
      return stored?.blob?.includes(".paws/api-key.json") ?? false;
    },
  };
  const repositorySummaries = createRepositorySummaries({
    store,
    reader: snapshotReader,
    readConfig: readRepositoryConfig,
    helpers: async () => (await runnerReady)?.helpers,
    placement: createRunnerPlacement({ store, ...signInChecks }),
    profile: () => resolveAgentProfiles(loadSettings(paths.home)).implementer,
  });
  const probeCollection = createProbeCollection({
    store,
    pawsRoot: paths.home,
    helpers: async () => (await runnerReady)?.helpers,
    placement: createRunnerPlacement({ store, ...signInChecks }),
    profile: () => resolveAgentProfiles(loadSettings(paths.home)).implementer,
    locate: (name) => {
      const binding = repositoryBinding(name);
      const provider = binding && authProvider(runtime, binding, "read", resolveApp);
      const github = githubBinding(provider);
      if (!binding || !provider || !github?.tokenProvider) return null;
      return {
        repository: binding,
        github: { client: github.client, tokenProvider: github.tokenProvider },
        networkGit: createRepositoryGit({
          remoteUrl: binding.remoteUrl,
          token: () => provider.token(),
          signal: abort.signal,
          assert: async () => abort.signal.throwIfAborted(),
          onCleanupFailure: () => undefined,
        }),
      };
    },
  });
  if (options?.refreshRepositories)
    periodic.push({
      queue: "repository.catalog.refresh",
      everyMs: 600_000,
      atStartup: true,
      run: async (signal) => {
        await refreshRepositoryCatalog(store, listCatalog);
        await repositorySummaries.pass(AbortSignal.any([signal, abort.signal]));
      },
    });
  const agentCatalog = options?.refreshAgentCatalog
    ? createAgentCatalog({ store, registry: createNpmRegistry() })
    : null;
  if (agentCatalog) {
    // Hourly checks keep the daily read on schedule across sleep and restarts.
    periodic.push({
      queue: "agent.catalog.refresh",
      everyMs: 60 * 60 * 1000,
      atStartup: true,
      run: (signal) => agentCatalog.refreshIfDue(AbortSignal.any([signal, abort.signal])),
    });
  }
  const skillRegistry = {
    store,
    root: paths.skillsDir,
    resolver: createSkillResolver(),
    objects: s3
      ? createS3RunFileObjects("skill bundle", { ...s3, maxBytes: SKILL_BUNDLE_LIMIT })
      : undefined,
  };
  const skillUpdates = createSkillUpdates({
    repair: (skills) => repairSkillBundles(skillRegistry, skills),
    store: {
      read: async () =>
        JSON.parse(
          (await store.run((q) => readSettingSteps(q, SKILL_UPDATES_KEY))) ?? "{}",
        ) as Record<string, string>,
      write: (commits) =>
        store.transaction((q) =>
          updateSettingSteps(q, SKILL_UPDATES_KEY, () => JSON.stringify(commits)),
        ),
    },
  });
  periodic.push({
    queue: "skills.updates.check",
    everyMs: SKILL_UPDATE_INTERVAL,
    run: async () => {
      await skillUpdates.check(await store.run(listSkillsSteps));
    },
  });
  const webhooks = runtime.webhooks;
  const inbox = createInboxStore(store);

  const followUp = async (
    event: AcceptedLinearEvent,
    _tracker?: TrackerAdapter | null,
    enriched?: true,
  ): Promise<void | boolean> => {
    if (orchestrator === null) throw new Error("loop is not attached");
    const accepted = await orchestrator.onLinearEvent(event, {
      awaitAdmission: false,
      enriched,
    });
    const known = event.sessionId ? orchestrator.takeIntakeReads(event.sessionId) : undefined;
    if (accepted !== false && reconciler && event.sessionId) {
      const sessionId = event.sessionId;
      const session = await store.run((q) => getLinearSessionSteps(q, sessionId));
      const linked = await store.run((q) => workItemForSessionSteps(q, sessionId));
      if (linked && session?.organizationId && session.stoppedAt === null) {
        const organizationId = session.organizationId;
        const workspaceId = await store.run((q) =>
          openDelegationWorkspaceIdSteps(q, organizationId, linked.delegationId),
        );
        if (workspaceId)
          await reconciler.reconcile({
            itemId: linked.id,
            workspaceId,
            signal: abort.signal,
            known: event.action === "created" ? known : undefined,
          });
        orchestrator.requestExecution();
      }
    }
    return accepted;
  };
  function* submitSteps(q: Q, command: LinearCommand): Steps<void> {
    if (orchestrator === null) {
      const { inserted } = yield* enqueueCommandSteps(q, command);
      if (inserted) emitJobReady(store);
      return;
    }
    const bus = orchestrator.bus;
    yield* submitCommandSteps(
      q,
      command,
      (c) => bus.emit(c),
      () => emitJobReady(store),
      commandInstance(store),
    );
  }
  const submitAsync = async (command: LinearCommand): Promise<void> => {
    if (orchestrator === null) {
      const { inserted } = await store.run((q) => enqueueCommandSteps(q, command));
      if (inserted) emitJobReady(store);
      return;
    }
    await submitCommand(store, orchestrator.bus, command);
  };

  let linearTaskAccess: LinearTaskAccess | null = null;
  const invalidateAuthorization = async (
    scope: { sessionId?: string; issueId?: string } = {},
  ): Promise<void> => {
    linearTaskAccess?.invalidate(scope);
    await orchestrator?.invalidateGitHubAuthorization(scope);
  };
  let workspace: ReturnType<typeof startWorkspaceAccess> | undefined;
  let assignments: ReturnType<typeof createWorkspaceAssignments> | undefined;
  let members: ReturnType<typeof cacheLinearMemberships> | null = null;
  let memberSync: ReturnType<typeof createWorkspaceMemberSync> | undefined;
  function* stopLinearSessionSteps(q: Q, sessionId: string): Steps<void> {
    for (const item of yield* listWorkItemsSteps(q)) {
      if (item.sessionKey !== sessionId) continue;
      if (["cancelled", "completed", "merged"].includes(item.state)) continue;
      yield* submitSteps(q, {
        type: "cancel",
        source: "linear",
        itemId: item.id,
        requestedAt: Date.now(),
      });
    }
  }

  const linear = await openLinear({
    db: store,
    store,
    signal: abort.signal,
    // A session the Linear plugin started stays with it; the old path leaves its events alone.
    ...(options?.linearPlugin
      ? {
          ownedElsewhere: async (event: AcceptedLinearEvent) =>
            (await store.transaction((q) =>
              claimLinearDeliverySteps(q, {
                dedupeKey: event.dedupeKey,
                sessionId: event.sessionId,
                sessionStartKey:
                  event.sessionId === null ? null : sessionCreatedKey(event.sessionId),
                workspaceId: null,
                path: "builtin",
                now: Date.now(),
              }),
            )) === "plugin",
        }
      : {}),
    consume: roleRunsJobs(runtime.role),
    countItemRequest: async (itemId) => await countLinearRequest(store, itemId),
    budget: linearBudgetStore(store, runtime.linearClientId ?? "linear"),
    secretsDir: paths.secretsDir,
    client: linearClient,
    isAuthorized: async () => !linearReconnect && !(await linearRevoked()),
    onReconnect: needsReconnect,
    cancelWebhookIntake: async (sessionId) => orchestrator?.cancelWebhookIntake(sessionId),
    beforeAcknowledgement: async (event, request) =>
      !linearReconnect &&
      !(await linearRevoked()) &&
      (await linearTaskAccess?.accept(event, request, "acknowledge")) === true,
    beforeEvent: async (event, request, enrich) => {
      if (enrich && event.sessionId && event.issueId && linearTaskAccess) {
        const [access, issue, hints] = await Promise.allSettled([
          linearTaskAccess.accept(event, request, "enrich"),
          linearTaskAccess.assertOpenIssue(event, true),
          store
            .run((q) => listRepositoryCandidatesSteps(q, event.sessionId, repositories))
            .then((candidates) =>
              candidates.length > 1
                ? linearCaller("repository-hints", () =>
                    linear?.tracker?.issueRepositoryHints?.(event.issueId!, {
                      ...request,
                      webhookIssue: webhookIssue(event) ?? undefined,
                    }),
                  )
                : undefined,
            ),
        ]);
        if (access.status === "rejected") throw access.reason;
        if (!access.value) return false;
        if (issue.status === "rejected") throw issue.reason;
        if (
          issue.value &&
          runtime.linearViewerId &&
          issue.value.delegateId !== runtime.linearViewerId
        )
          throw new LinearIntakeRefusedError(NOT_DELEGATED.reason, { quiet: true });
        if (hints.status === "rejected")
          journalCaught(hints.reason, "index.intake.repositoryHints", null);
        else if (hints.value)
          await store.transaction(function* (q) {
            const item = yield* webhookIntakeItemSteps(q, event.sessionId!);
            if (item?.state === "queued")
              yield* keepTaskLinearReadSteps(
                q,
                item.id,
                "repository_hints",
                hints.value,
                Date.now(),
              );
          });
        return true;
      }

      const membershipChange = members?.invalidate(event);
      if (membershipChange) await memberSync?.enqueue(membershipChange);
      const userChange = parseLinearUserChange(event);
      if (userChange) {
        if (
          await store.transaction((q) =>
            applyLinearUserChangeSteps(q, { ...userChange, now: Date.now() }),
          )
        )
          await invalidateAuthorization();
        return false;
      }
      const issueEvent = acceptedIssueChange(event);
      if (issueEvent) await invalidateAuthorization({ issueId: issueEvent.issueId });
      const projectChange = parseLinearIssueProjectChange(event);
      if (projectChange)
        await store.run((q) =>
          applyLinearIssueProjectSteps(q, projectChange.issueId, projectChange.project),
        );
      const labelsChange = parseLinearIssueLabelsChange(event);
      if (labelsChange)
        await store.run((q) =>
          applyLinearIssueLabelsSteps(q, labelsChange.issueId, labelsChange.labels),
        );
      const polledUndelegation = parsePolledUndelegation(
        event,
        runtime.linearViewerId,
        runtime.linearOrganizationId,
      );
      if (polledUndelegation)
        await invalidateAuthorization({ issueId: polledUndelegation.issueId });
      const undelegation =
        parseLinearUndelegation(event, runtime.linearViewerId) ?? polledUndelegation;
      if (undelegation)
        await stopUndelegatedIssue(store, undelegation, {
          notify: (command) => {
            if (orchestrator === null) throw new Error("The loop is not attached.");
            orchestrator.bus.emit(command);
          },
          interrupt: async (sessionId) => {
            if (orchestrator === null) throw new Error("The loop is not attached.");
            await orchestrator.interruptLinearSession(sessionId);
          },
        });
      const closedIssue = parseLinearIssueClosed(event);
      if (closedIssue) {
        await closeClosedIssueTasks(store, linearIssueClosedEvent(closedIssue), {
          notify: (command) => {
            if (orchestrator === null) throw new Error("The loop is not attached.");
            orchestrator.bus.emit(command);
          },
          interrupt: async (sessionId) => {
            if (orchestrator === null) throw new Error("The loop is not attached.");
            await orchestrator.interruptLinearSession(sessionId);
          },
        });
        if (event.source === "poll") return false;
      }
      if (issueEvent && reconciler) {
        const targets = await reconciler.issueChanged(issueEvent);
        if (targets.length > 0) await orchestrator?.reconcileExecution();
        return false;
      }
      if (
        await handleLinearAdministration(store, event, {
          oauthClientId: (await linearClient()).clientId,
          appUserId: runtime.linearViewerId,
          interrupt: async (sessionId) => {
            if (orchestrator === null) throw new Error("The loop is not attached.");
            await orchestrator.interruptLinearSession(sessionId);
          },
          revalidate: async (sessionIds) => {
            if (linearTaskAccess === null) throw new Error("Linear is not connected.");
            for (const sessionId of sessionIds) await invalidateAuthorization({ sessionId });
            await linearTaskAccess.revalidateSessions(sessionIds);
          },
          reconcile: (notification) =>
            linearCaller("notifications", async () => {
              if (notification.action === "issueAssignedToYou") {
                await inbox.setCursor(
                  `delegated:${notification.issueId}`,
                  notification.createdAtMs,
                );
                await enqueueJobOnce(store, {
                  queue: "linear.redelegation",
                  jobKey: `linear.redelegation:${notification.issueId}:${notification.createdAtMs}`,
                  payload: {
                    issueId: notification.issueId,
                    delegatedAtMs: notification.createdAtMs,
                  },
                  runAt: Date.now() + REDELEGATION_CHECK_DELAY_MS,
                  maxAttempts: 3,
                  now: Date.now(),
                });
              }
              if (linearTaskAccess === null) throw new Error("Linear is not connected.");
              if (reconciler)
                await reconciler.issueChanged({
                  issueId: notification.issueId,
                  organizationId: notification.organizationId,
                });
              await invalidateAuthorization({ issueId: notification.issueId });
              await linearTaskAccess.reconcile(notification.issueId);
              await orchestrator?.reconcileExecution();
              await refreshLinearNotificationContext(store, linear?.tracker ?? null, notification);
            }),
          notify: (command) => {
            if (orchestrator === null) throw new Error("The loop is not attached.");
            orchestrator.bus.emit(command);
          },
        })
      ) {
        const administration = parseLinearAdministration(event);
        if (
          administration &&
          connectionChangeResetsAccess(linearConnectionChangedEvent(administration))
        )
          await invalidateAuthorization();
        return false;
      }
      const sessionId = event.sessionId;
      if (
        sessionId !== null &&
        (await store.run((q) => getLinearSessionAccessSteps(q, sessionId))) === "revoked"
      )
        return false;
      if (linearTaskAccess === null) throw new Error("Linear is not connected.");
      return linearTaskAccess.accept(event, request);
    },
    env: linearEnv(runtime, envSource),
    followUp,
    progressReporter: (event) => {
      if (orchestrator === null) throw new Error("loop is not attached");
      return orchestrator.sessionProgressReporter(event, true);
    },
    submitCommand: submitAsync,
  });

  if (publicDashboard && (await readStoredToken(store, paths.secretsDir)) !== null)
    await (
      await createLinearAuth({
        db: store,
        secretsDir: paths.secretsDir,
        clientId: null,
        clientSecret: null,
        client: linearClient,
      })
    )
      .ensureFresh()
      .catch(needsReconnect);
  if (linear !== null)
    linearTaskAccess = new LinearTaskAccess(store, {
      access: linear.access && linearCallerFor(linear.access, "task-access"),
      lifecycle: linear.issueLifecycle && linearCallerFor(linear.issueLifecycle, "task-access"),
      oauthClientId: async () => (await linearClient()).clientId,
      appUserId: runtime.linearViewerId,
      organizationId: runtime.linearOrganizationId,
      stopSession: stopLinearSessionSteps,
      interruptSession: async (sessionId) => {
        if (orchestrator === null) throw new Error("The loop is not attached.");
        await orchestrator.interruptLinearSession(sessionId);
      },
    });

  const exeDevToken = exeDevTokenReader(paths.home);
  const memberVmSettings = () => loadSettings(paths.home).vmSizes;
  const createVmAvailable = async () =>
    options?.memberVm !== undefined || memberVmKeyReadable(paths.home);
  const vmProviderKeys = () =>
    MEMBER_VM_PROVIDERS.map((provider) =>
      Promise.resolve()
        .then(() => readVmProviderToken(paths.home, provider))
        .catch((error: unknown) => {
          journalCaught(error, "index.vmProviderKeys", null);
          return null;
        }),
    );
  if (linear?.memberships) {
    members = cacheLinearMemberships(linear.memberships);
    memberSync = createWorkspaceMemberSync(store, linear.memberships);
  }
  if (githubSignIn) {
    try {
      const secretsDir = paths.secretsDir;
      const claimed = async () => (await standaloneWorkspace(store)) !== null;
      if (components.web && !(await claimed())) {
        await setupToken(secretsDir);
        console.log('Paws is ready for its first admin. Run "paws setup-link" for the setup link.');
      }
      workspace = startWorkspaceAccess({
        store,
        publicUrl: runtime.publicUrl!,
        clientId: "",
        secretsDir,
        githubAttributionClient: githubAppClient(),
        setup: {
          token: async () => ((await claimed()) ? null : await setupToken(secretsDir)),
          forget: () => forgetSetupToken(secretsDir),
        },
        onMemberRevoked: async () => {
          await runnerReady;
          await runnerHttp?.control.expireConnections();
        },
        interruptItem: async (itemId) => {
          await orchestrator?.interruptItem(itemId);
        },
        onboardingReadiness: createOnboardingReadiness(store),
        refreshIntervalMs: null,
        onError: () => console.error("Paws workspace access refresh failed."),
      });
    } catch (error) {
      abort.abort();
      releaseSettings();
      await store.run((q) => stopInstanceSteps(q, instance.id, Date.now()));
      await database.close();
      throw error;
    }
  } else if (publicDashboard) {
    if (linear?.memberships === null || linear?.memberships === undefined) {
      releaseSettings();
      await store.run((q) => stopInstanceSteps(q, instance.id, Date.now()));
      await database.close();
      throw new Error("Public dashboard requires a connected Linear app installation.");
    }
    try {
      if (!linear.issueLifecycle || !linearTaskAccess || !linear.tracker)
        throw new Error("Public workspace assignments require verified Linear task access.");
      {
        assignments = createWorkspaceAssignments({
          store,
          origin: runtime.publicUrl!,
          clientId: linearClientId,
          memberships: members!,
          resumeMemberships: linear.memberships,
          lifecycle: linear.issueLifecycle,
          tracker: linear.tracker,
          accept: (event, signal) => linearTaskAccess!.accept(event, { signal }),
          continue: followUp,
        });
      }
      workspace = startWorkspaceAccess({
        onMemberRevoked: async () => {
          await runnerReady;
          await runnerHttp?.control.expireConnections();
        },
        interruptItem: async (itemId) => {
          await orchestrator?.interruptItem(itemId);
        },
        assignments,
        onboardingReadiness: createOnboardingReadiness(store),
        secretsDir: paths.secretsDir,
        githubAttributionClient: githubAppClient(),
        store,
        publicUrl: runtime.publicUrl!,
        clientId: linearClientId,
        memberships: linear.memberships,
        verifyTeam: (id, signal) => linear.access!.team(id, { signal }),
        readTeams: (signal) => linear.access!.teams!({ signal }),
        ...linearSignInLink(options?.issueSources),
        retryable: (error) => needsReconnect(error) || linearReconnect || isTransient(error),
        refreshIntervalMs: null,
        onError: () => console.error("Paws workspace access refresh failed."),
      });
    } catch (error) {
      abort.abort();
      releaseSettings();
      await store.run((q) => stopInstanceSteps(q, instance.id, Date.now()));
      await database.close();
      throw error;
    }
  }
  const commitPolicyForItem = async (
    item: WorkItemRecord,
    chosen?: RepositoryBinding | null,
  ): Promise<GitCommitPolicy> => {
    const selected =
      chosen === undefined
        ? await store.run((q) => getWorkItemRepositorySteps(q, item.id))
        : chosen;
    if (!selected) throw new Error("Attribution repository is missing");
    const bot = await authProvider(runtime, selected, "read", resolveApp)?.botIdentity?.();
    if (!bot) throw new Error("Attribution App bot authority is unavailable");
    const policy = options?.commitPolicyForItem
      ? await options.commitPolicyForItem(item)
      : { bot, credit: await delegatorCommitCredit(store, item.id) };
    if (
      bot.appId !== policy.bot.appId ||
      bot.id !== policy.bot.id ||
      bot.login !== policy.bot.login
    )
      throw new Error("Attribution App bot authority changed");
    return policy;
  };
  const agentSessionObjects = () => {
    return s3
      ? createS3AgentSessionObjects(s3)
      : createLocalAgentSessionObjects(join(paths.home, "agent-sessions"));
  };
  const runnerFileObjects = () => {
    return s3
      ? {
          objects: createS3RunnerFileObjects(s3),
          key: loadSecretKey(join(paths.secretsDir, "runner-file.key"), "Runner file"),
        }
      : undefined;
  };
  const evidenceObjects: EvidenceObjects =
    options?.evidenceObjects ??
    (options?.runnerTranscriptObjects ? () => null : sealedEvidenceObjects(paths));
  void uploadLocalEvidence(store, { root: paths.evidenceDir, objects: evidenceObjects }).catch(
    (error: unknown) => journalCaught(error, "index.startPaws.uploadLocalEvidence", null),
  );
  const closeoutLogs = closeoutLogStorage(paths.home, evidenceObjects);
  void uploadLocalCloseoutLogs(store, closeoutLogs).catch((error: unknown) =>
    journalCaught(error, "index.startPaws.uploadLocalCloseoutLogs", null),
  );
  const closeoutEvidence = {
    root: join(paths.home, "closeout", "evidence"),
    objects: evidenceObjects,
  };
  const workFiles = {
    root: join(paths.home, "work-files"),
    objects: evidenceObjects,
    secrets: (text: string) => revokeTokensInText(store, text, Date.now()),
  };
  void moveWorkItemFilesToObjects(store, workFiles).catch((error: unknown) =>
    journalCaught(error, "index.startPaws.moveWorkItemFilesToObjects", null),
  );
  useEvidenceRecordObjects(closeoutRecordObjects(store, closeoutEvidence));
  void uploadLocalCloseoutEvidence(store, closeoutEvidence).catch((error: unknown) =>
    journalCaught(error, "index.startPaws.uploadLocalCloseoutEvidence", null),
  );
  let runner: RunnerServices | undefined;
  let runnerHttp: RunnerHttp | undefined;
  if (runnerDispatch !== null)
    periodic.push(
      {
        queue: "runner.models.refresh",
        everyMs: 60_000,
        atStartup: true,
        run: async () => (await runnerReady)?.models.refresh(),
      },
      {
        queue: "runner.models.defaults",
        everyMs: 24 * 60 * 60 * 1000,
        atStartup: true,
        run: async () => (await runnerReady)?.models.refreshDefaults(),
      },
      {
        queue: "runner.signin.refresh",
        everyMs: 15_000,
        atStartup: true,
        run: async () => (await runnerReady)?.health.refresh(),
      },
    );
  let runnerStopping = false;
  const retroArtifacts = createRetroArtifacts({
    store,
    objects: sharedObjects
      ? createSharedRetroArtifactObjects(sharedObjects)
      : createLocalRetroArtifactObjects(join(paths.home, "retros")),
  });
  const runnerHostRefusals = createRunnerHostRefusals();
  const storageUsage = createStorageUsage({ paths, store, runners: async () => runner?.work });
  const telemetry = createTelemetry({
    version: installedPawsVersion() ?? "unknown",
    instanceId: instance.id,
  });
  await telemetry.apply(await readTelemetrySettings(store), telemetryHeader.read(paths.home));
  refreshTelemetry = () => telemetry.refresh(store, paths.home);
  const stopTelemetry = () => {
    refreshTelemetry = undefined;
    return telemetry.shutdown();
  };
  const stopTransitionLogs = onCommittedTransition(itemTransitionLogs(telemetry));
  const runnerHostMetrics = createRunnerHostMetrics({ store });
  let latestRunner = { at: 0, version: Promise.resolve<string | null>(null) };
  const latestRunnerVersion = () => {
    if (Date.now() - latestRunner.at > 15 * 60_000)
      latestRunner = { at: Date.now(), version: latestRunnerRelease() };
    return latestRunner.version;
  };
  const runnerModels = createRunnerModelCatalog({ store, secretsDir: paths.secretsDir });
  const runnerServiceOptions = (root: string): RunnerServiceOptions => ({
    db: store,
    discoverModels: false,
    modelCatalog: runnerModels,
    defaultProfiles: () => resolveAgentProfiles(loadSettings(paths.home)),
    checkSignIn: false,
    root,
    repositoryAccess,
    readRepositoryVm,
    transcripts: transcriptObjects && {
      objects: transcriptObjects,
      key: loadRunnerTranscriptKey(join(paths.secretsDir, RUNNER_TRANSCRIPT_KEY_FILE)),
    },
    runnerFiles: runnerFileObjects(),
    runBundles: {
      objects: s3
        ? createS3RunBundleObjects(s3)
        : createLocalRunBundleObjects(join(paths.home, "run-bundles")),
      key: loadRunBundleKey(join(paths.secretsDir, RUN_BUNDLE_KEY_FILE)),
    },
    eventKey: loadRunnerEventKey(join(paths.secretsDir, RUNNER_EVENT_KEY_FILE)),
    secretsDir: paths.secretsDir,
    agentSessions: placeOnRunner
      ? {
          objects: agentSessionObjects(),
          key: loadAgentSessionKey(join(paths.secretsDir, AGENT_SESSION_KEY_FILE)),
        }
      : undefined,
    onError: () => console.error("Paws runner connection failed."),
    repositorySummaryAuthority: repositorySummaryAllowedSteps,
    probeAuthority: probeCollectionAllowedSteps,
  });
  const openRunner = async (): Promise<RunnerServices | undefined> => {
    if (runnerDispatch === null) return undefined;
    if (runnerConfig === null) return openRunnerServices(runnerServiceOptions(runnerDispatch.root));
    const coordinator = await openRunnerCoordinator({
      ...runnerServiceOptions(runnerConfig.root),
      hostWarnings: runnerHostRefusals.lines,
      latestRunnerVersion,
      hostname: runnerConfig.hostname,
      port: runnerConfig.port,
      tls: runnerTls!,
      skillsRoot: paths.skillsDir,
      skillObjects: skillRegistry.objects,
      publicUrl: runtime.publicUrl,
      runnerUrl: runnerConfig.url,
      storageReports: async (request, runnerId) =>
        (await storageUsage.fetch(request, runnerId)) ?? runnerHostMetrics.fetch(request, runnerId),
      issueVms: (request, runnerId) => handleVmHostRunnerRequest(request, runnerId, store),
      observeRequest: (labels, ms) => recordDuration("http.request", labels, ms),
    });
    runnerHttp = coordinator.http;
    return coordinator;
  };
  const runnerReady =
    runnerDispatch === null
      ? Promise.resolve(undefined)
      : openRunner().then(async (value) => {
          if (!value) return undefined;
          if (runnerStopping) {
            await value.stop();
            throw new Error("Runner control is stopping.");
          }
          runner = value;
          return value;
        });
  if (runnerDispatch !== null)
    void runnerReady.catch((caughtError1) => {
      journalCaught(caughtError1, "index.startPaws", null);
      return undefined;
    });
  const tailscaleAuthKey = tailscaleAuthKeyReader(paths.home);
  const memberVmExeDev = createExeDev({ readToken: exeDevToken });
  const providerVmId = async (name: string) =>
    (await memberVmProviderId(store, name)) ?? (await issueVmProviderVmId(store, name));
  const memberVmBoat = createBoat({
    readToken: () => readVmProviderToken(paths.home, "boat"),
    lookup: providerVmId,
  });
  const boatAdapter = vmPlugins.createBoatVmPlugin(
    memberVmBoat,
    (error) => isProvisioningError(error) && error.code === "missing",
  ).adapter;
  const boatProvider: BoatProvider = {
    id: "boat",
    createVm: (name, size, request) =>
      boatAdapter.create(
        name,
        { ...size, ...(request?.from === undefined ? {} : { snapshot: request.from }) },
        request?.key ?? name,
      ),
    async getVm(name) {
      const vm = await boatAdapter.inspect(name);
      if (vm === null) throw new ProvisioningError("getVm", "missing", `No VM ${name}`);
      return vm;
    },
    deleteVm: boatAdapter.delete,
    execVm: boatAdapter.exec,
    stopVm: boatAdapter.sleep,
    resumeVm: boatAdapter.wake,
    closeInbound: boatAdapter.closeInbound,
    verifyInbound: boatAdapter.verifyInbound,
  };
  const issueVmExeDev = options?.memberVm?.exeDev ?? memberVmExeDev;
  const exeDevVmAdapter = vmPlugins.createExeDevVmPlugin(
    issueVmExeDev,
    (error) => isProvisioningError(error) && error.code === "missing",
  ).adapter;
  const vmProviderChecks = createVmProviderChecks({
    db: store,
    home: paths.home,
    checks: {
      "exe-dev": exeDevKeyCheck(exeDevVmAdapter),
      boat: boatKeyCheck(boatAdapter),
    },
  });
  const hetznerRuntime =
    vmPlugins.hetzner && vmPlugins.hetznerConfig
      ? createHetznerIssueVmRuntime(
          store,
          vmPlugins.hetznerConfig,
          vmPlugins.hetzner,
          reportIssueVmPhaseSteps,
          Date.now,
          vmPlugins.hetznerTokenReadable,
        )
      : null;
  const issueVmDrivers = createIssueVmDrivers(store, options?.issueVmDrivers, {
    exeDevVmAdapter,
    boatVmAdapter: boatAdapter,
    readToken: (provider) => readVmProviderToken(paths.home, provider),
    bootstrap: async (provider) => (await provisionMemberVm(provider)).bootstrap,
    onPhase: reportIssueVmPhaseSteps,
  });
  if (hetznerRuntime && !options?.issueVmDrivers) issueVmDrivers.hetzner = hetznerRuntime.driver;
  const issueVmProviders = () =>
    options?.issueVmDrivers
      ? (Object.keys(issueVmDrivers) as IssueVmProvider[])
      : [
          ...enabledIssueVmProviders(issueVmDrivers, paths.home, memberVmSettings()),
          ...(hetznerRuntime?.placement() ? (["hetzner"] as const) : []),
        ];
  const MEMBER_VM_STOP_WAIT_MS = 15_000;
  const memberVmControl = memberVmRunnerControl({
    store,
    dispatchRoot: runnerConfig === null ? (runnerDispatch?.root ?? null) : null,
    listener: () => runnerHttp,
  });
  // Pool read/adopt routes use the exe.dev pool API. VM operations use the plugin.
  const exeDevMemberProvider: VmProvider = {
    id: "exe-dev",
    createVm: (name, size, request) =>
      exeDevVmAdapter.create(name, size ?? {}, request?.key ?? name),
    async getVm(name) {
      const vm = await exeDevVmAdapter.inspect(name);
      if (vm === null) throw new ProvisioningError("getVm", "missing", `No VM ${name}`);
      return { name, ...vm };
    },
    deleteVm: exeDevVmAdapter.delete,
    execVm: exeDevVmAdapter.exec,
  };
  const provisionMemberVm = createMemberVmProvisioning({
    sizes: memberVmSizes,
    tailscaleAuthKey,
    providers: [boatProvider],
    requireInboundBeforeBootstrap: new Set<VmProvider["id"]>(["boat"]),
    guardInstall: (id, name, action) =>
      id === "boat" ? boatAdapter.bootstrap.withInstallFirewall(name, action) : action(),
    exeDev: exeDevMemberProvider,
    ...(options?.memberVm ? { bootstrap: options.memberVm.bootstrap } : {}),
    installer: () => {
      try {
        return readFileSync(assetPath("deploy/linux/install.sh"), "utf8");
      } catch (caughtError3) {
        journalCaught(
          caughtError3,
          "index.installer.readFileSync",
          null,
          "optional file may be absent",
        );
        return null;
      }
    },
    publicUrl: runtime.publicUrl,
    runnerUrl: loadRunnerUrl(envSource, startup.settings.env),
    latestRelease: () => latestRunnerRelease(),
    runnerControl: async () => {
      await runnerReady;
      return memberVmControl();
    },
  });
  // A delegated parent runs each sub-issue in its own Linear session.
  const parents =
    workspace && linear?.tracker && linear.issueLifecycle
      ? createParentDelegations({
          store,
          tracker: linear.tracker,
          lifecycle: linear.issueLifecycle,
          ...(linear.startSession && runtime.publicUrl
            ? { startSession: linear.startSession }
            : {}),
          resumeSession: async (sessionId) => {
            const event = await linear.webhook.store.get(sessionCreatedKey(sessionId));
            if (!event || !linear.webhook.onEvent)
              throw new Error("Wait for Linear to refresh this sub-issue session.");
            if ((await linear.webhook.onEvent(event)) === false)
              throw new Error("Sub-issue session admission is awaiting access.");
          },
          origin: runtime.publicUrl ?? "http://127.0.0.1:8787",
        })
      : null;
  const placement = createRunnerPlacement({
    store,
    ...signInChecks,
    ...(parents ? { sessionActorSteps: parents.actorSteps } : {}),
  });
  const placementBrowser = createRunnerPlacementBrowser({ store });
  const agentAuth = createAgentAuth({ store, secretsDir: paths.secretsDir });
  periodic.push({
    queue: "agent.auth.refresh",
    everyMs: 60_000,
    atStartup: true,
    run: () => agentAuth.tick(),
  });
  const accountUsage = createAccountUsage({
    store,
    secretsDir: paths.secretsDir,
    refresh: (id) => agentAuth.refresh(id),
  });
  periodic.push({
    queue: "agent.usage.poll",
    everyMs: 300_000,
    atStartup: true,
    run: () => accountUsage.tick(),
  });
  const accountManagement = createAccountManagement({
    store,
    agentAuth,
    secretsDir: paths.secretsDir,
    checkClaudeToken: (token) => checkClaudeToken(token),
    checkApiKey: (agent, key) => checkApiKey(agent, key),
  });
  const sessionMovesStop = new AbortController();
  const memberVmUsability: VmProviderUsabilitySource = {
    store,
    keySaved: (id) =>
      options?.memberVm !== undefined || readVmProviderToken(paths.home, id) !== null,
    offProviders: () => memberVmSettings()?.offProviders,
  };
  const memberVmHttp = createMemberVmHttp({
    store,
    available: createVmAvailable,
    provider: async () => (await chooseVmProvider(memberVmUsability)).provider,
    usable: (provider) => usableVmProvider(provider, memberVmUsability),
    creationProvider: async () => {
      const { provider, usability } = await chooseVmProvider(memberVmUsability);
      if (!usability.usable) return null;
      if (provider === "exe-dev") return { id: provider, label: "exe.dev" };
      if (provider === "boat") return { id: provider, label: "Boat" };
      return null;
    },
    exeDev: options?.memberVm?.exeDev ?? memberVmExeDev,
  });
  const githubRead = (repository: { owner: string; repo: string }) => () => {
    const binding = githubBinding(
      authProvider(
        runtime,
        { ...repository, remoteUrl: githubHttpsUrl(repository.owner, repository.repo) },
        "read",
        resolveApp,
      ),
    );
    if (!binding)
      throw new Error(
        `The GitHub App installation does not cover ${repository.owner}/${repository.repo}.`,
      );
    return { ...binding, ...repository };
  };
  const githubCommits = (repository: { owner: string; repo: string }): GitHubCommits => {
    const read = githubRead(repository);
    return {
      ref: (ref, signal) => readRef({ ...read(), ref, signal }),
      contains: async (tip, sha, signal) =>
        (await branchContains({ ...read(), branch: tip, sha, signal })).contains,
      commit: (sha, signal) => readCommit({ ...read(), sha, signal }),
    };
  };
  const storedCheckpoint =
    (bundles: RunBundles) =>
    async (itemId: string, workspaceId: string, sha: string): Promise<StoredCheckpoint | null> => {
      const receipt = await bundles.latest(itemId, workspaceId, "checkpoint", sha);
      if (!receipt) return null;
      const [owner = "", repo = ""] = receipt.repository.split("/");
      const repository = { owner, repo, remoteUrl: githubHttpsUrl(owner, repo) };
      return {
        ...receipt,
        async publish(ref, expected, beforePush) {
          const binding = githubBinding(authProvider(runtime, repository, "write", resolveApp));
          if (!binding)
            throw new Error(`The GitHub App installation does not cover ${owner}/${repo}.`);
          return publishStoredBundle(receipt, {
            ...binding,
            bundles,
            ref,
            expected,
            beforePush,
          }).then(
            () => true,
            (error: unknown) => {
              if (!(error instanceof RunBundleCorruptError)) throw error;
              journalCaught(error, "index.storedCheckpoint.publish", receipt.itemId);
              return false;
            },
          );
        },
      };
    };
  const sourceRepository = installedSourceRepository();
  const deployLag = createDeployLagCheck(
    store,
    sourceRepository && githubSourceRepository(sourceRepository, githubRead(sourceRepository)),
  );
  const remote = placeOnRunner
    ? runnerReady.then((coordinator) => {
        if (!coordinator?.transcripts) throw new Error("Remote transcript storage is unavailable.");
        return {
          agents: createRemoteAgentRunner({
            store,
            ...coordinator,
            fetchCandidate: fetchRunnerCandidate,
            checkpointBot: repositoryAccess?.checkpointBot,
            storedCandidates: githubCommits,
            ...(coordinator.runBundles && {
              storedCheckpoint: storedCheckpoint(coordinator.runBundles),
            }),
            placement,
            instanceId: instance.id,
          }),
          sessions: createRemoteSessionAgentRunner({
            store,
            helpers: coordinator.helpers,
            placement,
          }),
        };
      })
    : undefined;
  void remote?.catch((caughtError4) => {
    journalCaught(caughtError4, "index.startPaws", null);
  });
  const readOnlyHelper = createFindingGroupHelper({
    store,
    helpers: async () => {
      const coordinator = await runnerReady;
      if (!coordinator) throw new Error("A paired runner is required for finding grouping.");
      return coordinator.helpers;
    },
    placement: createRunnerPlacement({ store, ...signInChecks }),
    profile: () => resolveAgentProfiles(loadSettings(paths.home)).implementer,
  });
  const findingGrouping = linear?.findingIssues
    ? await createFindingGrouping({
        store,
        issues: linear.findingIssues,
        helper: readOnlyHelper,
        sources: async (workspaceId) => {
          const clientId = await linearClientId();
          return clientId ? workspaceGroupingSources(store, workspaceId, clientId) : [];
        },
      })
    : null;
  const remoteExecution: OrchestratorOptions["remoteExecution"] = remote
    ? {
        dispatchOnAssignment: true,
        cancelItem: async (itemId) => {
          const backend = await remote;
          await backend.agents.cancelItem(itemId);
        },
        commandsGone: (q, itemId, since) => remoteCommandsGoneSteps(q, itemId, since),
        runInProgress: async (runId) => (await remote).agents.runInProgress(runId),
        slotFree: () =>
          store.run(function* (q) {
            const now = Date.now();
            for (const host of yield* enabledRunnerIdsSteps(q))
              if (yield* runnerHasCapacitySteps(q, host.id, now)) return true;
            return false;
          }),
        agentForItem: (itemId, onDispatch) => async (input) => {
          input.signal?.throwIfAborted();
          await ready;
          const backend = await remote;
          input.signal?.throwIfAborted();
          return backend.agents.forItem(itemId, onDispatch)(input);
        },
        agentForSession: (sessionId, purpose, onLaneWait, itemId, runnerId) => async (input) => {
          input.signal?.throwIfAborted();
          await ready;
          const backend = await remote;
          input.signal?.throwIfAborted();
          return backend.sessions.forSession(
            sessionId,
            purpose,
            onLaneWait,
            itemId,
            runnerId,
          )(input);
        },
      }
    : unavailableRemoteExecution();
  // Move to another runner on the runner card: the runner hands the session over and the
  // failover in `forItem` resumes it on another eligible runner.
  const sessionMoves = remote
    ? createRunnerSessionMoves({
        store,
        signal: sessionMovesStop.signal,
        handOver: async (itemId, signal) => (await remote).agents.handOverItem(itemId, signal),
      })
    : undefined;
  async function stopRunner() {
    runnerStopping = true;
    sessionMovesStop.abort();
    await runnerReady.catch((caughtError5) => {
      journalCaught(caughtError5, "index.stopRunner", null);
    });
    await runner?.stop();
  }
  type StopGroups = Parameters<typeof stopPawsComponents>[0]["groups"];
  const issueVmSweep = createIssueVmSweep(store, {
    drivers: issueVmDrivers,
    canPlaceHetzner: () => hetznerRuntime?.placement() ?? false,
    onPhase: reportIssueVmPhaseSteps,
  });
  const issueVmStage = { name: "issue VM lifecycle", stop: issueVmSweep.stop };
  const abortStage = {
    name: "abort",
    stop: () => {
      runnerStopping = true;
      abort.abort();
    },
  };
  const stopStarted = (groups: StopGroups, timers: readonly Timer[] = []) =>
    stopPawsComponents({
      groups: [
        ...groups,
        [{ name: "workspace", stop: () => workspace?.stop() }],
        [{ name: "runner", stop: stopRunner }],
      ],
      flush: () => prepareShutdown(store, Date.now(), undefined, instance.id),
      close: async () => {
        releaseSettings();
        stopTransitionLogs();
        for (const timer of timers) clearInterval(timer);
        try {
          await store.run((q) => stopInstanceSteps(q, instance.id, Date.now()));
        } finally {
          await database.close();
        }
      },
    });
  const startFailed = async (error: unknown, started: StopGroups[number]): Promise<never> => {
    await stopStarted([[abortStage, issueVmStage], started]).catch((stopError: unknown) => {
      journalCaught(stopError, "index.startPaws.startFailed", null);
    });
    throw error;
  };
  const ready = Promise.all([
    workspace && Promise.race([workspace.access, reconnectNeeded.promise]),
    runnerReady,
    remote,
  ]).then(() => {
    if (runnerStopping) throw new Error("Paws is stopping.");
  });
  void ready
    .then(() => completeSecretStart(paths.secretsDir))
    .catch((caughtError6) => {
      journalCaught(
        caughtError6,
        "index.startPaws.ready",
        null,
        runnerStopping &&
          caughtError6 instanceof Error &&
          caughtError6.message === "Paws is stopping."
          ? "shutdown interrupted startup"
          : undefined,
      );
    });
  const verifyDelegatingMember = async (
    scope: HootIssueScope,
    principal: Pick<WorkspacePrincipal, "workspaceId" | "userId">,
    signal: AbortSignal,
  ) => {
    if (!workspace || !linear.memberships || linearReconnect || (await linearRevoked()))
      return null;
    const current = await workspace.access;
    if (current.organizationId !== scope.organizationId) return null;
    const load = () =>
      store.run(function* (q) {
        const row = yield* getWorkspaceSteps(q, principal.workspaceId);
        return row?.organizationId === scope.organizationId
          ? yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId)
          : null;
      });
    const member = await load();
    // A Linear issue needs a Linear account, so a member who signed in with GitHub only is refused.
    const linearUserId = member?.linearUserId ?? null;
    if (
      !member ||
      linearUserId === null ||
      !canAct({ id: linearUserId, teamId: scope.teamId, member }, "delegate").allowed
    )
      return null;
    const identity = await linear.memberships.member(scope.organizationId, linearUserId, signal);
    const latest = await load();
    return latest?.linearUserId === linearUserId &&
      canAct({ id: linearUserId, teamId: scope.teamId, member: latest, identity }, "delegate")
        .allowed
      ? {
          workspaceId: latest.workspaceId,
          userId: latest.userId,
          linearUserId,
        }
      : null;
  };
  let jobLoop: JobLoop | null = null;
  // The source plugins Paws ships are offered while the experimental plugin system is on.
  const issueSourcePlugins =
    options?.issueSources ??
    (experimentalSettings(paths.home).pluginSystem
      ? (await import("./plugins")).builtinIssueSources()
      : []);
  // What a source plugin's session mirror sends back is applied as the same act on the session page.
  const sessionMirror = createSessionMirror({
    db: store,
    providers: options?.issueProviders ?? [],
    works: roleRunsJobs(runtime.role),
    acts: sessionPageActs({
      db: store,
      send: () => (orchestrator ? (input) => orchestrator!.sendFromPaws(input) : null),
      submit: () => (orchestrator ? (input) => orchestrator!.answerFromPaws(input) : null),
      stop: () => executionControls?.stopAs ?? null,
    }),
  });
  // Whether a workspace's Linear deliveries go to the plugin: its own choice or the default.
  const onLinearPluginPath = async (workspaceId: string) =>
    (await store.run((q) => effectiveLinearPluginPathSteps(q, workspaceId))).mode === "plugin";
  let sharedLinearAuth: Promise<LinearAuth> | null = null;
  const oldLinearAuth = () =>
    (sharedLinearAuth ??= createLinearAuth({
      db: store,
      secretsDir: paths.secretsDir,
      clientId: null,
      clientSecret: null,
      client: linearClient,
    }));
  // Both paths use the old path's one token while it is kept as a way back.
  const linearAuthFacade: LinearAuth = {
    hasToken: async () => (await readStoredToken(store, paths.secretsDir)) !== null,
    ensureFresh: async () => (await oldLinearAuth()).ensureFresh(),
    forceRefresh: async () => (await oldLinearAuth()).forceRefresh(),
  };
  const linearSource = options?.linearPlugin
    ? createLinearSource({ env: envSource, sharedAuth: () => linearAuthFacade })
    : null;
  const allIssueSources = [
    ...issueSourcePlugins,
    ...(linearSource ? [gateLinearSource(linearSource, onLinearPluginPath)] : []),
  ];
  const issueIntake =
    (options?.issueProviders?.length ?? 0) > 0 || allIssueSources.length > 0
      ? createIssueIntake({
          db: store,
          providers: options?.issueProviders ?? [],
          authorize: authorizeWorkspaceMemberByEmail(store),
          sessionEvents: (mirrored, events) => sessionMirror.receive(mirrored, events),
          handlers: {
            start:
              options?.issueStart ??
              (async (request) => {
                // A Linear start that the old path already took stays there.
                if (
                  isLinearSourceInstance(request.instance) &&
                  (await store.transaction((q) =>
                    claimLinearDeliverySteps(q, {
                      dedupeKey: request.eventKey,
                      sessionId: null,
                      sessionStartKey: request.eventKey,
                      workspaceId: request.owner.workspaceId,
                      path: "plugin",
                      now: Date.now(),
                    }),
                  )) !== "plugin"
                )
                  return {
                    kind: "refused" as const,
                    reason: "The built-in Linear path already took this start.",
                  };
                return startWorkFromIssue(store, request);
              }),
          },
        })
      : null;
  const issueSources =
    issueIntake && allIssueSources.length > 0
      ? createIssueSources({
          db: store,
          sources: allIssueSources,
          intake: issueIntake,
          secrets: {
            seal: (name, value) => sealSecret(paths.secretsDir, name, value),
            open: (name, text) => openSecret(paths.secretsDir, name, text),
          },
          publicUrl: runtime.publicUrl,
        })
      : null;
  const linearWebhookDeps = linear?.webhook ?? (webhooks ? { store: inbox } : undefined);
  // The Linear plugin path takes a workspace's deliveries once its Linear install is connected and
  // served. A provider a test registers under the Linear name counts for every workspace.
  const testLinearProvider = (options?.issueProviders ?? []).some(
    (entry) => entry.instance === LINEAR_ISSUE_PROVIDER,
  );
  const linearInstanceFor = async (workspaceId: string | null): Promise<string | null> => {
    if (testLinearProvider) return LINEAR_ISSUE_PROVIDER;
    if (workspaceId === null || !linearSource || !issueSources) return null;
    const install = linearSource.install(workspaceId);
    if (install === null || !(await install.connection()).connected) return null;
    return install.instance;
  };
  const linearPluginWired = issueIntake !== null && (testLinearProvider || linearSource !== null);
  const linearPath = linearWebhookDeps
    ? createLinearPathRouter({
        webhookSecret: () => linearWebhookSecret(store, paths.home, envSource),
        ...(linearPluginWired && issueIntake
          ? {
              plugin: async (request: Request, workspaceId: string | null) => {
                const linearInstance = await linearInstanceFor(workspaceId);
                if (linearInstance === null)
                  return Response.json({ ok: false, reason: "unavailable" }, { status: 503 });
                return issueIntake.handleWebhook(linearInstance, request);
              },
              pluginReadyFor: async (workspaceId: string | null) =>
                (await linearInstanceFor(workspaceId)) !== null,
            }
          : {}),
        store: {
          modeFor: (organizationId) =>
            store.run(function* (q) {
              const found =
                organizationId === null
                  ? null
                  : yield* workspaceForOrganizationSteps(q, organizationId);
              if (!found) return { workspaceId: null, mode: "builtin" as const };
              const setting = yield* effectiveLinearPluginPathSteps(q, found.id);
              return { workspaceId: found.id, mode: setting.mode };
            }),
          claim: (input) => store.transaction((q) => claimLinearDeliverySteps(q, input)),
          record: (input) => store.run((q) => recordLinearWatchSteps(q, input)),
        },
      })
    : undefined;
  let server: Bun.Server<undefined>;
  try {
    server = startServer({
      ...(linearPath ? { linearPath } : {}),
      ...(issueIntake
        ? {
            issueIntake: {
              // Linear reaches its plugin through /webhooks/linear only, past the path switch.
              handleWebhook: (target: string, request: Request) =>
                linearSource && isLinearSourceInstance(target)
                  ? Promise.resolve(new Response("not found", { status: 404 }))
                  : issueIntake.handleWebhook(target, request),
            },
          }
        : {}),
      ...(issueSources ? { issueSources } : {}),
      healthOnly: !components.web,
      ...(issueVmDebugScope && linear.hootIssues
        ? {
            issueVmDebug: createIssueVmDebug({
              scope: issueVmDebugScope,
              tracker: linear.hootIssues,
              store,
              member: verifyDelegatingMember,
            }),
          }
        : {}),
      ...(hootConfig
        ? {
            hootIntegration: createHootIntegration({
              config: hootConfig,
              tracker: linear.hootIssues,
              store,
              secretsDir: paths.secretsDir,
              // With no Linear values, Hoot starts Paws work and needs no Linear connection.
              enabled: async () =>
                hootConfig.linear === null ||
                (!!workspace && !linearReconnect && !(await linearRevoked())),
              member: verifyDelegatingMember,
            }),
          }
        : {}),
      role: runtime.role,
      storageUsage,
      telemetry,
      deployLag,
      costs: createCostsHandler(store),
      costExportStorage: s3,
      issueVmProviders,
      doctor: async (scope) => {
        let sourceChecks: { name: string; ok: boolean; detail: string; fix?: string }[] = [];
        try {
          sourceChecks = ((await issueSources?.health(scope?.workspaceId ?? null)) ?? []).map(
            (row) => ({
              name: row.label,
              ok: row.ok,
              detail: row.detail ?? (row.ok ? "ok" : "needs attention"),
              ...(row.fix === null ? {} : { fix: row.fix }),
            }),
          );
        } catch (error) {
          journalCaught(error, "index.doctor.issueSources", null);
        }
        const pluginChecks =
          vmPlugins.experimental !== null && experimentalSettings(paths.home).pluginSystem
            ? [
                {
                  name: "Experimental plugins",
                  ok: true,
                  detail:
                    vmPlugins.experimental
                      .list()
                      .map(
                        ({ kind, name, implementationVersion }) =>
                          `${kind}:${name}@${implementationVersion}`,
                      )
                      .join(", ") || "None installed",
                },
              ]
            : [];
        return realProbe(envSource, store, githubGitReader).then(
          async (probe) => [
            ...doctorChecks(probe, { deployLagUnavailable: await deployLagUnavailable(deployLag) }),
            ...pluginChecks,
            ...sourceChecks,
          ],
          (error: unknown) => [
            {
              name: "doctor",
              ok: false,
              detail: error instanceof Error ? error.message : String(error),
            },
            ...pluginChecks,
            ...sourceChecks,
          ],
        );
      },
      vmPluginCatalogue: () => {
        const entries = [
          {
            id: "exe-dev",
            label: "exe.dev",
            credential: {
              key: "exeDev",
              label: "exe.dev API token",
              help: "Connect an exe.dev account for runner VMs.",
            },
            canCheck: true,
            canPlace: true,
            canCreateMemberVm: true,
            configuration: vmPlugins.settings.exeDev,
          },
          {
            id: "boat",
            label: "Boat",
            credential: {
              key: "boat",
              label: "Boat API key",
              help: "Connect a Boat workspace for runner VMs.",
            },
            canCheck: true,
            canPlace: true,
            canCreateMemberVm: true,
            configuration: vmPlugins.settings.boat,
          },
          {
            id: "hetzner",
            label: "Hetzner Cloud",
            configuration: vmPlugins.hetznerSettings(),
            canPlace: hetznerRuntime?.placement() === true,
            operatorStatus: {
              set: hetznerRuntime != null && vmPlugins.hetznerTokenReadable(),
              off: hetznerRuntime?.placement() !== true,
            },
            note:
              vmPlugins.hetznerUi.profiles.length > 0
                ? `Choose an operator-approved profile: ${vmPlugins.hetznerUi.profiles.map(({ value }) => value).join(", ")}. Restart to apply the new profile.`
                : vmPlugins.hetznerUi.selected && vmPlugins.hetznerTokenReadable()
                  ? vmPlugins.hetznerUi.hardVeto
                    ? "The host currently forbids new placement. Cleanup is still available."
                    : "Placement changes apply after all Paws processes restart. The chosen profile cannot be changed."
                  : hetznerRuntime
                    ? vmPlugins.hetznerTokenReadable()
                      ? "Token configured."
                      : "Save the first token below. An approved profile and current quote are still required for placement."
                    : "Needs an operator-approved Ubuntu profile, runner release and quote before setup.",
          },
        ] as const;
        return entries.filter(({ id }) => vmPlugins.resolveInstalled("vm-provider", id));
      },
      vmProviderChecks: {
        run: (name, signal) => vmProviderChecks.runVmProviderCheck(name, signal),
        nextCheckAt: () => store.run((q) => jobRunAtByKeySteps(q, VM_PROVIDER_CHECK_JOB)),
      },
      probeCollection: (request, context) =>
        handleProbeCollectionRequest(request, { ...context, collection: probeCollection }),
      server: options?.server,
      linearUsage: linear === null ? undefined : () => linear.usage(),
      riskApproval: async (itemId) => orchestrator?.riskDisplay(itemId) ?? null,
      riskSettingsChanged: () => orchestrator?.refreshRiskDisplaySettings(),
      async onboarding(request, client) {
        if (!reconnectLinear || new URL(request.url).pathname.startsWith("/webhooks/")) return null;
        try {
          return linearReconnect || (await linearRevoked())
            ? await reconnectLinear(request, client)
            : null;
        } catch (error) {
          journalCaught(error, "index.startPaws.linearOnboarding", null);
          return new Response("Linear onboarding unavailable.", { status: 503 });
        }
      },
      ...(linear?.findingIssues ? { findingGroups: { issues: linear.findingIssues } } : {}),
      hostname: env.host,
      blockerChecks: async (request, _principal, sessionIds) =>
        blockerChecks?.(request, sessionIds) ??
        Response.json({ error: "Blocker checks are starting." }, { status: 503 }),
      improvements: withRetroReaderIndexes(
        store,
        retroArtifacts,
        createImprovementsHttp({
          store,
          ...(linear?.improvementIssues ? { lookup: linear.improvementIssues } : {}),
          ...(linear?.improvementDelivery ? { linear: linear.improvementDelivery } : {}),
          ...(linear?.startSession ? { startSession: linear.startSession } : {}),
          dashboardUrl: dashboardUrl(runtime.publicUrl ?? "http://127.0.0.1:8787"),
          // Old retro items stay readable only to members who may read their evidence.
          retroEvidence: function* (q, principal, sessionIds, retroId) {
            return (
              (yield* retroReaderAccessSteps(q, retroArtifacts, principal, sessionIds, retroId))
                ?.readable ?? null
            );
          },
        }),
      ),
      executionControls: async (...args) =>
        executionControls?.handle(...args) ??
        Response.json({ error: "Execution controls are starting." }, { status: 503 }),
      readRepositoryAccess: (repository, signal) => repositoryReadCheck(repository, "read", signal),
      mcpControls: () => executionControls,
      ...(tls ? { tls } : {}),
      ...(proxy ? { proxy } : {}),
      ...(workspace ? { workspaceAccess: workspace.access } : {}),
      runnerModels: runnerModels.browser,
      agentAccounts: accountManagement,
      ...(runnerConfig === null
        ? {}
        : {
            runnerHostEnrollment: (request: Request) =>
              runnerHttp
                ? runnerHttp.hostEnrollment(request)
                : Promise.resolve(
                    Response.json({ error: "Runner control is starting." }, { status: 503 }),
                  ),
            runnerControl: async (
              request: Request,
              principal: WorkspacePrincipal,
              sessionIds: readonly string[],
            ) =>
              (await memberVmHttp(request, principal)) ??
              (await placementBrowser(request, principal)) ??
              (await sessionMoves?.fetch(request, principal)) ??
              (runnerHttp
                ? await runnerHttp.browser(request, principal, sessionIds)
                : Response.json({ error: "Runner control is starting." }, { status: 503 })),
          }),
      port: env.port,
      linearWebhookSecret: () => linearWebhookSecret(store, paths.home, envSource),
      githubWebhook: {
        accept: async (delivery) => {
          if (delivery.event === "release")
            void reconciler
              ?.recheckBlocked(abort.signal)
              .catch((error) => journalCaught(error, "index.githubWebhook.release", null));
          const moved = mainCommitRepository(delivery.event, delivery.body);
          if (moved) await store.transaction((q) => liftStartupPausesSteps(q, moved, "main moved"));
          return acceptGitHubDelivery(store, delivery, Date.now(), commentFilter, (itemId, body) =>
            orchestrator ? orchestrator.followUpRunningAgent(itemId, body) : false,
          );
        },
      },
      linearWebhook: linearWebhookDeps,
      webhooks: webhooks || env.githubWebhookSecret !== null,
      db: store,
      store,
      jobLoop: roleRunsJobs(runtime.role) ? () => jobLoop?.liveness() ?? null : undefined,
      instanceId: instance.id,
      healthDisk: {
        paths: { tmpdir: tmpdir(), pawsHome: paths.home },
        statfs: options?.healthStatfs,
      },
      statusEnv: envSource,
      closeoutHome: paths.home,
      readAgentTranscript: async (runId) => (await runnerReady)?.transcripts?.readAccepted(runId),
      checkActivity: {
        openEvent: async (row) => (await runnerReady)?.work.openEvent(row),
        reviewerPlacement: (itemId, profile, now) =>
          store.run((q) =>
            itemRunnerVerdictsSteps(q, store, { itemId, ...profile, now }, signInChecks),
          ),
      },
      evidenceDir: paths.evidenceDir,
      evidenceObjects,
      closeoutEvidence,
      workFiles,
      visualReviewChanges: async (input) =>
        orchestrator ? orchestrator.requestVisualReviewChanges(input) : "rejected",
      linkAsks: (request, principal, sessionIds) =>
        handleLinkAskAnswer(request, {
          store,
          principal,
          sessionIds,
          submit: async (input) => (orchestrator ? orchestrator.decideLinkAsk(input) : "rejected"),
        }),
      sessionTimeline: (request, principal, sessionIds) =>
        handleSessionTimeline(request, { store, principal, sessionIds }),
      sessionMessages: (request, principal, sessionIds) =>
        handleSessionMessage(request, {
          store,
          principal,
          sessionIds,
          send: async (input) => (orchestrator ? orchestrator.sendFromPaws(input) : "rejected"),
          queue: !roleRunsJobs(runtime.role),
        }),
      needsInput: (request, principal, sessionIds) =>
        handleNeedsInput(request, { store, principal, sessionIds }),
      questionAnswers: (request, principal, sessionIds) =>
        handleQuestionAnswer(request, {
          store,
          principal,
          sessionIds,
          submit: async (input) => (orchestrator ? orchestrator.answerFromPaws(input) : "rejected"),
          queue: !roleRunsJobs(runtime.role),
        }),
      findingIssues: createFindingIssueRoute({
        db: store,
        reviews: (itemId) => itemReviews(store, itemId, paths.home, envSource),
        // Linear is called only when someone files an issue, never when the page loads.
        file: linear?.tracker?.fileFindingIssue
          ? (request, fileOptions) => linear.tracker!.fileFindingIssue!(request, fileOptions)
          : undefined,
      }),
      readLinearArtifact: createLinearArtifactReader({
        store,
        secretsDir: paths.secretsDir,
        objects: linearArtifactObjects,
      }),
      ...(linear?.startSession ? { startLinearSession: linear.startSession } : {}),
      skillSettings: {
        home: paths.home,
        root: skillRegistry.root,
        resolver: skillRegistry.resolver,
        objects: skillRegistry.objects,
        updates: skillUpdates,
      },
      agentSettings: {
        readRunValues: async (identifier, workspaceId) =>
          (await orchestrator?.readRunValues(identifier, workspaceId)) ?? null,
        applyToWaiting: async () => (await orchestrator?.applyAgentSettingsToWaiting()) ?? 0,
        runnerReadiness: (agent) => activeRunnerReadiness(store, agent),
        fleet: () => activeAgentFleet(store),
        ...(linear?.tracker?.readBriefIssue
          ? {
              readIssue: (identifier: string, signal: AbortSignal) =>
                linear.tracker!.readBriefIssue!(identifier, { signal }),
            }
          : {}),
        home: paths.home,
        repos: repositories.map((value) => `${value.owner}/${value.repo}`),
        readRepositoryConfig,
        readRepositoryVm,
        riskGate: riskGateOn(runtime.publicUrl)
          ? { on: true }
          : { on: false, reason: RISK_GATE_NEEDS_PUBLIC_URL },
        upToDateRules: (signal: AbortSignal) =>
          repositoriesRequiringUpToDate({
            repositories,
            client: createFetchGitHubClient(),
            signal,
            token: async (candidate) =>
              (await authProvider(runtime, candidate, "read", resolveApp)?.token()) ?? null,
          }),
      },
    });
  } catch (error) {
    return startFailed(error, [{ name: "telemetry", stop: stopTelemetry }]);
  }

  storageUsage.start();
  const startedServer = [
    { name: "issue sources", stop: async () => issueSources?.stop() },
    { name: "issue intake", stop: async () => issueIntake?.stop() },
    { name: "session mirror", stop: () => sessionMirror.stop() },
    { name: "server", stop: () => server.stop(true) },
    { name: "storage usage", stop: () => storageUsage.stop() },
    { name: "telemetry", stop: stopTelemetry },
  ];
  // Connected installs register with intake before it starts, so their first poll runs.
  if (issueSources)
    await issueSources.start().catch((error: unknown) => startFailed(error, startedServer));
  issueIntake?.start();
  void sessionMirror
    .start()
    .catch((error: unknown) => journalCaught(error, "sessionMirror.start", null));
  void sweepTemporaryFiles({ paths, store }).catch((error: unknown) =>
    journalCaught(error, "storage-cleanup.sweep", null),
  );
  let running: LinearRunning = linear
    ? await linear.start().catch((error: unknown) => startFailed(error, startedServer))
    : down();
  if (linear)
    periodic.push({
      queue: "linear.catch-up",
      everyMs: POLL_INTERVAL_FAILING_MS,
      atStartup: true,
      startup: () => inbox.setCursor(POLL_DUE_CURSOR, 0),
      run: () => running.pollDue(),
    });

  const tracker = linear?.tracker ?? null;
  const managed = workspaceAdmitsStarts({
    workspace: workspace !== undefined,
    githubSignIn,
    linear: linear.tracker ? { issueLifecycle: linear.issueLifecycle !== null } : null,
  });
  if (!managed && !githubSignIn) journal(LINEAR_WORKSPACE_REQUIRED);
  const admission = createAdmission({ db: store, workspace: managed });
  const publicationGate = createPublicationGate({
    store,
    linear: () => publication,
    canMerge: async (itemId) => (await admission.canMerge(itemId)).ok,
  });
  if (components.worker) {
    await store.transaction((q) => liftStartupPausesSteps(q, null, "Paws started"));
    await store.transaction((q) => liftCheckHoldsSteps(q, null, "Paws started", Date.now()));
  }
  const enqueueMissingSnapshots = async () => {
    const targets = await store.run(missingSnapshotTargetsSteps);
    for (const target of targets)
      await enqueueJobOnce(store, {
        queue: "linear.item.reconcile",
        jobKey: `linear.item.reconcile:${target.itemId}`,
        payload: target,
        now: Date.now(),
      });
  };
  let commentAccess: Awaited<NonNullable<typeof workspace>["access"]> | null = null;
  void workspace?.access
    .then((access) => {
      commentAccess = access;
    })
    .catch((caughtError) => {
      journalCaught(caughtError, "index.commentAccess", null);
    });
  const teamMemberships = members;
  if (components.worker && workspace && tracker && teamMemberships)
    void workspace.access
      .then(async () => {
        const organization = await teamMemberships.installation(
          AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]),
        );
        const current = await store.run((q) => workspaceForOrganizationSteps(q, organization.id));
        if (current)
          await recordMissingProjectTeams({
            store,
            tracker,
            workspaceId: current.id,
            now: Date.now,
            signal: abort.signal,
          });
      })
      .catch((caughtError) => {
        journalCaught(caughtError, "index.recordMissingProjectTeams", null);
      });
  const improvementDelivery = linear?.improvementDelivery;
  if (improvementDelivery && workspace) {
    const access = workspace.access;
    periodic.push(
      ...improvementJobs({
        store,
        owner: `paws:${instance.id}:${process.pid}`,
        signal: abort.signal,
        linearFor: async (workspaceId) =>
          (await store.run((q) => getWorkspaceSteps(q, workspaceId)))?.organizationId ===
          (await access).organizationId
            ? improvementDelivery
            : null,
        sourceUrl: (improvementId) =>
          dashboardUrl(
            runtime.publicUrl ?? "http://127.0.0.1:8787",
            `/improvements/${encodeURIComponent(improvementId)}`,
          ),
      }),
    );
  }
  let mergeParallel = { at: -Infinity, value: 1 };
  const startedLinear = [
    { name: "Linear", stop: () => running.stop() },
    ...startedServer,
    { name: "reconciler", stop: () => reconciler?.close() },
    { name: "orchestrator", stop: () => orchestrator?.shutdown() },
  ];
  const loops = await startLoops({
    store,
    instanceId: instance.id,
    role: runtime.role,
    signal: abort.signal,
    observe: recordDuration,
    mergeParallel() {
      if (Date.now() - mergeParallel.at < 30_000) return mergeParallel.value;
      let value = mergeParallel.value;
      try {
        value = readMergeSettings(loadSettings(paths.home)).parallel;
      } catch (error) {
        journalCaught(error, "index.mergeParallel", null);
      }
      mergeParallel = { at: Date.now(), value };
      return value;
    },
    async prepare(created) {
      created.outbox.setTargetHandler(
        "webhook",
        workspaceWebhookDeliverer({
          store,
          secretsDir: paths.secretsDir,
          origin: runtime.publicUrl ?? "http://127.0.0.1:8787",
        }),
      );
      // A crashed instance's runs move to a live one without waiting for a restart.
      created.jobs.register(
        JOB_KIND.runnerTurn,
        runnerTurnWaitHandler(store, {
          instanceId: instance.id,
          takeOver: (only) =>
            takeOverGoneRuns(store, instance.id, Date.now(), { role: runtime.role, only }),
        }),
      );
      created.jobs.register(PUBLICATION_RECOVERY_JOB, async (job, context) => {
        const authority = await runnerReady;
        const bundles = authority?.runBundles;
        if (!authority || !bundles) throw new Error("The stored candidate bundle is unavailable.");
        const publish: PublishReceipt = async (stored, push) => {
          const receipt = await bundles.receipt(stored.id, stored.workspaceId);
          if (!receipt) throw new Error("The stored candidate bundle is unavailable.");
          const [owner = "", repo = ""] = receipt.repository.split("/");
          const repository = { owner, repo, remoteUrl: githubHttpsUrl(owner, repo) };
          const binding = githubBinding(authProvider(runtime, repository, "write", resolveApp));
          if (!binding) throw new Error(`GitHub access to ${receipt.repository} is unavailable.`);
          await publishStoredBundle(receipt, { ...binding, bundles, ...push });
        };
        await publicationRecoveryHandler(store, publish, (q, runId, workspaceId) =>
          authority.work.scopeSteps(q, runId, workspaceId),
        )(job, context);
      });
      created.jobs.register(RUN_TAKEOVER_JOB, async () => {
        await takeOverGoneRuns(store, instance.id, Date.now(), { role: runtime.role });
      });
      await enqueueJobOnce(store, {
        queue: RUN_TAKEOVER_JOB,
        jobKey: RUN_TAKEOVER_JOB,
        recurringEveryMs: RUN_TAKEOVER_MS,
        now: Date.now(),
      });
      created.jobs.register(VM_PROVIDER_CHECK_JOB, (_job, context) =>
        vmProviderChecks.runVmProviderChecks(context.signal),
      );
      await enqueueJobOnce(store, {
        queue: VM_PROVIDER_CHECK_JOB,
        jobKey: VM_PROVIDER_CHECK_JOB,
        recurringEveryMs: VM_PROVIDER_CHECK_EVERY_MS,
        now: Date.now(),
      });
      created.jobs.register(
        JOB_KIND.ciHistory,
        itemCiJob(store, (repository) => {
          const selected = repositoryBinding(repository);
          return selected && githubBinding(authProvider(runtime, selected, "read", resolveApp));
        }),
      );
      created.jobs.register(ISSUE_VM_SWEEP_JOB, () => issueVmSweep());
      created.jobs.register(ISSUE_VM_ADVANCE_JOB, async (job) => {
        const vmId = issueVmAdvanceJobVm(job.payload);
        if (vmId !== null) await issueVmSweep.start(vmId);
      });
      await enqueueJobOnce(store, {
        queue: ISSUE_VM_SWEEP_JOB,
        jobKey: ISSUE_VM_SWEEP_JOB,
        recurringEveryMs: ISSUE_VM_SWEEP_EVERY_MS,
        now: Date.now(),
      });
      void assignments
        ?.register(created.jobs)
        .catch((error: unknown) => journalCaught(error, "index.startPaws.assignments", null));
      void parents
        ?.register(created.jobs)
        .catch((error: unknown) => journalCaught(error, "index.startPaws.parents", null));
      registerMemberVmJob(created.jobs, {
        provision: provisionMemberVm,
        secrets: () => [...vmProviderKeys(), tailscaleAuthKey()],
        ...(options?.memberVm?.pollMs === undefined ? {} : { pollMs: options.memberVm.pollMs }),
      });
      registerMemberVmDeleteJob(created.jobs, {
        providers: [exeDevMemberProvider, boatProvider],
        stopTask: async (itemId) => {
          if (orchestrator === null) throw new Error("Paws is still starting. Retry the delete.");
          await submitCommand(store, orchestrator.bus, {
            type: "stop",
            source: "dashboard",
            itemId,
            requestedAt: Date.now(),
          });
          await Promise.race([
            orchestrator.interruptItem(itemId).catch((caughtError7) => {
              journalCaught(caughtError7, "index.stopTask.interruptItem", itemId);
            }),
            Bun.sleep(MEMBER_VM_STOP_WAIT_MS),
          ]);
        },
        disconnect: () =>
          void runnerReady
            .then(() => runnerHttp?.control.expireConnections())
            .catch((caughtError8) => {
              journalCaught(caughtError8, "index.disconnect.then", null);
            }),
        secrets: () => [...vmProviderKeys(), tailscaleAuthKey()],
      });
      const conversations = placeOnRunner
        ? runnerReady.then((coordinator) =>
            coordinator
              ? createConversationTurns({ store, helpers: coordinator.helpers, ...signInChecks })
              : null,
          )
        : Promise.resolve(null);
      const githubClient = createFetchGitHubClient();
      const attached = attachOrchestrator({
        accountChecks: signInChecks,
        store,
        instanceId: instance.id,
        jobs: created.jobs,
        outbox: created.outbox,
        executes: components.worker,
        pawsRoot: paths.home,
        linearSessionDetail: () =>
          linearSessionDetail(readSettingSections(paths.home)["linear_session"]),
        tracker,
        linearTaskModes: true,
        appLogin: (repository) => commentFilter.appLogin(repository),
        commentFilter,
        remoteExecution,
        readRepositoryConfig: (mirror) => readMirrorRepositoryConfig(mirror, githubGitReader),
        readDescriptionConfig: readRepositoryConfig,
        repositoryProfile: function* (q, itemId, role, profile, repository) {
          try {
            return yield* repositoryProfileSteps(q, placement, itemId, role, profile, repository);
          } catch (error) {
            journalCaught(error, "index.repositoryProfile", itemId);
            return "agent availability could not be checked";
          }
        },
        modelCatalogs: function* (q, itemId) {
          if (!runner) return null;
          const scope = yield* itemOwnerScopeSteps(q, itemId);
          if (!scope) return null;
          const principal = { workspaceId: scope.workspaceId, userId: scope.ownerUserId };
          if (
            !workspaceMemberUsable(
              yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId),
            )
          )
            return null;
          return yield* runner.models.readSteps(q, principal);
        },
        ...(placeOnRunner
          ? {
              remoteFollowUp: async (itemId: string, body: string) =>
                (await runnerReady)?.results.deliverFollowUp(itemId, body) ?? false,
              conversations: () => conversations,
              ownerHasRunner: (q: Q, itemId: string, agent: string, now: number) =>
                itemOwnerHasEligibleRunnerSteps(q, { itemId, agent, now }),
              itemRunners: (
                q: Q,
                itemId: string,
                profile: { agent: string; model?: string | null },
                now: number,
                repository?: { owner: string; repo: string },
              ) =>
                itemRunnerVerdictsOutcomeSteps(
                  q,
                  store,
                  { itemId, ...profile, now, repository },
                  signInChecks,
                ),
              onRunnerHostRefusals: runnerHostRefusals.report,
              ownRunnerFree: (
                q: Q,
                itemId: string,
                profile: { agent: string; model?: string | null },
                now: number,
              ) => ownRunnerFreeSteps(q, store, { itemId, ...profile, now }, signInChecks),
              intakePlacement: placement,
              issueVmProvidersAvailable: () => issueVmProviders().length > 0,
              issueVmsOn: (q, owner) =>
                canCreateIssueVmSteps(q, { ...owner, providers: issueVmProviders() }),
              issueVm: function* (q, itemId, now, opts) {
                const scope = yield* itemOwnerScopeSteps(q, itemId);
                if (scope === null) return null;
                const binding = (yield* getWorkItemRepositorySteps(q, itemId)) ?? opts?.repository;
                const vmFile = ({ owner, repo }: { owner: string; repo: string }) => ({
                  name: `${owner}/${repo}`,
                  read: () => issueVmRepositoryFile(mirrorPath(paths.home, owner, repo)),
                });
                const unknown = !binding && opts?.repository === null;
                const candidates = unknown
                  ? yield* listRepositoryCandidatesSteps(
                      q,
                      (yield* getWorkItemSteps(q, itemId))?.sessionKey ?? null,
                      repositories,
                    )
                  : [];
                return yield* issueVmPlacementSteps(q, {
                  repository: binding ? vmFile(binding) : unknown ? undefined : null,
                  candidates: candidates.map(vmFile),
                  workspaceId: scope.workspaceId,
                  memberUserId: scope.ownerUserId,
                  itemId,
                  providers: issueVmProviders(),
                  hetznerSize: hetznerRuntime?.size,
                  now,
                  probeAgent: opts?.probeAgent,
                  ...(opts?.create === undefined ? {} : { create: opts.create }),
                });
              },
              runnerSetupNeed: (itemId: string, agent: string, now: number) =>
                store.run((q) => itemOwnerRunnerSetupNeedSteps(q, { itemId, agent, now })),
              eligibleRunner: (itemId: string, agent: string, now: number) =>
                store.run((q) => itemOwnerEligibleRunnerSteps(q, { itemId, agent, now })),
              repositoryRefusals: (itemId: string, now: number) =>
                store.run((q) => itemRepositoryRefusalsSteps(q, { itemId, now })),
              repositoryAllowedOn: (itemId: string, runnerId: string, now: number) =>
                store.run((q) => itemRepositoryAllowedOnSteps(q, { itemId, runnerId, now })),
              runnerSignIn: async (runId: string, agent: string, signal: AbortSignal) => {
                const [placed, coordinator] = await Promise.all([
                  runRunnerAvailability(store, runId),
                  runnerReady,
                ]);
                if (!placed || !coordinator) return null;
                return {
                  runner: placed.name,
                  signedIn: await coordinator.health.signedIn(placed.id, agent, signal),
                };
              },
              runnerRebase: async (
                item: WorkItemRecord,
                heads: { head: string; main: string },
                signal: AbortSignal,
              ) => {
                const now = Date.now();
                const target = await store.run((q) =>
                  itemRepositoryRunnerSteps(q, { itemId: item.id, now }),
                );
                const repository = await store.run((q) => getWorkItemRepositorySteps(q, item.id));
                if (!target || !repository)
                  return { outcome: "failed" as const, reason: "no eligible runner" };
                const name = `${repository.owner}/${repository.repo}`;
                const bot = await repositoryAccess?.checkpointBot?.(name);
                if (!bot) return { outcome: "failed" as const, reason: "no GitHub App bot" };
                const title = rebaseCommitTitle(
                  (await store.run((q) => getPullRequestDraftSteps(q, item.id)))?.title ??
                    item.title,
                );
                return rebaseOnRunner(
                  store,
                  {
                    runnerId: target.id,
                    workspaceId: target.workspaceId,
                    itemId: item.id,
                    repository: {
                      owner: repository.owner,
                      repo: repository.repo,
                      remoteUrl: repository.remoteUrl,
                    },
                    branch: item.branchName,
                    head: heads.head,
                    main: heads.main,
                    bot,
                    ...(title ? { title } : {}),
                    now,
                  },
                  signal,
                );
              },
            }
          : {}),
        linearAccess: linearTaskAccess ?? undefined,
        admission,
        journal,
        runnersUrl: dashboardUrl(runtime.publicUrl ?? "http://127.0.0.1:8787", "/runners"),
        publicUrl: runtime.publicUrl,
        authorizeLinearIntake: function* (q, sessionId, spec) {
          return (
            (!parents || (yield* parents.authorizeIntakeSteps(q, sessionId, spec))) &&
            (!workspace ||
              !assignments ||
              (yield* assignments.authorizeIntakeSteps(q, sessionId, spec)))
          );
        },
        ...(parents
          ? {
              linearIntakeScope: parents.scopeSteps,
              linearIntakeActor: parents.actorSteps,
              onLinearIntake: parents.acceptedSteps,
              adoptLinearParent: parents.adoptParentSteps,
            }
          : {}),
        authorizeLinearEvent: async (event, issueRead) => {
          if (
            !issueRead &&
            event.action === "created" &&
            event.issueId &&
            linear?.issueDelegation &&
            runtime.linearViewerId &&
            !(await linear
              .issueDelegation(event.issueId, runtime.linearViewerId)
              .catch((error: unknown) => {
                journalCaught(error, "index.authorizeLinearEvent.delegation", null);
                return true;
              }))
          )
            return NOT_DELEGATED;
          if (!workspace) return ACCEPTED;
          if (!(await (await workspace.access).authorizeLinearEvent(event))) return MEMBERS_ONLY;
          return (
            (await parents?.authorizeEvent(event)) ??
            (assignments ? assignments.authorize(event) : ACCEPTED)
          );
        },
        linearComments: {
          appUserId: runtime.linearViewerId,
          ...(workspace
            ? {
                authorize: async (actor: { id: string; teamId: string | null }) => {
                  commentAccess = await workspace!.access;
                  return commentAccess.authorizeLinearCommentActor(actor);
                },
                recheck: (q: Q, actor: { id: string; teamId: string | null }) =>
                  commentAccess?.recheckLinearCommentActorSteps(q, actor) ?? syncSteps(() => null),
              }
            : {}),
        },
        recheckLinearEvent: async (event) =>
          workspace
            ? (await (await workspace.access).recheckLinearEvent(event)) &&
              ((await parents?.recheckEvent(event)) ?? (await assignments?.recheck(event)) ?? true)
            : true,
        scheduling: async () => {
          await enqueueMissingSnapshots();
          return {
            ownerCap: ownerCap(paths.home),
            storedSessionMove: (q: Q, input: StoredSessionMove & { now: number }) =>
              storedSessionMoveSteps(q, store, input, signInChecks),
          };
        },
        publicationReady: (
          ...args: Parameters<NonNullable<OrchestratorOptions["publicationReady"]>>
        ) => publicationGate.publicationReady(...args),
        githubInstallation: createGitHubIntegration({
          runtime,
          env: envSource,
          resolveApp,
          repositoryForItem: (item) =>
            store.run(function* (q) {
              const bound = yield* getWorkItemRepositorySteps(q, item.id);
              if (bound) return bound;
              const answer = yield* getWorkItemRepositoryAnswerSteps(q, item.id);
              const selected =
                (yield* getWorkItemRepositoryChoiceSteps(q, item.id)) ??
                (answer ? repositoryAnswer(answer.answer, answer.candidates) : null);
              const configured = yield* listRepositoryCandidatesSteps(
                q,
                item.sessionKey,
                repositories,
              );
              return selected
                ? (configured.find(
                    (candidate) =>
                      candidate.owner === selected.owner &&
                      candidate.repo === selected.repo &&
                      candidate.remoteUrl === selected.remoteUrl,
                  ) ?? null)
                : configured.length === 1
                  ? configured[0]!
                  : null;
            }),
          accessForItem: (item) =>
            store.run(function* (q) {
              return (yield* getTaskModeSteps(q, item.id)) !== "code" &&
                (yield* taskRequiresRepositorySteps(q, item.id))
                ? "read"
                : "write";
            }),
          authorizeItem: async (item, signal, selectedRepository, { fresh }) => {
            const deny = <T>(result: T): T => {
              members?.forget();
              return result;
            };
            if (linearTaskAccess && !(await authorizeLinearTask(linearTaskAccess, item, signal)))
              return deny(false);
            if (!workspace) return true;
            const sessionKey = item.sessionKey;
            const session = sessionKey
              ? await store.run((q) => getLinearSessionInstallationSteps(q, sessionKey))
              : null;
            const organizationId = session?.organizationId;
            const currentWorkspace = organizationId
              ? await store.run((q) => workspaceForOrganizationSteps(q, organizationId))
              : null;
            const actorId = await store.run((q) => delegatedLinearUserIdSteps(q, item.id));
            if (!currentWorkspace?.organizationId || !actorId || !session?.teamId || !members)
              return deny(false);
            const currentOrganizationId = currentWorkspace.organizationId;
            const member = await store.run((q) =>
              workspaceLinearMemberSteps(q, currentWorkspace.id, actorId),
            );
            const identity = await members
              .member(currentOrganizationId, actorId, signal, { fresh })
              .catch((error: unknown) => {
                members?.forget();
                throw error;
              });
            const latest = await store.run((q) =>
              workspaceLinearMemberSteps(q, currentWorkspace.id, actorId),
            );
            const currentSession = sessionKey
              ? await store.run((q) => getLinearSessionInstallationSteps(q, sessionKey))
              : null;
            if (
              currentSession === null ||
              currentSession.organizationId !== session.organizationId ||
              currentSession.oauthClientId !== session.oauthClientId ||
              currentSession.appUserId !== session.appUserId ||
              currentSession.teamId !== session.teamId ||
              identity.organizationId !== currentOrganizationId ||
              identity.userId !== actorId
            )
              return deny(false);
            if (
              !canAct({ id: actorId, identity, member, teamId: session.teamId }, "github")
                .allowed ||
              !canAct({ id: actorId, identity, member: latest, teamId: session.teamId }, "github")
                .allowed
            )
              return deny(await store.run((q) => teamMemberDenialSteps(q, item)));
            const repositoryDenial = await teamRepositoryDenial(
              store,
              item,
              { workspaceId: currentWorkspace.id, teamId: session.teamId },
              selectedRepository,
            );
            return repositoryDenial ? deny(repositoryDenial) : true;
          },
          *currentIntegrationItem(q, item) {
            if (!workspace) return true;
            const session = item.sessionKey
              ? yield* getLinearSessionInstallationSteps(q, item.sessionKey)
              : null;
            const currentWorkspace = session?.organizationId
              ? yield* workspaceForOrganizationSteps(q, session.organizationId)
              : null;
            const actorId = yield* delegatedLinearUserIdSteps(q, item.id);
            if (!currentWorkspace || !actorId || !session?.teamId) return false;
            const member = yield* workspaceLinearMemberSteps(q, currentWorkspace.id, actorId);
            return (
              canAct({ id: actorId, member, teamId: session.teamId }, "github").allowed ||
              (yield* teamMemberDenialSteps(q, item))
            );
          },
          *integrationIdentity(q, item) {
            return JSON.stringify([
              yield* delegatedLinearUserIdSteps(q, item.id),
              (yield* getWorkItemRepositorySteps(q, item.id)) ??
                (yield* getWorkItemRepositoryChoiceSteps(q, item.id)),
              yield* latestCloseoutProgressMarkerSteps(q, item.id),
            ]);
          },
          *administratorsForItem(q, item) {
            const session = item.sessionKey
              ? yield* getLinearSessionSteps(q, item.sessionKey)
              : null;
            const currentWorkspace = session?.organizationId
              ? yield* workspaceForOrganizationSteps(q, session.organizationId)
              : null;
            if (!currentWorkspace) return [];
            const administrators: string[] = [];
            for (const member of yield* listWorkspaceMembersSteps(q, currentWorkspace.id)) {
              if (!workspaceMemberUsable(member) || !isWorkspaceAdmin(member.role)) continue;
              const linked = yield* workspaceUserLinearIdSteps(q, member.id);
              if (linked) administrators.push(linked);
            }
            return administrators;
          },
        }),
        commitPolicyForItem,
        pullRequestMember: delegatorPullRequestMember(store, workspace?.access),
        files: linear?.files,
        secretsDir: paths.secretsDir,
        linearArtifactObjects,
        closeoutEvidenceObjects: evidenceObjects,
        closeoutLogs,
        workFiles,
        mcpConnectionLive: mcpConnectionLive(store),
        evidence: runtime.publicUrl
          ? {
              publicUrl: runtime.publicUrl,
              root: paths.evidenceDir,
              objects: evidenceObjects,
              store: {
                save: (input) =>
                  createEvidenceStore({ store, root: paths.evidenceDir, objects: evidenceObjects })
                    .save(input)
                    .catch((error: unknown) => {
                      if (error instanceof EvidenceRejectedError)
                        throw new ArtifactRejectedError(error.message);
                      throw error;
                    }),
              },
            }
          : null,
        catchUp: async () => {
          await running.catchUp();
        },
        repositories,
        repositoryAccess: async (candidate, signal, access) => {
          const provider = authProvider(runtime, candidate, access, resolveApp);
          if (!provider) return false;
          return (access === "read" ? checkRepositoryReadAccess : checkRepositoryWriteAccess)({
            ...candidate,
            token: await provider.token(),
            app: provider.source === "app",
            signal,
          });
        },
        repositoryToken: async (_item, candidate, signal, access) => {
          signal.throwIfAborted();
          const provider = authProvider(runtime, candidate, access, resolveApp);
          if (!provider)
            throw new Error("The GitHub App installation does not cover this repository.");
          const token = await provider.token();
          signal.throwIfAborted();
          return token;
        },
        githubForRepository: (selected) =>
          githubBinding(authProvider(runtime, selected, "write", resolveApp), githubClient),
        githubMirrors: false,
        caps: {
          maxAwakeMs: runtime.maxAwakeMs,
          limits: () => resolveTimeLimits(loadSettings(paths.home), runtime.maxAwakeMs),
        },
      });
      orchestrator = attached;
      const controls = createExecutionControls({
        db: store,
        bus: attached.bus,
        getPort: () => attached,
        queue: !roleRunsJobs(runtime.role),
      });
      executionControls = controls;
      created.jobs.register(EXECUTION_CONTROL_JOB, async (job) => {
        await controls.runQueued(job);
      });
      created.jobs.register(QUESTION_ANSWER_JOB, async (job) => {
        await runQueuedAnswer(store, job, (input) => attached.answerFromPaws(input));
      });
      created.jobs.register(SESSION_MESSAGE_JOB, async (job) => {
        await runQueuedSessionMessage(store, job, (input) => attached.sendFromPaws(input));
      });
      if (workspace && linear?.tracker && linear.issueLifecycle) {
        reconciler = createItemReconciler({
          store,
          tracker: linear.tracker,
          lifecycle: linear.issueLifecycle,
          releases: createRunnerReleaseLookup((name) => {
            const binding = repositoryBinding(name);
            const github =
              binding && githubBinding(authProvider(runtime, binding, "read", resolveApp));
            return binding && github ? { ...binding, ...github } : null;
          }),
          deployed: (mergeSha) => runningDeployIncludes(deployLag, mergeSha),
          ...(parents ? { scopeSnapshot: parents.scopeSnapshot } : {}),
          onChanges: function* (q, changes) {
            for (const { itemId, issue } of changes.issues)
              yield* saveSchedulingContextSteps(q, {
                itemId,
                ...("projectId" in issue ? { projectId: issue.projectId } : {}),
                ...("projectLeadId" in issue ? { projectLeadId: issue.projectLeadId } : {}),
                priority: issue.priority,
              });
            yield* attached.applyDelegationChangesSteps(q, changes);
          },
          afterChanges: (changes) => attached.finishDelegationChanges(changes),
        });
        if (components.worker)
          void reconciler
            .recheckBlocked(abort.signal)
            .catch((error) => journalCaught(error, "index.reconciler.startupRecheck", null));
        publication = createPublicationReadiness({
          store,
          reconciler,
          canMerge: async (itemId) => (await admission.canMerge(itemId)).ok,
        });
        created.jobs.register("linear.redelegation", async (job) => {
          const lifecycle = linear?.issueLifecycle;
          const onEvent = linear?.webhook.onEvent;
          const startSession = linear?.startSession;
          if (!lifecycle || !onEvent) return;
          await linearCaller("redelegation", () =>
            checkRedelegation(
              {
                db: store,
                store: inbox,
                appUserId: runtime.linearViewerId,
                inspect: (issueId) => lifecycle.inspect(issueId, { signal: abort.signal }),
                onEvent,
                ...(startSession
                  ? {
                      startSession: (issueId: string) =>
                        startSession(
                          { kind: "issue", id: issueId },
                          dashboardUrl(runtime.publicUrl ?? "http://127.0.0.1:8787"),
                          abort.signal,
                        ),
                    }
                  : {}),
              },
              job.payload as { issueId: string; delegatedAtMs: number },
            ),
          );
        });
        created.jobs.register("linear.item.reconcile", async (job) => {
          const target = job.payload as { itemId: string; workspaceId: string };
          const item = await store.run((q) => getWorkItemSteps(q, target.itemId));
          const reconcile = () => reconciler?.reconcile({ ...target, signal: abort.signal });
          await linearCaller("item-reconcile", () =>
            item ? linearItem(item.key, reconcile, item.id) : reconcile(),
          );
          await attached.reconcileExecution();
        });
        created.jobs.register("linear.epics.reconcile", async () => {
          await linearCaller("epics-sweep", () => reconciler?.sweep({ signal: abort.signal }));
          await attached.reconcileExecution();
        });
        await enqueueJobOnce(store, {
          queue: "linear.epics.reconcile",
          jobKey: "linear.epics.reconcile",
          recurringEveryMs: 1_800_000,
          now: Date.now(),
        });
        const relations = createRelationsPolls({
          store,
          reconciler,
          lowBudget: async () =>
            linearBudgetIsLow((await linear?.usage())?.budget ?? null, Date.now()),
          reconcileExecution: () => attached.reconcileExecution(),
          read: (run) => linearCaller("relations-poll", run),
        });
        blockerChecks = createBlockerCheckRoute({
          store,
          polls: relations,
          blockedItemIds: reconciler.blockedItemIds,
          signal: abort.signal,
        });
        created.jobs.register("linear.relations.poll", async () => {
          await relations.all(abort.signal);
        });
        await enqueueJobOnce(store, {
          queue: "linear.relations.poll",
          jobKey: "linear.relations.poll",
          recurringEveryMs: RELATIONS_POLL_MS,
          now: Date.now(),
        });
        created.jobs.register("linear.relations.poll.blocked", async () => {
          await relations.blocked(abort.signal);
        });
        await enqueueJobOnce(store, {
          queue: "linear.relations.poll.blocked",
          jobKey: "linear.relations.poll.blocked",
          recurringEveryMs: BLOCKED_RELATIONS_POLL_MS,
          now: Date.now(),
        });
      }
      if (findingGrouping)
        await registerFindingGrouping(created.jobs, {
          groupingTime: () => loadSettings(paths.home).findingsGroupingTime ?? "06:00",
          workspaces: () => listWorkspaceIds(store),
          run: (workspaceId, signal) =>
            findingGrouping.run(workspaceId, AbortSignal.any([signal, abort.signal])),
        });
      await registerScheduler(created.jobs, () => attached.reconcileExecution());
      await enqueueRunnerSetupChecks(store, Date.now());
      // A conversation blocked on an unverified cleanup continues once its runner reports the
      // old command gone.
      created.jobs.register("conversation.block.release", () => attached.releaseCleanupBlocks());
      await enqueueJobOnce(store, {
        queue: "conversation.block.release",
        jobKey: "conversation.block.release",
        recurringEveryMs: 30_000,
        now: Date.now(),
      });
      const readIssueClosures = tracker?.readIssueClosures?.bind(tracker);
      if (readIssueClosures) {
        const sweepFailed = (signal: AbortSignal) =>
          sweepFailedIssues(store, {
            readIssueClosures,
            signal: AbortSignal.any([signal, abort.signal]),
            notify: (command) => attached.bus.emit(command),
            interrupt: (sessionId) => attached.interruptLinearSession(sessionId),
          });
        created.jobs.register(FAILED_ISSUE_SWEEP_JOB, async (_job, context) => {
          await sweepFailed(context.signal);
        });
        const sweep = await enqueueJobOnce(store, {
          queue: FAILED_ISSUE_SWEEP_JOB,
          jobKey: FAILED_ISSUE_SWEEP_JOB,
          recurringEveryMs: FAILED_ISSUE_SWEEP_MS,
          now: Date.now(),
        });
        if (
          roleRunsJobs(runtime.role) &&
          !(await store.run((q) => jobInstanceElsewhereSteps(q, instance.id, Date.now())))
        )
          await store.run((q) => runPendingJobNowSteps(q, sweep, Date.now()));
      }
      created.jobs.register(POLICY_BLOCK_CHECK_JOB, () => attached.checkPolicyBlocks());
      const policyCheck = await enqueueJobOnce(store, {
        queue: POLICY_BLOCK_CHECK_JOB,
        jobKey: POLICY_BLOCK_CHECK_JOB,
        recurringEveryMs: POLICY_BLOCK_CHECK_MS,
        now: Date.now(),
      });
      await shortenRecurringJob(store, policyCheck, POLICY_BLOCK_CHECK_MS, Date.now());
      created.jobs.register(HAND_MERGE_SWEEP_JOB, async () => {
        await attached.sweepHandMerges();
      });
      await enqueueJobOnce(store, {
        queue: HAND_MERGE_SWEEP_JOB,
        jobKey: HAND_MERGE_SWEEP_JOB,
        recurringEveryMs: HAND_MERGE_SWEEP_MS,
        now: Date.now(),
      });
      created.jobs.register(TRACES_EXPORT_JOB, async () => {
        await exportItemTraces(store, telemetry);
      });
      await enqueueJobOnce(store, {
        queue: TRACES_EXPORT_JOB,
        jobKey: TRACES_EXPORT_JOB,
        recurringEveryMs: TRACES_EXPORT_EVERY_MS,
        now: Date.now(),
      });
      created.jobs.register(ALERTS_EXPORT_JOB, async () => {
        const workspaceId = await readAlertExportWorkspaceId(store);
        await exportAlerts(store, telemetry, Date.now(), {
          workspaceId,
          agents: resolveAgentProfiles(loadSettings(paths.home)),
        });
      });
      await enqueueJobOnce(store, {
        queue: ALERTS_EXPORT_JOB,
        jobKey: ALERTS_EXPORT_JOB,
        recurringEveryMs: ALERTS_EXPORT_EVERY_MS,
        now: Date.now(),
      });
      created.jobs.register(QUEUE_DEPTH_JOB, () => recordQueueDepths(store));
      await enqueueJobOnce(store, {
        queue: QUEUE_DEPTH_JOB,
        jobKey: QUEUE_DEPTH_JOB,
        recurringEveryMs: QUEUE_DEPTH_EVERY_MS,
        now: Date.now(),
      });
      const workspaceApp = (workspaceId: string) => async () => {
        const connection = await store.run((q) => githubConnectionSteps(q, workspaceId));
        if (!connection?.secret_id) throw new Error("Connect the workspace GitHub App first.");
        return appActivation.connection(connection.secret_id, connection.generation);
      };
      created.jobs.register(CLOSEOUT_POLICY_REFRESH, async (job, context) => {
        const refreshed = await refreshCloseoutPolicySummary({
          store,
          pawsRoot: paths.home,
          github: (repository, workspaceId, signal) =>
            createGitHubGitReader({
              locate: () => {
                const binding = githubBinding(
                  authProvider(runtime, repository, "read", workspaceApp(workspaceId)),
                );
                return binding
                  ? { ...binding, owner: repository.owner, repo: repository.repo }
                  : null;
              },
              blobs: githubBlobCache(store),
              signal,
            }),
          signal: AbortSignal.any([context.signal, abort.signal]),
          now: Date.now(),
          resolveRepository: repositoryBinding,
        });
        if (refreshed && (await context.isCurrent()))
          await enqueueJobOnce(store, {
            queue: CLOSEOUT_POLICY_REFRESH,
            jobKey: `${CLOSEOUT_POLICY_REFRESH}:${job.activationId}:${job.fireCount}`,
            now: Date.now(),
          });
      });
      await enqueueCloseoutPolicyRefresh(store, Date.now());
      created.jobs.register("closeout.stall", () => attached.recoverStalledCloseout());
      await enqueueJobOnce(store, {
        queue: "closeout.stall",
        jobKey: "closeout.stall",
        recurringEveryMs: 60_000,
        now: Date.now(),
      });
      created.jobs.register("worktree.sweep", (_job, context) =>
        attached.sweepWorktrees(context.signal),
      );
      await enqueueJobOnce(store, {
        queue: "worktree.sweep",
        jobKey: "worktree.sweep",
        recurringEveryMs: 3_600_000,
        now: Date.now(),
      });
      // Enqueued once by a migration; it seals transcript chunks stored before encryption. It is
      // registered without runner placement too, since an unhandled job is cancelled, not kept.
      created.jobs.register(RUNNER_TRANSCRIPT_ENCRYPT_JOB, (_job, context) =>
        encryptRunnerTranscripts({
          store,
          stores: (transcriptStorage ?? loadRunnerTranscriptStores(runtime.env.home)).stores,
          key: loadRunnerTranscriptKey(join(paths.secretsDir, RUNNER_TRANSCRIPT_KEY_FILE)),
          signal: AbortSignal.any([context.signal, abort.signal]),
        }).then(({ converted, skipped }) =>
          journal(
            `runner transcripts encrypted: ${converted} chunks sealed, ${skipped} unreadable`,
          ),
        ),
      );
      created.jobs.register(RUNNER_EVENT_ENCRYPT_JOB, (_job, context) =>
        encryptRunnerEvents({
          db: store,
          key: loadRunnerEventKey(join(paths.secretsDir, RUNNER_EVENT_KEY_FILE)),
          signal: AbortSignal.any([context.signal, abort.signal]),
        }).then(({ sealed }) => journal(`runner events encrypted: ${sealed} events sealed`)),
      );
      created.jobs.register(RUNNER_EVENT_PRUNE_JOB, async (_job, context) => {
        const signal = AbortSignal.any([context.signal, abort.signal]);
        const { deleted } = await pruneRunnerEvents({ store, signal });
        if (deleted) journal(`runner events pruned: ${deleted} events deleted`);
        const logs = await pruneCloseoutLogs({
          store,
          storage: closeoutLogs,
          signal,
          remove: (key) => removeEvidenceFile(store, closeoutLogs, key),
        });
        if (logs) journal(`Closeout logs pruned: ${logs} outputs deleted`);
        for (const [label, prune] of [
          ["loop queues", pruneLoopQueues],
          ["runner tables", pruneRunnerTables],
        ] as const) {
          const pruned = Object.entries(await prune({ store, signal })).filter(
            ([, rows]) => rows > 0,
          );
          if (pruned.length)
            journal(
              `${label} pruned: ${pruned.map(([table, rows]) => `${rows} ${table}`).join(", ")}`,
            );
        }
      });
      await enqueueJobOnce(store, {
        queue: RUNNER_EVENT_PRUNE_JOB,
        jobKey: RUNNER_EVENT_PRUNE_JOB,
        recurringEveryMs: RUNNER_EVENT_PRUNE_EVERY_MS,
        now: Date.now(),
      });
      await maintainPglite(store, created.jobs, journal);
      await registerInfraCosts(store, created.jobs);
      await registerCostExport(store, created.jobs, paths.home, s3);
      if (agentCatalog) {
        const agentUpdates = createAgentUpdates({ store, catalog: agentCatalog, journal });
        created.jobs.register(AGENT_UPDATES_JOB, (_job, context) =>
          agentUpdates.tick(AbortSignal.any([context.signal, abort.signal])),
        );
        await enqueueJobOnce(store, {
          queue: AGENT_UPDATES_JOB,
          jobKey: AGENT_UPDATES_JOB,
          recurringEveryMs: AGENT_UPDATES_TICK_MS,
          now: Date.now(),
        });
      }
      if (memberSync) {
        const sync = memberSync;
        created.jobs.register(WORKSPACE_MEMBER_SYNC_JOB, (job, context) =>
          sync.run(job.payload, AbortSignal.any([context.signal, abort.signal])),
        );
        await enqueueJobOnce(store, {
          queue: WORKSPACE_MEMBER_SYNC_JOB,
          jobKey: WORKSPACE_MEMBER_SYNC_JOB,
          recurringEveryMs: WORKSPACE_MEMBER_SYNC_EVERY_MS,
          now: Date.now(),
        });
      }
      created.jobs.register(PROBE_COLLECT_JOB, async (job, context) => {
        await probeCollection.run(job.payload, AbortSignal.any([context.signal, abort.signal]));
      });
      const alone = !(await store.run((q) =>
        jobInstanceElsewhereSteps(q, instance.id, Date.now()),
      ));
      created.jobs.register("agent.usage.after-run", (job) =>
        accountUsage.tick((job.payload as { accountId: string }).accountId),
      );
      for (const work of periodic) {
        created.jobs.register(work.queue, async (_job, context) => {
          await work.run(context.signal);
        });
        const id = await enqueueJobOnce(store, {
          queue: work.queue,
          jobKey: work.queue,
          recurringEveryMs: work.everyMs,
          runAt: work.atStartup ? undefined : Date.now() + work.everyMs,
          now: Date.now(),
        });
        if (work.atStartup && alone && roleRunsJobs(runtime.role)) {
          await work.startup?.();
          await store.run((q) => runPendingJobNowSteps(q, id, Date.now()));
        }
      }
      created.jobs.register("github.auth.recover", () => attached.recoverGitHubAuth());
      await enqueueJobOnce(store, {
        queue: "github.auth.recover",
        jobKey: "github.auth.recover",
        recurringEveryMs: 30_000,
        priority: 0,
        now: Date.now(),
      });
    },
  }).catch((error: unknown) => startFailed(error, startedLinear));
  jobLoop = loops.jobs;

  const hostMetrics = { recordDuration, setGauge };
  const lagWatchdog = createLagWatchdog({
    recover: (lag, startedAt) => recoverRunnerWorkStall(store, startedAt, lag, instance.id),
    metrics: hostMetrics,
  });
  const processMetrics = createProcessMetrics({ metrics: hostMetrics, signal: abort.signal });
  const lagTimer = setInterval(() => {
    lagWatchdog();
    processMetrics();
  }, 1000);
  lagTimer.unref();
  abort.signal.addEventListener("abort", () => clearInterval(lagTimer), { once: true });
  const host = !components.worker
    ? null
    : startHost({
        store,
        clock: options?.hostClock,
        signal: abort.signal,
        stopAgent: (itemId) => {
          void orchestrator?.stopAgent(itemId).catch((caughtError9) => {
            journalCaught(caughtError9, "index.stopAgent", itemId);
            return undefined;
          });
        },
      });

  const instanceTimer = setInterval(() => {
    const now = Date.now();
    void store
      .run((q) => heartbeatInstanceSteps(q, instance.id, now))
      .catch((error: unknown) => journalCaught(error, "index.startPaws.heartbeatInstance", null));
  }, INSTANCE_HEARTBEAT_MS);
  instanceTimer.unref?.();
  let metricsFlush: Promise<void> | undefined;
  const metricsTimer = setInterval(() => {
    if (abort.signal.aborted || metricsFlush) return;
    metricsFlush = flushMetrics(store)
      .then(({ rows }) => telemetry.exportMetricMinutes(rows))
      .catch((error: unknown) => journalCaught(error, "index.metricsFlush", null))
      .finally(() => {
        metricsFlush = undefined;
      });
  }, METRICS_FLUSH_EVERY_MS);
  metricsTimer.unref();
  const commandTimer = setInterval(() => {
    if (!components.worker) return;
    orchestrator
      ?.deliverInstanceCommands()
      .catch((error: unknown) =>
        journalCaught(error, "index.startPaws.deliverInstanceCommands", null),
      );
  }, COMMAND_DELIVERY_MS);
  commandTimer.unref?.();

  let stopping: Promise<void> | undefined;
  return {
    env,
    paths,
    store,
    server,
    ready,
    sharedObjects,
    catchUp: async () => {
      await running.catchUp();
    },
    stop() {
      stopping ??= stopStarted(
        [
          [abortStage, issueVmStage, { name: "host", stop: () => host?.stop() }],
          [{ name: "metrics flush", stop: () => metricsFlush }],
          startedLinear,
          [{ name: "job and outbox loops", stop: () => loops.stop() }],
        ],
        [instanceTimer, commandTimer, metricsTimer],
      );
      return stopping;
    },
  };
}

function installedSourceRepository(): { owner: string; repo: string } | null {
  try {
    const origin = Bun.spawnSync(["git", "-C", import.meta.dir, "remote", "get-url", "origin"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    return origin.exitCode === 0 ? parseGitHubRemote(origin.stdout.toString().trim()) : null;
  } catch (error) {
    journalCaught(error, "index.installedSourceRepository", null);
    return null;
  }
}

function installedPawsVersion(): string | null {
  if (buildVersion) return buildVersion;
  try {
    const release = releaseVersionFromPath(realpathSync(import.meta.dir));
    if (release !== null) return release;
    const head = Bun.spawnSync(["git", "-C", import.meta.dir, "rev-parse", "--short=12", "HEAD"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const revision = head.exitCode === 0 ? head.stdout.toString().trim() : "";
    return revision === "" ? null : `git:${revision}`;
  } catch (error) {
    journalCaught(error, "index.installedPawsVersion", null);
    return null;
  }
}

export function delegatorPullRequestMember(
  store: Db,
  access: Promise<{ githubUserToken: Parameters<typeof delegatorPullRequestToken>[2] }> | undefined,
): NonNullable<OrchestratorOptions["pullRequestMember"]> {
  return async (item) =>
    access ? delegatorPullRequestToken(store, item.id, (await access).githubUserToken) : null;
}

export function unavailableRemoteExecution(): NonNullable<OrchestratorOptions["remoteExecution"]> {
  const required = () => Promise.reject(new Error("A remote runner is required."));
  return {
    cancelItem: async () => {},
    agentForSession: () => required,
    agentForItem: () => required,
  };
}

/**
 * What keeps a pull request comment from the agent: the Paws App's own comments and the
 * repository's ignored bots. The App's bot login is read once per repository in the background,
 * so its comments are known by `performed_via_github_app` until then.
 */
function pullCommentFilter(
  runtime: RuntimeConfig,
  home: string,
  resolveApp: (repository: string) => Promise<ActiveGitHubApp>,
  readRepositoryConfig: RepositoryConfigReader,
): PullCommentFilter {
  const logins = new Map<string, string | null>();
  const permissions = cachedRepositoryPermission();
  return {
    repositoryPermission: (repository, login) =>
      permissions(repository, login, async () => {
        const binding = repositoryBinding(repository);
        const github = binding && githubBinding(authProvider(runtime, binding, "read", resolveApp));
        if (!binding || !github) return "unknown";
        return readCollaboratorPermission({ ...github, ...binding, login });
      }),
    async appId(repository) {
      try {
        return (await resolveApp(repository)).appId;
      } catch {
        return runtime.env.githubAppId;
      }
    },
    appLogin(repository) {
      const key = repository.toLowerCase();
      if (!logins.has(key)) {
        logins.set(key, null);
        const binding = repositoryBinding(repository);
        const provider = binding ? authProvider(runtime, binding, "read", resolveApp) : null;
        provider
          ?.botIdentity?.()
          .then((identity) => logins.set(key, identity.login))
          .catch(() => logins.delete(key));
      }
      return logins.get(key) ?? null;
    },
    ignoredComments: repositoryCommentFilter(readRepositoryConfig),
    // Read on every delivery, so a change to the repository's paws.yaml applies to the next comment.
    async commentWait(repository) {
      const file = await readRepositoryConfig(repository).catch((error: unknown) => {
        journalCaught(error, "index.commentFilter.commentWait", null);
        return undefined;
      });
      const wait = resolveRepositoryMergeSettings(file).commentWait;
      return { quietMs: wait.quietSeconds * 1000, maxMs: wait.maxWaitSeconds * 1000 };
    },
  };
}

function ownerCap(home: string): number | null {
  try {
    return readQueueSettings(loadSettings(home)).maxRunningPerOwner;
  } catch (caughtError11) {
    journalCaught(caughtError11, "index.ownerCap.readQueueSettings", null);
    return null;
  }
}

function down(): LinearRunning {
  return {
    catchUp: async () => undefined,
    pollDue: async () => undefined,
    stop: async () => undefined,
  };
}

function repositoryBinding(value: string | null): RepositoryBinding | null {
  if (value === null) return null;
  const slash = value.indexOf("/");
  if (slash <= 0 || slash !== value.lastIndexOf("/")) return null;
  const owner = value.slice(0, slash);
  const repo = value.slice(slash + 1);
  try {
    return { owner, repo, remoteUrl: githubHttpsUrl(owner, repo) };
  } catch (caughtError12) {
    journalCaught(caughtError12, "index.repositoryBinding.githubHttpsUrl", null);
    return null;
  }
}

function githubBinding(auth: AuthTokenProvider | null, client?: GitHubBinding["client"]) {
  if (auth === null) return null;
  return {
    appId: "",
    installationId: "",
    privateKeyPem: "",
    client: client ?? createFetchGitHubClient(),
    tokenProvider: gitHostToken(auth),
  };
}

export function runnerRepositoryAccess(
  runtime: RuntimeConfig,
  resolveApp?: (repository: string) => Promise<ActiveGitHubApp>,
): RunnerRepositoryAccessOptions | undefined {
  return cacheRepositoryCredentials({
    github: {
      async mintInstallationToken(input) {
        const before = await resolveApp?.(input.repository);
        if (!before || before.installationId !== input.installationId)
          throw new Error("GitHub integration unavailable.");
        const token = await createGitHubApp({
          client: createFetchGitHubClient(),
          appId: before.appId,
          privateKeyPem: before.privateKeyPem,
        }).mintInstallationToken(input);
        if (JSON.stringify(await resolveApp?.(input.repository)) !== JSON.stringify(before))
          throw new Error("GitHub integration replaced.");
        return token;
      },
    },
    installationForRepository: async (repository) => {
      try {
        return (await resolveApp?.(repository))?.installationId ?? null;
      } catch (caughtError13) {
        journalCaught(caughtError13, "index.installationForRepository.resolveApp", null);
        return null;
      }
    },
    revokeToken: (token) => revokeInstallationToken(createFetchGitHubClient(), token),
    async checkpointBot(repository) {
      const [owner, repo] = repository.split("/") as [string, string];
      const provider = authProvider(
        runtime,
        { owner, repo, remoteUrl: `https://github.com/${repository}.git` },
        "read",
        resolveApp,
      );
      if (!provider?.botIdentity) throw new Error("GitHub App bot authority is unavailable.");
      return provider.botIdentity();
    },
  });
}

export function authProvider(
  runtime: RuntimeConfig,
  repository: RepositoryBinding,
  access: "read" | "write" = "write",
  resolveApp?: (repository: string) => Promise<ActiveGitHubApp>,
): AuthTokenProvider | null {
  if (resolveApp) {
    const name = `${repository.owner}/${repository.repo}`;
    const provider = async () => {
      const active = await resolveApp(name);
      return {
        active,
        provider: createGitHubTokenProvider({
          auth: "app",
          repo: name,
          access,
          appId: active.appId,
          installationId: active.installationId,
          privateKeyPem: active.privateKeyPem,
        }),
      };
    };
    const perform = async <T>(operation: (current: AuthTokenProvider) => Promise<T>) => {
      const before = await provider();
      const result = await operation(before.provider);
      if (JSON.stringify(await resolveApp(name)) !== JSON.stringify(before.active))
        throw new Error("GitHub integration replaced.");
      return result;
    };
    return {
      source: "app",
      token: (purpose) => perform((current) => current.token(purpose)),
      user: () => perform((current) => current.user()),
      botIdentity: () => perform((current) => current.botIdentity!()),
    };
  }
  const env = runtime.env;
  let privateKeyPem: string | null = null;
  if (env.githubAppPrivateKeyPath !== null) {
    try {
      privateKeyPem = readSecretFile(env.githubAppPrivateKeyPath, false);
    } catch (caughtError14) {
      journalCaught(caughtError14, "index.authProvider.readSecretFile", null);
      return null;
    }
  }
  try {
    return createGitHubTokenProvider({
      access,
      repo: `${repository.owner}/${repository.repo}`,
      appId: env.githubAppId,
      installationId: env.githubAppInstallationId,
      privateKeyPem,
      client: createFetchGitHubClient(),
    });
  } catch (caughtError15) {
    journalCaught(caughtError15, "index.authProvider.createGitHubTokenProvider", null);
    return null;
  }
}

/**
 * The workspace GitHub App installation as the loop sees it: does the App cover the item's
 * repository with the access it needs, and may the delegating member still use it.
 */
export function createGitHubIntegration(input: {
  runtime: RuntimeConfig;
  env: EnvSource;
  resolveApp?: (repository: string) => Promise<ActiveGitHubApp>;
  repositoryForItem: (item: WorkItemRecord) => Promise<RepositoryBinding | null>;
  /** False, or a `GitHubDenial` with the reason the session ends with, cancels the item. */
  authorizeItem?: (
    item: WorkItemRecord,
    signal: AbortSignal,
    repository: RepositoryBinding,
    options: { fresh: boolean },
  ) => Promise<boolean | GitHubDenial>;
  integrationIdentity: (q: Q, item: WorkItemRecord) => Steps<string>;
  currentIntegrationItem?: (q: Q, item: WorkItemRecord) => Steps<boolean | GitHubDenial>;
  administratorsForItem?: (q: Q, item: WorkItemRecord) => Steps<readonly string[]>;
  accessForItem?: (item: WorkItemRecord) => Promise<"read" | "write">;
}): GitHubIntegration {
  const installation = createGitHubInstallationCheck({
    home: input.runtime.env.home,
    env: input.env,
    ...(input.resolveApp ? { resolve: input.resolveApp } : {}),
  });
  return {
    recoveryUrl: dashboardUrl(
      input.runtime.publicUrl ?? "http://127.0.0.1:8787",
      "/settings/integrations",
    ),
    administrators: input.administratorsForItem ?? (() => syncSteps(() => [])),
    current: input.currentIntegrationItem ?? (() => syncSteps(() => true)),
    unavailableRetryMs: [2_000, 5_000, 10_000, 20_000, 30_000],
    identity: input.integrationIdentity,
    authorize: async (item: WorkItemRecord, signal: AbortSignal, options: { fresh: boolean }) => {
      const selected = await input.repositoryForItem(item);
      if (selected === null)
        return {
          denied: true,
          reason:
            "Paws couldn't work out which repository this task uses, so it stopped. Label the issue with the repository or write [repo=owner/name] in it, then delegate it again.",
        };
      return input.authorizeItem ? input.authorizeItem(item, signal, selected, options) : true;
    },
    async check(item: WorkItemRecord, signal: AbortSignal) {
      const selected = await input.repositoryForItem(item);
      return (
        selected !== null &&
        (await installation(
          `${selected.owner}/${selected.repo}`,
          (await input.accessForItem?.(item)) ?? "write",
          signal,
        ))
      );
    },
  };
}

function linearEnv(runtime: RuntimeConfig, source: EnvSource): EnvSource {
  const next: EnvSource = { ...source };
  if (runtime.linearTeamId !== null) next.LINEAR_TEAM_ID = runtime.linearTeamId;
  else if (runtime.linearTeam !== null) next.LINEAR_TEAM = runtime.linearTeam;
  if (runtime.linearViewerId !== null) next.LINEAR_APP_USER_ID = runtime.linearViewerId;
  if (runtime.linearAccessToken !== null) next.LINEAR_ACCESS_TOKEN = runtime.linearAccessToken;
  if (runtime.linearRefreshToken !== null) next.LINEAR_REFRESH_TOKEN = runtime.linearRefreshToken;
  if (runtime.publicUrl !== null) next.PAWS_PUBLIC_URL = runtime.publicUrl;
  next.PAWS_WEBHOOKS = runtime.webhooks ? "true" : "false";
  return next;
}

const CLI_HELP = `usage: paws

Commands:
  paws                          start Paws on 127.0.0.1:8787
  paws install secrets          print the public URL and the browser setup link
  paws setup-link               print the browser setup link
  paws runner <command>         enroll and run a remote runner
  paws storage backfill         copy this host's Linear and retro files to shared storage

GitHub access uses the GitHub App only. See docs/github-app.md.`;

export async function setupLinkMain(
  argv: string[],
  source: EnvSource,
  print: (text: string) => void = console.log,
): Promise<number> {
  if (argv.length !== 0) {
    console.error("usage: paws setup-link");
    return 1;
  }
  try {
    const paths = pawsPaths(loadEnv(source).home);
    const publicUrl = loadEnv(source).publicUrl;
    print(await withSecretStore(source, async () => setupLink(paths.secretsDir, publicUrl), null));
    return 0;
  } catch (error) {
    journalCaught(error, "paws setup-link failed.", null);
    return 1;
  }
}

function sealedEvidenceObjects(paths: { home: string; secretsDir: string }): EvidenceObjects {
  return () => {
    const s3 = loadRunnerTranscriptS3(paths.home);
    if (!s3) return null;
    const key = envelopeSubkey(paths.secretsDir, "paws-evidence-objects");
    return withSealedRunFileObjects(createS3RunFileObjects("evidence", s3), key);
  };
}

export async function storageBackfillMain(
  argv: string[],
  source: EnvSource,
  print: (text: string) => void = console.log,
): Promise<number> {
  if (argv.length !== 0) {
    console.error("usage: paws storage backfill");
    return 1;
  }
  try {
    if (source.PAWS_SECRET_KEY) process.env.PAWS_SECRET_KEY ??= source.PAWS_SECRET_KEY;
    requireSharedSettings(source, databaseUrlOf(source));
    const paths = pawsPaths(loadEnv(source).home);
    const database = await openCommandStore(source, "Storage");
    if (database === null) {
      console.error("Set PAWS_DATABASE_URL to the shared deployment's database.");
      return 1;
    }
    try {
      await verifySharedKey(paths.secretsDir);
      const objects = requireSharedObjects(paths.home, paths.secretsDir);
      await objects.check();
      print(`Copying files from ${paths.home} to ${objects.where}.`);
      const report = await backfillSharedStorage({
        store: database.store,
        home: paths.home,
        secretsDir: paths.secretsDir,
        objects,
      });
      print(formatStorageBackfillReport(report));
      return storageBackfillComplete(report) ? 0 : 1;
    } finally {
      await database.close();
    }
  } catch (error) {
    if (error instanceof SharedStorageError) {
      console.error(error.message);
      return 1;
    }
    journalCaught(error, "paws storage backfill failed. Run it again to continue.", null);
    return 1;
  }
}

async function withDatabaseSecrets(
  opened: PawsStore,
  url: string | null,
  secretsDir: string,
  service = false,
  verify?: () => Promise<void>,
): Promise<PawsStore> {
  try {
    const secrets = await useDatabaseSecrets(opened.store, secretsDir, {
      files: url === null ? [SETUP_TOKEN_FILE] : [],
      ...(service ? { deleteRetired: { now: Date.now() } } : {}),
    });
    await verify?.().catch(async (error: unknown) => {
      await secrets.close();
      throw error;
    });
    await migrateAgentCredentials(opened.store, secretsDir);
    await moveCredentialGrants(opened.store, secretsDir);
    return {
      store: opened.store,
      close: async () => {
        await secrets.close();
        await opened.close();
      },
    };
  } catch (error) {
    await opened.close();
    throw error;
  }
}

async function openCommandStore(
  source: EnvSource,
  settings: string | null,
): Promise<PawsStore | null> {
  const url = databaseUrlOf(source);
  if (url === null && settings === null) return null;
  const paths = pawsPaths(loadEnv(source).home);
  ensureLayout(paths);
  const opened = await openPawsStore({ url, pgliteDir: paths.pgliteDir }).catch(
    (error: unknown) => {
      if (!(error instanceof PgliteInUseError)) throw error;
      throw new Error(`Paws is running; open Settings › ${settings} or stop the service first.`, {
        cause: error,
      });
    },
  );
  return withDatabaseSecrets(opened, url, paths.secretsDir);
}

async function withSecretStore<T>(
  source: EnvSource,
  work: () => Promise<T>,
  settings: string | null,
): Promise<T> {
  if (source.PAWS_SECRET_KEY) process.env.PAWS_SECRET_KEY ??= source.PAWS_SECRET_KEY;
  const database = await openCommandStore(source, settings);
  try {
    return await work();
  } finally {
    await database?.close();
  }
}

if (import.meta.main || compiled()) {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (command === "--version") {
    console.log(installedPawsVersion() ?? "unknown");
    process.exit(0);
  }
  if (command === "runner") process.exit(await runRunnerCli(argv.slice(1)));
  if (command === "runner-storage")
    process.exit(
      await runRunnerTranscriptStorageCli(argv.slice(1), loadEnv(process.env).home, (work) =>
        withSecretStore(process.env, work, "Storage"),
      ),
    );
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(CLI_HELP);
    process.exit(0);
  }
  if (command === "install" && argv[1] === "secrets")
    process.exit(
      await runInstallCli(argv.slice(1), process.env, (merged, work) =>
        withSecretStore(merged, work, null),
      ),
    );
  if (command === "storage" && argv[1] === "backfill")
    process.exit(await storageBackfillMain(argv.slice(2), process.env));
  if (command === "setup-link") process.exit(await setupLinkMain(argv.slice(1), process.env));
  const unknown = argv.find((arg) => arg !== "--no-tunnel");
  if (unknown) {
    console.error(`Unknown option ${unknown}.\n\n${CLI_HELP}`);
    process.exit(1);
  }
  process.on("unhandledRejection", (error) =>
    handleUnhandledRejection(error, {
      journal: (caught) => journalCaught(caught, "index.unhandledRejection", null),
      exit: (code) => process.exit(code),
    }),
  );
  const starting = startPaws(process.env, {
    refreshRepositories: true,
    refreshAgentCatalog: true,
    linearPlugin: true,
  });
  let exiting = false;
  const shutdown = (exitCode = 0) => {
    if (exiting) return;
    exiting = true;
    void starting.then(
      (started) => shutdownPaws(started, exitCode),
      () => undefined,
    );
  };
  process.on("SIGINT", () => shutdown());
  process.on("SIGTERM", () => shutdown());
  if (process.env.PAWS_PUBLIC_DASHBOARD === "1")
    process.on("SIGHUP", () => {
      if (exiting) return;
      reloadPublicTls(process.env, {
        restart: () => shutdown(PUBLIC_TLS_RESTART_EXIT),
        rejected: (error) => journalCaught(error, "public TLS certificate renewal rejected", null),
      });
    });
  const paws = await starting.catch((error: unknown) => {
    if (!(error instanceof UnknownDatabaseError || error instanceof SharedStorageError))
      throw error;
    console.error(error.message);
    process.exit(1);
  });
  try {
    await paws.ready;
  } catch (caughtError5) {
    // A signal during startup stops what `ready` waits on; that shutdown chooses the exit code.
    if (exiting) await new Promise<never>(() => {});
    exiting = true;
    journalCaught(caughtError5, "Paws startup failed.", null);
    await shutdownPaws(paws, 1);
    process.exit(1);
  }
  const origin = `${paws.server.protocol}://${paws.server.hostname}:${paws.server.port}`;
  // One write so a piped reader cannot observe the ready line before the dashboard line exists.
  console.log(`paws ready · ${origin}\ndashboard ${dashboardUrl(origin)}`);
}

/** One signed-in provider, shared by issues, comments, and git. */
export function gitHostToken(provider: AuthTokenProvider): GitHubTokenProvider {
  return {
    mode: provider.source,
    tokenFor: (purpose) => provider.token(purpose),
  };
}

function acceptedIssueChange(event: AcceptedLinearEvent): {
  issueId: string;
  organizationId: string;
  parentIssueId?: string | null;
  actorId: string | null;
} | null {
  let payload: unknown;
  try {
    payload = JSON.parse(event.payload);
  } catch (caughtError17) {
    journalCaught(caughtError17, "index.acceptedIssueChange.parse", null);
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const value = payload as Record<string, unknown>;
  if (value["type"] !== "Issue" || typeof value["organizationId"] !== "string") return null;
  const data = value["data"];
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const issue = data as Record<string, unknown>;
  if (typeof issue["id"] !== "string" || !issue["id"].trim()) return null;
  const actor = value["actor"];
  const actorId =
    actor &&
    typeof actor === "object" &&
    !Array.isArray(actor) &&
    typeof (actor as Record<string, unknown>)["id"] === "string"
      ? (actor as { id: string }).id
      : null;
  return {
    issueId: issue["id"],
    organizationId: value["organizationId"],
    ...(typeof issue["parentId"] === "string" || issue["parentId"] === null
      ? { parentIssueId: issue["parentId"] }
      : {}),
    actorId,
  };
}

/** Links a Linear sign-in to its member through the Linear source plugin, when one is given. */
function linearSignInLink(sources: readonly IssueSource[] | undefined) {
  const linearSource = sources?.find(isLinearSource);
  return linearSource ? { onLinearSignIn: linearSource.signedIn } : {};
}
