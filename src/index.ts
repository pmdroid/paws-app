import { createNetworkHost } from "./settings";
import { createExtensions } from "./extensions";
import {
  createIssueVmBootstrap,
  canCreateIssueVmSteps,
  createVmPluginHost,
  ownVms,
} from "./issue-vm";
import { mcpConnectionLive } from "./mcp-oauth";
import { vmProviderKeyName } from "./settings";
import { workspaceWebhookDeliverer } from "./workspace-webhooks";
import { alertDeliverer } from "./alert-destinations";
import { costExportEnabled, registerCostExport } from "./cost-export";
import { registerInfraCosts } from "./infra-costs";
import { revokeTokensInText } from "./mcp-oauth";
import { assetPath, buildVersion, compiled } from "./assets";
import { createAccountUsage, createAgentAuth, createSignInPolicy } from "./agent-auth";
import {
  browserSetupRuntime,
  forgetSetupToken,
  resolveLinearClient,
  SETUP_TOKEN_FILE,
  setupLink,
  setupToken,
} from "./onboarding";
import { createRepositorySummaries } from "./repository-summaries";
import {
  createFindingGrouping,
  registerFindingGrouping,
  workspaceGroupingSources,
} from "./finding-groups";
import {
  canStartAgain,
  createShutdown,
  handleRestart,
  startAgain,
  watchForRestart,
} from "./restart";
import { shutdownPaws, stopPawsComponents } from "./shutdown";
import { journalCaught } from "./journal";
import { workScheduleJobHandler } from "./work-start";
import { handleUnhandledRejection } from "./process";
import { startBrowserOnboarding } from "./onboarding-start";
import { createBrowserOnboarding, LINEAR_MISSING_START, linearMissingPage } from "./onboarding";
import { runRunnerCli } from "./runner-cli";
import { installedRunnerVersion } from "./runner-control";
import { createAccountManagement, recheckWorkspaceKeys } from "./account-management";
import { X509Certificate } from "node:crypto";
import { join } from "node:path";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import {
  createVmProviderChecks,
  vmPluginKeyChecks,
  VM_PROVIDER_CHECK_EVERY_MS,
  VM_PROVIDER_CHECK_JOB,
} from "./vm-provider-checks";
import { latestRunnerRelease } from "./provisioning";

import {
  envelopeSubkey,
  loadSecretKey,
  storeSecretKeys,
  useDatabaseSecrets,
  completeSecretStart,
  migrateAgentCredentials,
  readAgentCredentialSteps,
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
  installedPluginsOff,
  importLegacyGitHubApp,
  loadRuntime,
  startupSettings,
  resolveAgentProfiles,
  loadEnv,
  loadSettings,
  ignoredAgentDefaults,
  savedVmProviderKeys,
  readVmProviderToken,
  resolveTimeLimits,
  loadRunnerRoles,
  loadRunnerControl,
  pawsPaths,
  readMergeSettings,
  readQueueSettings,
  MERGE_OVERRIDES_IGNORED,
  signInModeOf,
  type SignInSetting,
  useSettingsStore,
  SETTINGS_CONVERSION,
  SETTINGS_SECTIONS,
  type EnvSource,
  type PawsEnv,
  type PawsPaths,
  type RuntimeConfig,
} from "./config";
import {
  type GitCommitPolicy,
  type Clock,
  isTransient,
  JOB_KIND,
  type IssueClosedEvent,
  repositoryIdOf,
  storedCommitPolicy,
  githubHttpsUrl,
  parseGitHubRemote,
  cachedRepositoryPermission,
  isLocalRepository,
} from "./core";
import {
  workspaceMemberUsable,
  journal,
  countLinearRequest,
  linearBudgetStore,
  UnknownDatabaseError,
  preserveAgentChoicesSteps,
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
  type JobLoop,
  type WorkItemRecord,
  type IssueVmProvider,
  type Q,
  runnerHasCapacitySteps,
  workspaceMemberSteps,
  enabledRunnerIdsSteps,
  listWorkspaceIds,
  applyLinearUserChangeSteps,
  CLOSEOUT_POLICY_REFRESH,
  enqueueCloseoutPolicyRefresh,
  githubConnectionSteps,
  enqueueJobOnce,
  whileJobSlotReleased,
  shortenRecurringJob,
  maintainPglite,
  jobRunAtByKeySteps,
  getPullRequestDraftSteps,
  issueVmByIdSteps,
  getWorkItemRepositorySteps,
  getWorkspaceSteps,
  listSkillsSteps,
  openOldPathLinearItemsSteps,
  type Db,
  clearUsagePausesSteps,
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
  failedWorkspaceKeysSteps,
  vmProviderChecksSteps,
  workspacePluginSwitchesSteps,
  githubBlobCache,
  leftoverMachinesSteps,
  postgresDb,
  observeDb,
  onCommittedTransition,
  standaloneWorkspace,
  storedLinearWorkspace,
  ISSUE_SOURCE_TARGET,
  pluginPackagesSteps,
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
import {
  checkStoredAt,
  createPluginCheckCache,
  doctorChecks,
  groupPluginChecks,
  realProbe,
  runningPlugins,
  storedPluginCheckRows,
  withSourceChecks,
  type DoctorCheck,
} from "./doctor";
import {
  runSettingsOf,
  vmKeyOf,
  type AgentProvider,
  type IssueProviderInstance,
  type IssueSource,
  type PluginInstallation,
} from "./plugins";
import { movePluginSettingsSteps, startupPluginSettingsSteps } from "./plugin-settings";
import {
  costExporter,
  monitoringExporter,
  createNpmRegistry,
  createPluginPackages,
  handlePluginPackages,
  takeOwnAgents,
  missingStage,
  movedPluginChecks,
  pluginsOffChecks,
  pluginSetup,
  runPluginCli,
  startInstalledPlugins,
  takeInstalledVms,
} from "./plugin-packages";
import {
  createGitHubIssueRoutes,
  githubIssueCredentials,
  createSourceWiring,
  linearMissingAlert,
  linearOffMembers,
  linearOutageAlert,
  opensWithoutLinear,
  createLinearSignInAuth,
} from "./source-wiring";
import {
  ALERTS_EXPORT_EVERY_MS,
  ALERTS_EXPORT_JOB,
  createDeployLagCheck,
  deployLagUnavailable,
  exportAlerts,
  readAlertExportWorkspaceId,
  runningDeployIncludes,
  workspaceKeyAlerts,
} from "./alerts";
import { runInstallCli } from "./installer";
import {
  createCodeHostContext,
  createWorkspaceGitHubActivation,
  type ActiveGitHubApp,
} from "./auth";
import {
  activeCodeHost,
  codeHostEngineOf,
  NO_CODE_HOST,
  noRepositoryAccess,
  type CodeHostEngine,
} from "./code-host";
import {
  accessByRepository,
  createLocalRepositories,
  repositorySourceFor,
} from "./local-repositories";
import {
  createRepositoryReader,
  readyValue,
  removeRepositoryCopies,
  useGitTempDirectory,
  usePublicationRepositories,
} from "./git";
import { startHost, createLagWatchdog, createProcessMetrics } from "./host";
import { agentRequestFile, providerProgramPin, recoverRunnerWorkStall } from "./runner-work";
import {
  openLinearConnection,
  hasLinearEngine,
  linearEngineOf,
  useLinearEngine,
  createLinearLedger,
  createLinearBrowserSignIn,
  linearNeedsReconnect,
  linearSignInSaved,
  linearSignInSecrets,
  linearSignInSavedAtSteps,
  linearSignInRemovedSteps,
  parseLinearUserChange,
  cacheLinearMemberships,
  type LinearSource,
  type AcceptedLinearEvent,
  type LinearProjectScope,
} from "./linear";
import {
  activityDetail,
  acceptGitHubDelivery,
  itemCiJob,
  type PullCommentFilter,
  attachOrchestrator,
  pluginSettings,
  refreshCloseoutPolicySummary,
  reportIssueVmPhaseSteps,
  createLinearArtifactReader,
  repositoryAtPath,
  closeClosedIssueTasks,
  type Orchestrator,
  type OrchestratorOptions,
  type RepositoryBinding,
  riskGateOn,
  RISK_GATE_NEEDS_PUBLIC_URL,
  POLICY_BLOCK_CHECK_JOB,
  POLICY_BLOCK_CHECK_MS,
  HAND_MERGE_SWEEP_JOB,
  HAND_MERGE_SWEEP_MS,
  listedRepository,
  repositoryGrant,
  createRepositoryGit,
  importLinearUploadManifests,
  backfillRunProfiles,
  repositoryCommentFilter,
  BUILTIN_VERIFY_STAGES,
  verifyRegistrations,
} from "./loop";
import {
  PROBE_COLLECT_JOB,
  createProbeCollection,
  handleProbeCollectionRequest,
} from "./probe-collector";
import {
  getQuestionSteps,
  handleLinkAskAnswer,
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
import { liftCheckHoldsSteps, liftStartupPausesSteps, mainCommitRepository } from "./intake";
import { createExecutionControls, EXECUTION_CONTROL_JOB } from "./execution-controls";
import { sessionPageActs } from "./session-mirror";
import {
  createIssueVmDrivers,
  enabledIssueVmProviders,
  pluginVmId,
  VM_SNAPSHOT_EVERY_MS,
  createVmSnapshots,
  runVmSnapshots,
  createIssueVmSweep,
  ISSUE_VM_ADVANCE_JOB,
  ISSUE_VM_SWEEP_EVERY_MS,
  ISSUE_VM_SWEEP_JOB,
  issueVmAdvanceJobVm,
  issueVmPlacementSteps,
  itemIssueVmRepositorySteps,
  buildIssueVmProviders,
  vmAllocationChecks,
  issueVmDriverProblem,
  type IssueVmDrivers,
} from "./issue-vm";
import { createAdmission, registerScheduler } from "./scheduler";
import {
  createRunnerPlacement,
  createRunnerPlacementBrowser,
  itemOwnerEligibleRunnerSteps,
  itemOwnerHasEligibleRunnerSteps,
  itemRunnerVerdictsOutcomeSteps,
  itemRunnerVerdictsSteps,
  createRunnerHostRefusals,
  itemOwnerRunnerSetupNeedSteps,
  itemOwnerScopeSteps,
  itemRepositoryAllowedOnSteps,
  itemRepositoryRefusalsSteps,
  itemRepositoryRunnerSteps,
} from "./runner-placement";
import { releaseVersionFromPath } from "./runner-protocol";
import {
  codeHostChecks,
  createGitHubSetupPages,
  connectedAppRoutes,
  createHootIntegration,
  hootChecks,
  retireHootSignIns,
  createIssueVmDebug,
  hootSetup,
  parseIssueVmDebugScope,
  startServer,
  startWebhookServer,
  type WebhookReceivers,
  type WebhookServer,
  type TlsServer,
} from "./server";
import { activeRunnerReadiness, linearWebhookSecret } from "./settings";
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
import {
  checkCostBudgets,
  COST_BUDGET_EVERY_MS,
  COST_BUDGET_JOB,
  createCostsHandler,
} from "./costs";
import { createRunnerHostMetrics } from "./runner-host-metrics";
import { itemReviews } from "./dashboard";
import {
  createSkillResolver,
  createSkillUpdates,
  repairSkillBundles,
  SKILL_BUNDLE_LIMIT,
  SKILL_UPDATE_INTERVAL,
} from "./skills";
import {
  loadPublicTls,
  loadRunnerCa,
  loadRunnerTls,
  publicTlsProxy,
  validatePublicTls,
  reloadPublicTls,
  type TlsRenewal,
} from "./deployment";
import {
  ADMIN_LINK_PATH,
  ADMIN_LINK_MINUTES,
  canAct,
  createAdminLink,
  startWorkspaceAccess,
  startLocalWorkspaceAccess,
  decideWorkspaceMode,
  delegatorCommitCredit,
  delegatorPullRequestToken,
  createWorkspaceMemberSync,
  defaultSignIn,
  savedSignInFile,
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
import { moveWorkItemFilesToObjects } from "./work-files";
import { rememberCommitBots } from "./runner-repository-access";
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
  PUBLISH_BUNDLE_JOB,
  publishStoredBundle,
  type AllowedPositions,
  RUN_BUNDLE_KEY_FILE,
  RunBundleCorruptError,
  type RunBundleReceipt,
  type RunBundles,
  type StoredBundlePublication,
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
  fetchRunnerCandidate,
  publishBundleHandler,
  type PublishReceipt,
  remoteCommandsGoneSteps,
  type StoredCheckpoint,
  restoreForRun,
} from "./runner-backend";

export type PawsProcess = {
  env: PawsEnv;
  paths: PawsPaths;
  store: Db;
  server: TlsServer;
  /* Invariant: The local port that takes only signed webhooks. Null unless a local Paws has one. */
  webhookServer: WebhookServer | null;
  reloadTls: (pairs: TlsRenewal) => Promise<boolean>;
  ready: Promise<void>;
  stop: () => Promise<void>;
  sharedObjects: SharedObjects | null;
};

export type StartOptions = {
  // Security: Trusted registrations supplied by the host, never by repository config.
  pluginInstallations?: readonly PluginInstallation[];
  agentProviders?: Pick<
    Parameters<typeof import("./plugins").createAgentProviderRegistry>[0],
    "installed" | "allowed"
  >;
  /* Invariant: Agents to use besides the installed packages, for tests. Without it only installed packages bring agents. */
  ownAgents?: readonly AgentProvider[];
  issueProviders?: readonly IssueProviderInstance[];
  /* Invariant: The code host to use in place of the installed package, for tests. Without it only the package brings one. */
  gitHub?: CodeHostEngine;
  issueSources?: readonly IssueSource[];
  verifyStages?: OrchestratorOptions["verifyStages"];
  /* Invariant: Run Linear from its installed package, and without Linear when there is none. Paws always starts this way; a test without it keeps the engine that it set. */
  linearPlugin?: boolean;
  pluginChecks?: import("./settings").PluginAdministration["checks"];
  pluginGrant?: NonNullable<OrchestratorOptions["pluginHost"]>["granted"];
  server?: Bun.Server<undefined>;
  hostClock?: Clock;
  commitPolicyForItem?: (item: WorkItemRecord) => Promise<GitCommitPolicy>;
  runnerRepositoryAccess?: RunnerRepositoryAccessOptions;
  runnerTranscriptObjects?: RunnerTranscriptObjects;
  evidenceObjects?: EvidenceObjects;
  refreshRepositories?: boolean;
  issueVmDrivers?: IssueVmDrivers;

  healthStatfs?: (path: string) => { bavail: number; blocks: number; bsize: number };
  /* Why: Stops this Paws and starts it again. Without it the dashboard says how to restart by hand. */
  restart?: () => void;
};

const LOOPBACK = "127.0.0.1";
const SKILL_UPDATES_KEY = "skills.updates";
const SETTINGS_REFRESH_MS = 5_000;
const WORKER_NEEDS_SETUP =
  "Paws setup is not complete or Linear needs reconnecting. Finish it on a web process, then start this worker.";

function checkStartup(envSource: EnvSource, execution: string | undefined) {
  const settings = startupSettings(envSource);
  const publicDashboard = envSource.PAWS_PUBLIC_DASHBOARD === "1";
  const signIn = readSignIn(envSource, publicDashboard);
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
    throw new Error("Remote execution requires runner HTTPS.");
  if (runnerConfig !== null && !publicDashboard && runnerConfig.enrollment === null)
    throw new Error(
      "Runner control requires the public HTTPS dashboard or PAWS_RUNNER_ENROLLMENT_HOST.",
    );
  const runnerTls = runnerConfig === null ? undefined : loadRunnerTls(runnerConfig, tls, proxy);
  const runnerAddress = loadRunnerControl(envSource, settings.env);
  const runnerCa = loadRunnerCa(runnerAddress?.caPath ?? null, runnerTls);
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
    signIn,
    proxy,
    tls,
    runnerConfig,
    runnerDispatch,
    runnerTls,
    runnerAddress,
    runnerCa,
  };
}

const LINEAR_UNUSED =
  "This Paws has a Linear app, but people sign in with GitHub, the default for a new Paws. To finish a Linear setup, set PAWS_SIGN_IN=linear and restart Paws.";

/* Invariant: `PAWS_SIGN_IN` picks how people sign in to the public dashboard: `linear`, or `github`, which runs Paws without a Linear installation and admits only invited people. Null when it is not set. `local` opens a new Paws for one owner on this computer. */
function readSignIn(envSource: EnvSource, publicDashboard: boolean): SignInSetting | null {
  const value = signInModeOf(envSource);
  if (value === "github" && !publicDashboard)
    throw new Error("PAWS_SIGN_IN=github requires PAWS_PUBLIC_DASHBOARD=1.");
  if (value === "local" && publicDashboard)
    throw new Error("PAWS_SIGN_IN=local has no sign-in, so it can't use PAWS_PUBLIC_DASHBOARD=1.");
  return value;
}

const storedOrDefaultSignIn = async (store: Db, secretsDir: string) =>
  defaultSignIn(store, secretsDir, () => linearSignInSaved(store, secretsDir));

/* Security: Decided once, before anything is served. A refused setting or a database that can't be read stops the start. A Paws without its sign-in settings starts, but opens nothing. */
async function modeAtStart(
  store: Db,
  paths: PawsPaths,
  input: { signIn: SignInSetting | null; publicDashboard: boolean },
): Promise<{ local: boolean; closed: string | null }> {
  const { secretsDir } = paths;
  const start = await decideWorkspaceMode({
    store,
    local: input.signIn === "local",
    publicDashboard: input.publicDashboard,
    credential: async () =>
      savedSignInFile(secretsDir) ??
      ((await linearSignInSaved(store, secretsDir)) ? "a Linear sign-in" : null),
  });
  if ("mode" in start) return { local: start.mode === "local", closed: null };
  if (start.refused !== "sign_in_missing") throw new Error(start.message);
  return { local: false, closed: start.message };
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

export async function startPaws(source?: EnvSource, options?: StartOptions): Promise<PawsProcess> {
  const envSource = source ?? process.env;
  const issueVmDebugScope = parseIssueVmDebugScope(envSource.PAWS_ISSUE_VM_DEBUG);
  const ignoredVmSizes = Object.keys(envSource).filter((key) => key.startsWith("PAWS_MEMBER_VM_"));
  if (ignoredVmSizes.length)
    journal(`member_vm_settings_ignored variables=${ignoredVmSizes.sort().join(",")}`);
  const execution = envSource.PAWS_EXECUTION;
  if (execution === "local") throw new Error("Paws places work on a remote runner.");
  if (execution !== undefined && execution !== "remote")
    throw new Error("PAWS_EXECUTION must be remote.");
  const startup = checkStartup(envSource, execution);
  const { publicDashboard, proxy, tls, runnerConfig, runnerDispatch, runnerTls } = startup;
  const { runnerAddress, runnerCa } = startup;
  const { databaseUrl } = startup.settings;
  const components = roleComponents(startup.settings.role);
  const storageMode = storageModeOf(envSource);
  const pluginsOff = installedPluginsOff(envSource);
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
    .then(async (loaded) => {
      // Invariant: Capture existing workspaces before local mode can create the first one.
      const previous = startup.settings.env.defaults.profiles.implementer;
      await database.store.transaction((q) => preserveAgentChoicesSteps(q, previous, Date.now()));
      return loaded;
    })
    .catch(async (error: unknown) => {
      await database.close().catch(() => undefined);
      throw error;
    });
  const { local, closed: closedReason } = await modeAtStart(database.store, paths, startup).catch(
    async (error: unknown) => {
      await database.close().catch(() => undefined);
      throw error;
    },
  );
  if (closedReason !== null && components.web) console.warn(closedReason);
  const localWebhooks = runtime.localWebhooks;
  if (localWebhooks !== null && !local) {
    await database.close();
    throw new Error("PAWS_WEBHOOK_PORT is only for a local Paws, which has no sign-in.");
  }
  const githubSignIn =
    publicDashboard &&
    (startup.signIn ??
      (await storedOrDefaultSignIn(database.store, paths.secretsDir).catch(
        async (error: unknown) => {
          await database.close().catch(() => undefined);
          throw error;
        },
      ))) === "github";
  // Invariant: Paws runs without Linear when people sign in with GitHub, and when it is local.
  const withoutLinear = githubSignIn || local;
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
  const env = { ...runtime.env, host: publicDashboard || local ? runtime.env.host : LOOPBACK };
  const placeOnRunner = runnerDispatch !== null;
  const recordDbCall = observeDbCalls({ log: journal });
  const snapshotJobs = new Map<string, NonNullable<ReturnType<typeof createVmSnapshots>>>();
  const vmHost = createVmPluginHost({
    store: database.store,
    home: paths.home,
    source: envSource,
    publicUrl: runnerAddress?.enrollment?.url ?? runtime.publicUrl,
    serverCa: runnerCa,
    runnerAddress,
    runnerVersion: installedRunnerVersion(),
    vmId: async (provider, name) =>
      snapshotJobs.get(provider)?.vmId(name) ?? (await pluginVmId(database.store, provider, name)),
  });
  // Invariant: Read before the plugins load, so a restart asked for from here on is never missed.
  const restartWhenAsked =
    options?.restart &&
    (await watchForRestart(database.store, options.restart).catch(async (error: unknown) => {
      await database.close().catch(() => undefined);
      throw error;
    }));
  const networks = createNetworkHost(database.store, paths);
  const startedPlugins = await startInstalledPlugins({
    store: database.store,
    folder: paths.tmpDir,
    off: pluginsOff,
    vmHost,
    networkHost: networks.host,
    githubPeople: githubSignIn || local,
    codeHost: options?.gitHub !== undefined,
    runsCodeHost: (plugin) => codeHostEngineOf(plugin) !== null,
    runsLinear: (plugin) => linearEngineOf(plugin) !== null,
  }).catch(async (error: unknown) => {
    await database.close().catch(() => undefined);
    throw error;
  });
  const { knownVm } = await import("./plugins");
  if (options?.linearPlugin) useLinearEngine(startedPlugins.linear ?? null);
  const hasLinear = hasLinearEngine();
  /* Invariant: Null when Paws has no code host. Everything that needs one says so. */
  const codeHostEngine =
    options?.gitHub ?? (startedPlugins.codeHost ? codeHostEngineOf(startedPlugins.codeHost) : null);
  const {
    boat: boatVm,
    exeDev: exeDevVm,
    setupVms,
    ownAgents,
    ...installedPlugins
  } = takeInstalledVms(takeOwnAgents(startedPlugins, options?.ownAgents));
  const agentProviders = installedPlugins.agentProviders.length
    ? {
        installed: () => [
          ...(options?.agentProviders?.installed?.() ?? []),
          ...installedPlugins.agentProviders,
        ],
        allowed: new Set([
          ...(options?.agentProviders?.allowed ?? []),
          ...installedPlugins.agentProviders.map(({ definition }) => definition.name),
        ]),
      }
    : options?.agentProviders;
  let agentLabels: ReadonlyMap<string, string> | undefined;
  let agentPlugins: ReturnType<typeof import("./plugins").createAgentProviderRegistry> | undefined;
  const pluginAgent = (agent: string) => agentPlugins?.find(agent);
  const agentProvider = (agent: string) =>
    ownAgents.find(({ definition }) => definition.name === agent) ?? pluginAgent(agent);
  const agentPrograms = {
    forWorkspace: () => ({
      resolve(id: string) {
        const found = agentPlugins?.find(id);
        if (!found) throw new Error("Unknown agent provider.");
        return found;
      },
    }),
  };
  const hootApp = installedPlugins.connectedApps?.find(
    (entry) => entry.id === "hoot" && entry.package === "@pmdroid/paws-plugin-hoot",
  );
  const hoot = hootSetup(envSource, hootApp !== undefined);
  if (hoot.problem !== null) journal(hoot.problem);
  const { config: hootConfig } = hoot;
  const exporter = costExporter(installedPlugins);
  const monitoring = monitoringExporter(installedPlugins);
  const ownVmPlugins = [exeDevVm, boatVm, ...setupVms].filter((plugin) => plugin !== null);
  const vmCatalogues = buildIssueVmProviders(installedPlugins.vmProviders, ownVmPlugins);
  const installedAgents = () => [
    ...ownAgents,
    ...(agentPlugins?.list().map(({ name }) => agentPlugins!.resolve(name)) ?? []),
  ];
  const providersStore = postgresDb(
    database.store.orm,
    agentProviders ? () => agentLabels : undefined,
    vmCatalogues,
    createSignInPolicy(agentProvider),
    () =>
      installedAgents()
        .map((provider) => ({
          id: provider.definition.name,
          label: provider.label,
          version: provider.definition.implementationVersion,
          ...providerProgramPin(provider),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
  );
  const store = observeDb(providersStore, (ms, site) => {
    recordDuration("db.transaction", {}, ms);
    recordDbCall(ms, site);
  });
  // Why: The Linear plugin finds work by its install, so work the removed old Linear path started hears nothing more from Linear. Startup names it and goes on, so nobody is locked out.
  const oldPathWork = await store.run((q) => openOldPathLinearItemsSteps(q, 10));
  if (oldPathWork.length > 0)
    console.warn(
      `The old Linear path started this open work, and this release no longer has it, so Linear updates no longer reach it. Finish or stop it in Paws: ${oldPathWork.join(", ")}.`,
    );
  const leftover = await store.transaction((q) => leftoverMachinesSteps(q, Date.now()));
  if (leftover.vms.length > 0)
    console.warn(
      `Paws no longer manages VMs made for single members. Delete these at their provider if they still exist, because they can cost money: ${leftover.vms.join(", ")}.`,
    );
  if (leftover.runners.length > 0)
    console.warn(
      `Personal runners take no work and Paws no longer lists them. Turn one into a VM host under Workspace › Issue VMs, or remove it on its page: ${leftover.runners.map(({ id, name }) => `${name} (/dashboard/runners/${id})`).join(", ")}.`,
    );
  const activeNetwork = await networks.activate(store, installedPlugins.networks ?? [], [
    runnerAddress?.url ?? null,
    runnerAddress?.enrollment?.url ?? runtime.publicUrl,
  ]);
  const network = activeNetwork.plugin;
  const networkId = "network:" + activeNetwork.settings.network;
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
  await store.run(clearUsagePausesSteps);
  for (const duplicate of await store.run(duplicateAgentAccountsSteps))
    journal(
      `Member ${duplicate.ownerUserId} has ${duplicate.count} ${duplicate.agent} accounts in workspace ${duplicate.workspaceId}. Remove all but one.`,
    );
  /* Invariant: Set while Linear refuses the saved sign-in: when that sign-in was saved. */
  let linearRefused: Promise<number | null> | null = null;
  const reconnectNeeded = Promise.withResolvers<void>();
  const needsReconnect = (error: unknown) => {
    if (!linearNeedsReconnect(error)) return false;
    if (linearRefused === null)
      journalCaught(error, "index.startPaws.linear", null, "Linear needs reconnecting");
    linearRefused ??= store.run(linearSignInSavedAtSteps).catch(() => null);
    reconnectNeeded.resolve();
    return true;
  };
  const linearClient = () => resolveLinearClient(store, paths.secretsDir, envSource);
  const linearReconnect = async () => {
    // Why: Another Paws process may have reconnected Linear since, and only the database shows it.
    const refused = linearRefused;
    if (refused !== null) {
      const [before, now] = [await refused, await store.run(linearSignInSavedAtSteps)];
      if (now !== null && now !== before && linearRefused === refused) linearRefused = null;
    }
    return linearRefused !== null;
  };
  const linearAuth = createLinearSignInAuth({
    db: store,
    secrets: linearSignInSecrets(paths.secretsDir),
    env: envSource,
    client: linearClient,
    now: Date.now,
    isAuthorized: async () => !(await linearReconnect()) && !(await linearRevoked()),
    onReconnect: needsReconnect,
  });
  const linearClientId = async () => (await linearClient()).clientId ?? "";
  const linearRevoked = async () => {
    const { clientId, reconnect } = await linearClient();
    if (reconnect) return true;
    const identity = { oauthClientId: clientId, organizationId: runtime.linearOrganizationId };
    return store.run(function* (q) {
      return (yield* linearSignInRemovedSteps(q)) || (yield* isLinearAppRevokedSteps(q, identity));
    });
  };
  if (
    publicDashboard &&
    !githubSignIn &&
    hasLinear &&
    (browserSetup.pending ||
      runtime.linearClientId === null ||
      // Why: With a stored workspace, Paws opens without Linear, so its admins get in and reconnect it from there.
      ((await linearRevoked()) &&
        (await storedLinearWorkspace(store, runtime.linearOrganizationId)) === null) ||
      !(await linearSignInSaved(store, paths.secretsDir)))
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
  let ignoredDefaults: string | undefined;
  try {
    await store.transaction(function* (q) {
      yield* convertConfigSettingsSteps(q, {
        ...SETTINGS_CONVERSION,
        upgrade: (sections) => {
          ignoredDefaults = ignoredAgentDefaults(sections["agents"]);
          return SETTINGS_CONVERSION.upgrade(sections);
        },
      });
      yield* movePluginSettingsSteps(q);
    });
  } catch (error) {
    await database.close();
    throw error;
  }
  const savedSettings = await useSettingsStore(
    paths.home,
    settingSectionsStore(store, SETTINGS_SECTIONS),
    startup.settings.env.defaults,
  );
  const issueTracker = installedPlugins.repositoryTracker;
  const vmPlugins = await Promise.try(async () => {
    const pluginModule = await import("./plugins");
    const registry = pluginModule.createPluginRegistry(
      ownVmPlugins.map(({ definition }) => ({ definition })),
    );
    if (agentProviders) {
      agentPlugins = pluginModule.createAgentProviderRegistry({
        ...agentProviders,
        builtins: [],
      });
      agentLabels = agentPlugins.labels();
    }
    const installations = [
      ...(options?.pluginInstallations ?? []),
      ...(agentPlugins?.list().flatMap(({ name }) => {
        const provider = agentPlugins!.resolve(name);
        return providerProgramPin(provider).program === null
          ? []
          : [{ definition: provider.definition }];
      }) ?? []),
      ...(installedPlugins.extensions ?? []).map(({ definition }) => ({ definition })),
      ...(installedPlugins.networks ?? []).map(({ definition }) => ({ definition })),
      ...installedPlugins.vmProviders.map(({ definition }) => ({ definition })),
      ...(withoutLinear && issueTracker ? [{ definition: issueTracker.definition }] : []),
    ];
    return {
      ...registry,
      vms: ownVmPlugins,
      installed: pluginModule.createPluginRegistry(installations),
      installations,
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
  let repositorySweep: ReturnType<typeof setInterval> | undefined;
  const releaseSettings = () => {
    clearInterval(settingsTimer);
    clearInterval(repositorySweep);
    savedSettings.release();
  };
  try {
    if (loadSettings(paths.home).ignoredMergeOverrides) journal(MERGE_OVERRIDES_IGNORED);
  } catch (error) {
    journalCaught(error, "index.startPaws.ignoredMergeOverrides", null);
  }
  const signsInWithLinear = publicDashboard && !githubSignIn;
  const reconnectLinear =
    signsInWithLinear && hasLinear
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
            linearRefused = null;
          },
        })
      : null;
  const appActivation = createWorkspaceGitHubActivation(store, runtime.env.home, envSource);
  const hostContext = createCodeHostContext({
    db: store,
    home: runtime.env.home,
    env: envSource,
  });
  const setupPages =
    codeHostEngine &&
    createGitHubSetupPages({
      store,
      home: runtime.env.home,
      env: envSource,
      github: codeHostEngine.setup(),
      repositories: (connection, call) =>
        codeHost!.host(hostContext, connection).repositories(call),
      workspace: async () => {
        if (!workspace) throw new Error("Paws has no workspace to connect.");
        return workspace.access;
      },
      localWebhookOrigin: localWebhooks?.url ?? null,
    });
  const codeHost = activeCodeHost(
    codeHostEngine ? [codeHostEngine.plugin({ setup: setupPages?.connect })] : [],
  );
  if (setupPages) {
    repositorySweep = setInterval(
      () =>
        void setupPages
          .sweep()
          .catch((error: unknown) => journalCaught(error, "index.repositorySweep", null)),
      60_000,
    );
    repositorySweep.unref();
  }
  const resolveApp = (repository: string) => appActivation.resolve(repository);
  const gitHub = codeHostEngine?.connect(resolveApp) ?? null;
  const connected = () => {
    if (!gitHub) throw new Error(NO_CODE_HOST);
    return gitHub;
  };
  const githubAppClient = () => {
    try {
      const { clientId, clientSecret } = appActivation.template();
      return { clientId, clientSecret };
    } catch (error) {
      journalCaught(error, "index.startPaws.template", null);
      return undefined;
    }
  };
  const gitHubAccess = gitHub?.access ?? noRepositoryAccess;
  const localRepositories = createLocalRepositories({
    store,
    root: join(paths.home, "local-repositories"),
  });
  const repositoryAccess = accessByRepository({
    local: localRepositories.access,
    host: gitHubAccess,
  });
  const hostFor = (repository: RepositoryBinding, access: "read" | "write" = "write") =>
    connected().host(repository, access);
  const repositoryHost = (name: string) => {
    const repository = repositoryBinding(name);
    return repository && gitHub && hostFor(repository, "read");
  };
  const runnerAccess: RunnerRepositoryAccessOptions = {
    ...(options?.runnerRepositoryAccess ?? {
      agentReadToken: gitHub?.access.agentReadToken,
      revokeToken: gitHub?.revokeToken,
    }),
    granted: repositoryGrant({ store, codeHost: repositoryHost }),
    listed: listedRepository(store),
    source: repositorySourceFor(repositoryAccess),
  };
  const commitBot = rememberCommitBots({
    installationForRepository: async (repository) =>
      isLocalRepository(repository)
        ? null
        : ((await gitHub?.installationForRepository(repository)) ?? null),
    bot: async (repository) => readyValue(await repositoryAccess.bot(repository)),
  });
  const repositoryReader = createRepositoryReader({
    locate: async (path) => {
      const repository = await repositoryAtPath(store, paths.home, path);
      if (!repository) return null;
      return { access: repositoryAccess, repository: repositoryIdOf(repository) };
    },
    blobs: githubBlobCache(store),
  });
  const readRepositoryConfig = (name: string) => {
    const [owner, repo] = name.split("/");
    return readMirrorRepositoryConfig(
      mirrorPath(paths.home, owner ?? "", repo ?? ""),
      repositoryReader,
    );
  };
  const commentFilter = pullCommentFilter(runtime, gitHub, resolveApp, readRepositoryConfig);
  const issueVmRepositoryFile = createRepositoryVmReader(repositoryReader, (error) =>
    journalCaught(error, "index.issueVmRepositoryFile", null),
  );
  useGitReader(repositoryReader);
  if (components.worker) {
    /* Invariant: Before this instance's runs can move to another one, store the profiles only its
     * home has.
     */
    await backfillRunProfiles(store, paths.home);
    await recoverOnStartup(store, Date.now(), undefined, instance.id, { role: runtime.role });
  }
  const abort = new AbortController();
  let orchestrator: Orchestrator | null = null;
  const closeIssue = async (closed: IssueClosedEvent) => {
    await closeClosedIssueTasks(store, closed, {
      notify: (command) => {
        if (orchestrator === null) throw new Error("The loop is not attached.");
        orchestrator.bus.emit(command);
      },
    });
  };
  let executionControls: ReturnType<typeof createExecutionControls> | null = null;
  const repositories = runtime.repos
    .map(repositoryBinding)
    .filter((value): value is RepositoryBinding => value !== null);
  const listCatalog = async () => {
    if (!codeHost) return [];
    const lists = await Promise.all(
      (await hostContext.connections.list()).map(async (connection) => {
        const answer = await codeHost
          .host(hostContext, connection)
          .repositories({ signal: abort.signal });
        if (answer.state !== "ready") throw new Error(answer.message);
        return answer.value.map((found) => {
          const [owner, repo] = found.id.split("/") as [string, string];
          const remoteUrl = githubHttpsUrl(owner, repo);
          return {
            owner,
            repo,
            remoteUrl,
            defaultBranch: found.defaultBranch,
            private: found.private,
          };
        });
      }),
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
    restoreForRun,
    apiKeySteps: function* (q: Q, accountId: string) {
      const stored = yield* readAgentCredentialSteps(q, paths.secretsDir, accountId);
      return stored?.blob?.includes(".paws/api-key.json") ?? false;
    },
  };
  const repositorySummaries = createRepositorySummaries({
    store,
    codeHost: repositoryHost,
    readConfig: readRepositoryConfig,
    secretsDir: paths.secretsDir,
  });
  const probeCollection = createProbeCollection({
    store,
    pawsRoot: paths.home,
    secretsDir: paths.secretsDir,
    locate: (name) => {
      const binding = repositoryBinding(name);
      const host = repositoryHost(name);
      if (!binding || !host) return null;
      return {
        repository: binding,
        codeHost: host,
        networkGit: createRepositoryGit({
          remoteUrl: binding.remoteUrl,
          token: () => connected().token(binding, "read"),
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
        // Why: Without a code host there is nothing to read, and the saved repositories must stay.
        if (codeHost) await refreshRepositoryCatalog(store, listCatalog);
        await repositorySummaries.pass(AbortSignal.any([signal, abort.signal]));
      },
    });
  const pluginPackages = createPluginPackages({
    store,
    registry: createNpmRegistry(),
    savedVmKeys: () => savedVmProviderKeys(paths.home),
    running: (name) =>
      installedPlugins.starts.get(name)?.some(({ problem }) => problem === null) ?? false,
    usedExporters: async () => {
      const used = [];
      if (
        (exporter?.definition.name ?? "parquet") === "parquet" &&
        (await costExportEnabled(store, paths.home))
      )
        used.push("parquet");
      if (
        (monitoring?.definition.name ?? "opentelemetry") === "opentelemetry" &&
        (await readTelemetrySettings(store)).enabled
      )
        used.push("opentelemetry");
      return used;
    },
  });
  for (const { detail } of movedPluginChecks(await pluginPackages.moved())) journal(detail);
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
  let workspace: ReturnType<typeof startWorkspaceAccess> | undefined;
  let linearSourcePlugin: LinearSource | null = null;
  let members: ReturnType<typeof cacheLinearMemberships> | null = null;
  let memberSync: ReturnType<typeof createWorkspaceMemberSync> | undefined;
  const linearMembersChanged = async (event: AcceptedLinearEvent): Promise<boolean> => {
    const membershipChange = members?.invalidate(event);
    if (membershipChange) await memberSync?.enqueue(membershipChange);
    const userChange = parseLinearUserChange(event);
    if (!userChange) return false;
    await store.transaction((q) =>
      applyLinearUserChangeSteps(q, { ...userChange, now: Date.now() }),
    );
    return true;
  };

  let linearOutSince: number | null = null;
  const linearAlerts = async () => {
    const out =
      signsInWithLinear && (!hasLinear || (await linearReconnect()) || (await linearRevoked()));
    linearOutSince = out ? (linearOutSince ?? Date.now()) : null;
    if (linearOutSince === null) return [];
    return [
      hasLinear
        ? linearOutageAlert(runtime.publicUrl, linearOutSince)
        : linearMissingAlert(linearOutSince),
    ];
  };
  const linearLedger = hasLinear
    ? createLinearLedger({
        countItem: async (itemId) => await countLinearRequest(store, itemId),
        shared: linearBudgetStore(store, runtime.linearClientId ?? "linear"),
      })
    : null;
  const linearConnection =
    linearLedger &&
    (await openLinearConnection({ auth: linearAuth, client: linearClient, ledger: linearLedger }));

  if (hasLinear && publicDashboard && (await linearSignInSaved(store, paths.secretsDir)))
    await linearAuth.ensureFresh().catch(needsReconnect);
  const vmSizeSettings = () => loadSettings(paths.home).vmSizes;
  const linearSignIn = linearConnection && {
    ...linearConnection.memberships,
    ...createLinearBrowserSignIn({ clientId: linearClientId }),
  };
  if (linearConnection) {
    members = cacheLinearMemberships(linearConnection.memberships);
    memberSync = createWorkspaceMemberSync(store, linearConnection.memberships);
  }
  if (githubSignIn) {
    try {
      const secretsDir = paths.secretsDir;
      const claimed = async () => (await standaloneWorkspace(store)) !== null;
      if (components.web && !(await claimed())) {
        await setupToken(secretsDir);
        console.log('Paws is ready for its first admin. Run "paws setup-link" for the setup link.');
        if (startup.signIn === null && runtime.linearClientId !== null) console.warn(LINEAR_UNUSED);
      }
      workspace = startWorkspaceAccess({
        linearMissing: !hasLinear,
        codeHostMissing: codeHost === null,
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
  } else if (local) {
    workspace = startLocalWorkspaceAccess({
      linearMissing: !hasLinear,
      codeHostMissing: codeHost === null,
      githubAttributionClient: githubAppClient,
      store,
      secretsDir: paths.secretsDir,
      interruptItem: async (itemId) => {
        await orchestrator?.interruptItem(itemId);
      },
    });
  } else if (publicDashboard) {
    if (
      linearConnection === null &&
      (await storedLinearWorkspace(store, runtime.linearOrganizationId)) === null
    ) {
      releaseSettings();
      await store.run((q) => stopInstanceSteps(q, instance.id, Date.now()));
      await database.close();
      throw new Error(
        hasLinear
          ? "Public dashboard requires a connected Linear app installation."
          : LINEAR_MISSING_START,
      );
    }
    try {
      workspace = startWorkspaceAccess({
        linearMissing: !hasLinear,
        codeHostMissing: codeHost === null,
        onMemberRevoked: async () => {
          await runnerReady;
          await runnerHttp?.control.expireConnections();
        },
        interruptItem: async (itemId) => {
          await orchestrator?.interruptItem(itemId);
        },
        secretsDir: paths.secretsDir,
        githubAttributionClient: githubAppClient(),
        store,
        publicUrl: runtime.publicUrl!,
        clientId: linearClientId,
        organizationId: runtime.linearOrganizationId,
        ...(linearConnection === null
          ? { memberships: linearOffMembers }
          : {
              memberships: linearConnection.memberships,
              signIn: linearSignIn!,
              verifyTeam: (id, signal) => linearConnection.access.team(id, { signal }),
              readTeams: (signal) => linearConnection.access.teams!({ signal }),
            }),
        onLinearSignIn: async (signIn) => linearSourcePlugin?.signedIn(signIn),
        retryable: (error) => needsReconnect(error) || linearRefused !== null || isTransient(error),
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
  // Invariant: Set once people can open the workspace, so the reconnect page never waits for it.
  let openWorkspace: Awaited<NonNullable<typeof workspace>["access"]> | undefined;
  void workspace?.access.then(
    (value) => (openWorkspace = value),
    () => undefined,
  );
  const commitPolicyForItem = async (
    item: WorkItemRecord,
    chosen?: RepositoryBinding | null,
  ): Promise<GitCommitPolicy> => {
    const selected =
      chosen === undefined
        ? await store.run((q) => getWorkItemRepositorySteps(q, item.id))
        : chosen;
    if (!selected) throw new Error("Attribution repository is missing");
    const bot = readyValue(await repositoryAccess.bot(repositoryIdOf(selected)));
    const policy = options?.commitPolicyForItem
      ? await options.commitPolicyForItem(item)
      : storedCommitPolicy({ bot, credit: await delegatorCommitCredit(store, item.id) });
    if (!Bun.deepEquals(bot, policy.bot)) throw new Error("Attribution App bot authority changed");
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
  void localRepositories
    .recover()
    .catch((error: unknown) =>
      journalCaught(error, "index.startPaws.recoverAcceptedChanges", null),
    );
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
  const runnerHostRefusals = createRunnerHostRefusals();
  const storageUsage = createStorageUsage({ paths, store, runners: async () => runner?.work });
  const telemetry = createTelemetry({
    version: installedPawsVersion() ?? "unknown",
    instanceId: instance.id,
    exporter: monitoring,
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
  const runnerModels = createRunnerModelCatalog({
    store,
    secretsDir: paths.secretsDir,
    agents: installedAgents,
  });
  const runnerServiceOptions = (root: string): RunnerServiceOptions => ({
    ...(agentPlugins
      ? {
          providerPilot: {
            ...agentPrograms,
            credentials: { refresh: (id: string) => agentAuth.refresh(id) },
          },
        }
      : {}),
    db: store,
    agents: ownAgents,
    discoverModels: false,
    modelCatalog: runnerModels,
    defaultProfiles: () => resolveAgentProfiles(loadSettings(paths.home)),
    checkSignIn: false,
    root,
    repositoryAccess: runnerAccess,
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
      enrollment: runnerConfig.enrollment && {
        url: runnerConfig.enrollment.url,
        listener: { ...runnerConfig.enrollment, tls: runnerTls! },
      },
      serverCa: runnerCa,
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
  const doctorCache = createPluginCheckCache();
  const vmProviderChecks = createVmProviderChecks({
    networkRevision: networks.revision,
    db: store,
    home: paths.home,
    checks: {
      ...vmPluginKeyChecks(
        paths.home,
        [exeDevVm, boatVm].filter((plugin) => plugin !== null),
        installedPlugins.vmProviders,
      ),
      ...(network?.check
        ? {
            [networkId]: async (signal: AbortSignal) => {
              const result = await network.check!(signal);
              return result ? { ...result, facts: [...result.facts] } : null;
            },
          }
        : {}),
    },
  });
  const installedVms = installedPlugins.vmProviders;
  const startupPlugins = await store.run(startupPluginSettingsSteps);
  for (const plugin of [...(boatVm ? [boatVm] : []), ...installedVms]) {
    const id = plugin.definition.name;
    const job = createVmSnapshots({
      startupSettings: startupPlugins,
      store,
      plugin,
      bootstrap: () => issueVmBootstrap(id),
      agents: () => {
        const names = agentPlugins?.list().map((agent) => agent.name) ?? [];
        return agentRequestFile(agentPrograms, names);
      },
      readToken: () => readVmProviderToken(paths.home, id),
      enabled: () => issueVmProviders().includes(id),
      controlPlaneUrl: runtime.publicUrl ?? runnerAddress?.enrollment?.url ?? null,
    });
    if (job && !snapshotJobs.has(id)) snapshotJobs.set(id, job);
  }
  const issueVmDrivers = createIssueVmDrivers(store, options?.issueVmDrivers, {
    ...ownVms({ exeDev: exeDevVm, boat: boatVm }),
    readToken: (provider) => readVmProviderToken(paths.home, provider),
    bootstrap: (provider) => issueVmBootstrap(provider),
    installed: {
      providers: installedVms,
      startupSettings: startupPlugins,
      bootstrap: (plugin) => issueVmBootstrap(plugin.definition.name),
      runnerVersion: installedRunnerVersion() ?? undefined,
    },
    setupVms,
    preparedSnapshots: (id) => snapshotJobs.get(id)?.prepared,
    onPhase: reportIssueVmPhaseSteps,
    forgetTailnetDevice: network?.forgetMachine
      ? (vmId, provider) =>
          network.forgetMachine!({ vmId, provider, name: "paws-iv-" + vmId.toLowerCase() })
      : undefined,
  });
  const issueVmProviders = () =>
    options?.issueVmDrivers
      ? (Object.keys(issueVmDrivers) as IssueVmProvider[])
      : [
          ...enabledIssueVmProviders(issueVmDrivers, paths.home, vmSizeSettings()),
          ...setupVms.filter((vm) => vm.canPlace()).map(({ definition }) => definition.name),
        ];
  const issueVmBootstrap = createIssueVmBootstrap({
    network,
    direct: activeNetwork.settings.direct,
    previewTag: async (name) => {
      const id = /^paws-(?:iv-|vm-)?([a-z0-9]{26})$/.exec(name)?.[1];
      if (!id) return null;
      const repository = await store.run(function* (q) {
        const vm = yield* issueVmByIdSteps(q, id.toUpperCase());
        return vm ? yield* getWorkItemRepositorySteps(q, vm.itemId) : null;
      });
      if (!repository) return null;
      const file = await readRepositoryConfig(repositoryIdOf(repository));
      return file.preview ? (envSource.PAWS_PREVIEW_VM_TAG ?? "tag:paws-vm") : null;
    },
    providers: [
      ...(exeDevVm ? [{ id: "exe-dev", execVm: exeDevVm.adapter.exec }] : []),
      ...(boatVm ? [{ id: "boat", execVm: boatVm.adapter.exec }] : []),
      ...installedVms.flatMap(({ definition, adapter }) =>
        typeof adapter.exec === "function"
          ? [{ id: definition.name, execVm: adapter.exec.bind(adapter) }]
          : [],
      ),
    ],
    guardBootstrap: async (id, name, action) => {
      if (id !== "boat") return action();
      if (!boatVm) throw new Error("The Boat plugin is missing.");
      return boatVm.adapter.bootstrap.withBootstrapFirewall(name, action);
    },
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
    enrollmentUrl: runnerAddress?.enrollment?.url ?? null,
    runnerUrl: runnerAddress?.url ?? null,
    serverCa: runnerCa,
    latestRelease: () => latestRunnerRelease(),
    runnerControl: async () => {
      await runnerReady;
      if (runnerHttp)
        return { port: runnerHttp.port, serverVersion: runnerHttp.control.serverVersion() };
      return runnerConfig === null && runnerDispatch?.root
        ? { serverVersion: installedRunnerVersion() }
        : null;
    },
  });
  const placement = createRunnerPlacement({
    store,
    ...signInChecks,
    canCreateIssueVmSteps: (q, input) =>
      canCreateIssueVmSteps(q, { ...input, providers: issueVmProviders() }),
  });
  const placementBrowser = createRunnerPlacementBrowser({ store });
  const agentAuth = createAgentAuth({
    store,
    secretsDir: paths.secretsDir,
    providers: ownAgents,
    plugins: pluginAgent,
  });
  await agentAuth.backfillMethods();
  periodic.push({
    queue: "agent.auth.refresh",
    everyMs: 60_000,
    atStartup: true,
    run: () => agentAuth.tick(),
  });
  const accountUsage = createAccountUsage({
    store,
    secretsDir: paths.secretsDir,
    provider: agentProvider,
  });
  periodic.push({
    queue: "agent.usage.poll",
    everyMs: 300_000,
    atStartup: true,
    run: () => accountUsage.tick(),
  });
  periodic.push({
    queue: "agent.workspace-key.recheck",
    everyMs: 60_000,
    run: () =>
      recheckWorkspaceKeys({ store, secretsDir: paths.secretsDir, provider: agentProvider }),
  });
  const accountManagement = createAccountManagement({
    store,
    agentAuth,
    secretsDir: paths.secretsDir,
    providers: ownAgents,
    plugins: pluginAgent,
    canRunWork: ({ workspaceId, userId }) =>
      store.run((q) =>
        canCreateIssueVmSteps(q, {
          workspaceId,
          memberUserId: userId,
          providers: issueVmProviders(),
          at: Date.now(),
        }),
      ),
    requiredAgents: () =>
      Object.values(resolveAgentProfiles(loadSettings(paths.home))).map((profile) => profile.agent),
  });
  const onlyAt = (expected: string | null): AllowedPositions => ({
    absent: expected === null,
    heads: expected === null ? [] : [expected],
  });
  // Security: A folder's commits stay in Paws' own copy. Only a host's repository gets a push.
  const publishBundle = (
    receipt: RunBundleReceipt,
    input: Omit<StoredBundlePublication, "access" | "keep">,
  ) =>
    publishStoredBundle(receipt, {
      ...input,
      access: repositoryAccess,
      ...(isLocalRepository(input.repository) && {
        keep: (commits) => localRepositories.returned.keep(input.repository, commits),
      }),
    });
  const storedCheckpoint =
    (bundles: RunBundles) =>
    async (itemId: string, workspaceId: string, sha: string): Promise<StoredCheckpoint | null> => {
      const receipt = await bundles.latest(itemId, workspaceId, "checkpoint", sha);
      if (!receipt) return null;
      return {
        ...receipt,
        async publish(ref, expected, beforePush) {
          return publishBundle(receipt, {
            bundles,
            repository: receipt.repository,
            ref,
            allowed: onlyAt(expected),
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
    sourceRepository && (gitHub?.source(sourceRepository) ?? null),
  );
  const remote = placeOnRunner
    ? runnerReady.then((coordinator) => {
        if (!coordinator?.transcripts) throw new Error("Remote transcript storage is unavailable.");
        return {
          agents: createRemoteAgentRunner({
            local,
            store,
            ...coordinator,
            fetchCandidate: fetchRunnerCandidate,
            checkpointBot: commitBot,
            storedCandidates: (repository) =>
              isLocalRepository(repository.owner)
                ? localRepositories.commits(repositoryIdOf(repository))
                : connected().commits(repository),
            ...(coordinator.runBundles && {
              storedCheckpoint: storedCheckpoint(coordinator.runBundles),
            }),
            placement,
            instanceId: instance.id,
          }),
        };
      })
    : undefined;
  void remote?.catch((caughtError4) => {
    journalCaught(caughtError4, "index.startPaws", null);
  });
  const findingGrouping = await createFindingGrouping({
    store,
    secretsDir: paths.secretsDir,
    sources: async (workspaceId) =>
      workspaceGroupingSources(store, workspaceId, await linearClientId()),
  });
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
      }
    : unavailableRemoteExecution();
  async function stopRunner() {
    runnerStopping = true;
    await runnerReady.catch((caughtError5) => {
      journalCaught(caughtError5, "index.stopRunner", null);
    });
    await runner?.stop();
  }
  type StopGroups = Parameters<typeof stopPawsComponents>[0]["groups"];
  const issueVmSweep = createIssueVmSweep(store, {
    drivers: issueVmDrivers,
    canPlace: (provider) =>
      setupVms.find(({ definition }) => definition.name === provider)?.canPlace(),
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
  const verifyHootMember = async (
    scope: LinearProjectScope,
    principal: Pick<WorkspacePrincipal, "workspaceId" | "userId">,
    signal: AbortSignal,
  ) => {
    if (!workspace || (await linearReconnect()) || (await linearRevoked())) return null;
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
    // Why: A Linear issue needs a Linear account, so a member who signed in with GitHub only is refused.
    const linearUserId = member?.linearUserId ?? null;
    if (
      !member ||
      linearUserId === null ||
      !canAct({ id: linearUserId, teamId: scope.teamId, member }, "delegate").allowed
    )
      return null;
    const identity = await linearConnection?.memberships.member(
      scope.organizationId,
      linearUserId,
      signal,
    );
    if (identity?.organizationId !== scope.organizationId) return null;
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
  const releases = gitHub?.releases(repositoryBinding) ?? (async () => null);
  const deployed = (mergeSha: string) => runningDeployIncludes(deployLag, mergeSha);
  const {
    sessionMirror,
    issueIntake,
    blockerHolds,
    intakeWebhooks,
    issueSources,
    linearPath,
    deliverIssueUpdate,
    sourceProjectOverview,
    sourceRepositoryHints,
    linearSessionStarterFor,
    sourceRepositorySuggestions,
    linearSource,
  } = await createSourceWiring({
    store,
    paths,
    // Why: A webhook address is of no use while the sources only poll, so it turns their webhooks on.
    env: localWebhooks === null ? envSource : { PAWS_WEBHOOKS: "1", ...envSource },
    publicUrl: runtime.publicUrl,
    ...(local
      ? {
          local: {
            webhookUrl: localWebhooks?.url ?? null,
            dashboardUrl: () =>
              `${server.protocol}://127.0.0.1:${components.web ? server.port : env.port}`,
          },
        }
      : {}),
    runsJobs: roleRunsJobs(runtime.role),
    activityDetail,
    acts: sessionPageActs({
      db: store,
      send: () => (orchestrator ? (input) => orchestrator!.sendFromPaws(input) : null),
      submit: () => (orchestrator ? (input) => orchestrator!.answerFromPaws(input) : null),
      stop: () => executionControls?.stopAs ?? null,
    }),
    closeIssue,
    linearMembersChanged,
    releases,
    deployed,
    issueProviders: options?.issueProviders,
    issueSources: options?.issueSources,
    installedIssueSources: installedPlugins.issueSources,
    repositoryTracker: issueTracker,
    githubSignIn: withoutLinear,
    linearMissing: !hasLinear,
    linearPlugin: options?.linearPlugin,
    ...(linearSignIn && !withoutLinear ? { linearSignIn } : {}),
    linearReconnectUrl: reconnectLinear && new URL("/auth/linear", runtime.publicUrl!).href,
    linearWebhooks: true,
    linearClient,
  });
  const extensions = createExtensions(store, paths.secretsDir, installedPlugins.extensions ?? []);
  if (installedPlugins.extensions?.some((p) => "poll" in p && p.poll))
    periodic.push({ queue: "event-source.poll", everyMs: 60000, run: extensions.poll });
  const forWorkspace = (id: string) =>
    pluginSettings(store, async () => id, { installations: vmPlugins.installations });
  const githubIssues =
    withoutLinear && codeHostEngine && issueTracker
      ? createGitHubIssueRoutes(
          store,
          issueIntake,
          githubIssueCredentials(store, paths.home, envSource, resolveApp),
          codeHostEngine.issues(),
          issueTracker,
        )
      : undefined;
  await githubIssues?.start((id) => forWorkspace(id).stored("issue-provider:github-issues"));
  linearSourcePlugin = linearSource;
  if (components.web) await retireHootSignIns(store, paths.secretsDir);
  const webhookReceivers: WebhookReceivers = {
    ...(codeHost && codeHostEngine && gitHub && setupPages
      ? {
          codeHost: {
            plugin: codeHost,
            context: hostContext,
            check: gitHub.installed,
            inbox: {
              ...(githubIssues
                ? {
                    issues: (raw, request) =>
                      githubIssues.receive(codeHostEngine.delivery(raw).body, request),
                  }
                : {}),
              checks: async (id, event) => {
                if (!installedPlugins.extensions?.some((p) => "codeHostEvent" in p)) return;
                const connection = (await hostContext.connections.list()).find((c) => c.id === id);
                if (
                  connection &&
                  event.kind === "checks" &&
                  connection.repositories.includes(event.repository)
                )
                  await extensions.codeHostEvent(
                    connection.workspaceId,
                    event,
                    codeHost.host(hostContext, connection),
                    readRepositoryConfig,
                  );
              },
              repositoriesChanged: async (id) => {
                for (const connection of await hostContext.connections.list())
                  if (connection.id === id) await setupPages.repositoriesChanged(connection);
              },
              accept: async (raw) => {
                const delivery = codeHostEngine.delivery(raw);
                const moved = mainCommitRepository(delivery.event, delivery.body);
                if (moved)
                  await store.transaction((q) => liftStartupPausesSteps(q, moved, "main moved"));
                return acceptGitHubDelivery(
                  store,
                  delivery,
                  Date.now(),
                  commentFilter,
                  (itemId, body) =>
                    orchestrator ? orchestrator.followUpRunningAgent(itemId, body) : false,
                );
              },
            },
          },
        }
      : {}),
    eventWebhook: extensions.webhook,
    issueIntake: intakeWebhooks,
    webhooks: webhooks || env.githubWebhookSecret !== null,
  };
  let server: TlsServer;
  let webhookServer: WebhookServer | null = null;
  try {
    server = startServer({
      ...(linearPath ? { linearPath } : {}),
      issueSources,
      healthOnly: !components.web,
      ...(issueVmDebugScope && linearSource
        ? {
            issueVmDebug: createIssueVmDebug({
              scope: issueVmDebugScope,
              install: (workspaceId) => linearSource.install(workspaceId),
              store,
            }),
          }
        : {}),
      connectedApp: connectedAppRoutes(
        store,
        installedPlugins.connectedApps ?? [],
        envSource,
        paths.secretsDir,
      ),
      hootInstalled: hootApp !== undefined,
      ...(hootConfig && hootApp
        ? {
            hootIntegration: createHootIntegration({
              config: hootConfig,
              secretsDir: paths.secretsDir,
              app: hootApp,
              tracker: linearConnection?.hootIssues ?? null,
              store,
              enabled: async () =>
                hootConfig.linear === null ||
                (hasLinear &&
                  !!workspace &&
                  !(await linearReconnect()) &&
                  !(await linearRevoked())),
              member: verifyHootMember,
            }),
          }
        : {}),
      role: runtime.role,
      storageUsage,
      telemetry,
      deployLag,
      linearAlerts,
      costs: createCostsHandler(store),
      costExportStorage: s3,
      costExporter: exporter,
      issueVmProviders,
      pluginSetup: async () => {
        const stored = await pluginPackages.list();
        return {
          codeHost: codeHost ? "ready" : pluginSetup(installedPlugins, stored, "code-host"),
          agent: pluginSetup(
            { ...installedPlugins, agentProviders: installedAgents() },
            stored,
            "agent-provider",
          ),
          place: pluginSetup(
            { ...installedPlugins, vmProviders: [...vmPlugins.vms, ...installedVms] },
            stored,
            "vm-provider",
          ),
        };
      },
      doctor: async (scope) => {
        const workspaceId = scope?.workspaceId ?? null;
        const fresh = scope?.fresh === true;
        const checkedAt = new Map<string, number>();
        let sourceChecks: DoctorCheck[] = [];
        try {
          const { value, at } = await doctorCache.read(`sources:${workspaceId}`, fresh, () =>
            issueSources.health(workspaceId),
          );
          checkedAt.set("issue-provider", at);
          sourceChecks = value.map((row) => ({
            name: row.label,
            owner: `issue-provider:${row.source}`,
            ok: row.ok,
            detail: row.detail ?? (row.ok ? "ok" : "needs attention"),
            ...(row.level === "warn" ? { warn: true } : row.level === "note" ? { note: true } : {}),
            ...(row.fix === null ? {} : { fix: row.fix }),
          }));
        } catch (error) {
          journalCaught(error, "index.doctor.issueSources", null);
        }
        const stored = await store.run((q) => vmProviderChecksSteps(q));
        for (const [id, at] of checkStoredAt(stored)) checkedAt.set(id, at);
        const storedRows = storedPluginCheckRows(stored);
        const storedNames = new Set(stored.map(({ name }) => name));
        const plugins = runningPlugins(installedPlugins.starts);
        const off = new Set(
          workspaceId === null
            ? []
            : (await store.run((q) => workspacePluginSwitchesSteps(q, workspaceId))).off,
        );
        const movedChecks = movedPluginChecks(await pluginPackages.moved(scope?.workspaceId));
        const failedKeys = await store.run((q) =>
          failedWorkspaceKeysSteps(q, scope?.workspaceId ?? undefined),
        );
        const keyChecks = [
          ...workspaceKeyAlerts(failedKeys).map(({ title, detail }) => ({
            name: title,
            ok: false,
            detail,
          })),
          ...(await linearAlerts()).map(({ title, detail }) => ({
            name: title,
            ok: false,
            detail,
          })),
          ...(await hootChecks(store, hoot)),
          ...(await vmAllocationChecks(
            store,
            Object.keys(issueVmDrivers),
            scope?.workspaceId ?? undefined,
          )),
          ...movedChecks,
          ...pluginsOffChecks(installedPlugins, await pluginPackages.list()),
        ];
        const codeHostHealth = async (chosen: readonly string[]) => {
          const { value, at } = await doctorCache.read(
            `code-host:${workspaceId}:${chosen.join(",")}`,
            fresh,
            () =>
              codeHostChecks(codeHost && { plugin: codeHost, context: hostContext }, {
                workspaceId,
                repositories: chosen,
              }),
          );
          checkedAt.set("code-host", at);
          return value;
        };
        const grouped = (rows: readonly DoctorCheck[]) =>
          groupPluginChecks({ rows, plugins, off, checkedAt });
        return realProbe(envSource, store, repositoryReader, codeHostHealth).then(
          async (probe) =>
            grouped(
              withSourceChecks(
                [
                  // Why: A provider's own key check says more than a key file that is there.
                  ...doctorChecks(probe, {
                    deployLagUnavailable: await deployLagUnavailable(deployLag),
                  }).filter((row) => !(row.ok && storedNames.has(row.name))),
                  ...keyChecks,
                  ...storedRows,
                ],
                sourceChecks,
              ),
            ),
          (error: unknown) =>
            grouped([
              {
                name: "doctor",
                ok: false,
                detail: error instanceof Error ? error.message : String(error),
              },
              ...keyChecks,
              ...storedRows,
              ...sourceChecks,
            ]),
        );
      },
      vmPluginCatalogue: () => {
        const entries = [];
        for (const { kind, name: id } of [
          ...vmPlugins.list(),
          ...vmPlugins.installed.list().filter(({ name }) => !knownVm(name)),
        ]) {
          if (kind !== "vm-provider") continue;
          const builtin = vmPlugins.resolveInstalled(kind, id);
          const definition = builtin ?? vmPlugins.installed.resolveInstalled(kind, id);
          const vm = definition?.vm;
          const plugin = installedVms.find((p) => p.definition.name === id);
          const key = definition && vmKeyOf(definition);
          if (!key) continue;
          const label = vm?.label ?? id;
          const own = setupVms.find((entry) => entry.definition.name === id);
          if (own) {
            const { setup } = own;
            entries.push({
              id,
              label,
              canPlace: own.canPlace(),
              operatorStatus: {
                set: setup.ready && vmHost(id).setup?.keyReadable() === true,
                off: !own.canPlace(),
              },
              note: setup.note(),
            });
            continue;
          }
          const driver = Object.hasOwn(issueVmDrivers, id) ? issueVmDrivers[id] : undefined;
          const note = driver
            ? driver.placementProblem
            : plugin
              ? (issueVmDriverProblem(plugin) ?? "The plugin could not start its VM driver.")
              : undefined;
          entries.push({
            id,
            label,
            canPlace: !!driver && !note,
            note,
            credential: {
              key: vmProviderKeyName(id),
              label: key.label,
              help: key.help ?? "Connect this VM provider.",
            },
          });
        }
        return entries;
      },
      vmProviderChecks: {
        canCheck: vmProviderChecks.canCheck,
        run: (name, signal) => vmProviderChecks.runVmProviderCheck(name, signal),
        nextCheckAt: () => store.run((q) => jobRunAtByKeySteps(q, VM_PROVIDER_CHECK_JOB)),
      },
      probeCollection: (request, context) =>
        handleProbeCollectionRequest(request, { ...context, collection: probeCollection }),
      server: options?.server,
      ...(linearLedger ? { linearUsage: async () => linearLedger.usage() } : {}),
      linearMissing: !hasLinear,
      riskApproval: async (itemId) => orchestrator?.riskDisplay(itemId) ?? null,
      riskSettingsChanged: () => orchestrator?.refreshRiskDisplaySettings(),
      async onboarding(request, client) {
        const { pathname } = new URL(request.url);
        // Why: Programs call these without a session, and they don't need Linear.
        const open = ["/health", "/api/runner-enrollments", ADMIN_LINK_PATH].includes(pathname);
        if (!signsInWithLinear || pathname.startsWith("/webhooks/") || open) return null;
        try {
          const revoked = await linearRevoked();
          if (hasLinear && !revoked && !(await linearReconnect())) return null;
          const opens = await opensWithoutLinear(request, {
            authenticate: openWorkspace?.authenticate,
            adminsOnly: revoked,
          });
          if (opens) return null;
          return await (reconnectLinear ?? linearMissingPage)(request, client);
        } catch (error) {
          journalCaught(error, "index.startPaws.linearOnboarding", null);
          return new Response("Linear onboarding unavailable.", { status: 503 });
        }
      },
      hostname: env.host,
      executionControls: async (...args) =>
        executionControls?.handle(...args) ??
        Response.json({ error: "Execution controls are starting." }, { status: 503 }),
      readRepositoryAccess: async (repository, signal) =>
        connected().installed(repository, "read", signal),
      mcpControls: () => executionControls,
      ...(tls ? { tls } : {}),
      ...(proxy ? { proxy } : {}),
      ...(workspace ? { workspaceAccess: workspace.access } : {}),
      closed: closedReason,
      runnerModels: runnerModels.browser,
      installedAgents,
      agentAccounts: accountManagement,
      localRepositories,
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
              (await placementBrowser(request, principal)) ??
              (runnerHttp
                ? await runnerHttp.browser(request, principal, sessionIds)
                : Response.json({ error: "Runner control is starting." }, { status: 503 })),
          }),
      port: env.port,
      linearWebhookSecret: () => linearWebhookSecret(store, paths.home, envSource),
      ...webhookReceivers,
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
      visualReviewChanges: async (input) => {
        if (!orchestrator) return "rejected";
        const question = await store.run((q) => getQuestionSteps(q, input.questionId));
        if (question?.kind !== "link") return "rejected";
        return orchestrator.decideLinkAsk({
          questionId: input.questionId,
          decision: "changes",
          note: input.note,
          answeredBy: input.answeredBy,
          actor: input.actor,
          marks: input.marks,
          ...(input.workspaceAdmin ? { workspaceAdmin: true } : {}),
          ...(input.binding ? { binding: input.binding } : {}),
        });
      },
      linkAsks: (request, principal, sessionIds) =>
        handleLinkAskAnswer(request, {
          store,
          principal,
          sessionIds,
          submit: async (input) => (orchestrator ? orchestrator.decideLinkAsk(input) : "rejected"),
        }),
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
      }),
      readLinearArtifact: createLinearArtifactReader({
        store,
        secretsDir: paths.secretsDir,
        objects: linearArtifactObjects,
      }),
      linearSessionStarterFor,
      skillSettings: {
        home: paths.home,
        root: skillRegistry.root,
        resolver: skillRegistry.resolver,
        objects: skillRegistry.objects,
        updates: skillUpdates,
      },
      agentSettings: {
        pluginPackages: (request, context) =>
          handlePluginPackages(request, {
            ...context,
            store,
            packages: pluginPackages,
            installed: installedPlugins,
          }),
        restart: (request, context) =>
          handleRestart(request, {
            ...context,
            store,
            instanceId: instance.id,
            mayRestart: pluginPackages.mayInstall,
            restart: options?.restart,
          }),
        plugins: {
          availableSources: issueSources.available,
          installations: vmPlugins.installations,
          vms: vmPlugins.vms,
          networks: installedPlugins.networks,
          forWorkspace,
          githubIssues,
          ...(installedPlugins.extensions?.length
            ? {
                inspectRepository: async (workspaceId: string, repository: string) =>
                  extensions.inspectRepository(
                    workspaceId,
                    repository,
                    await readRepositoryConfig(repository),
                  ),
              }
            : {}),
          checks: new Map([...extensions.checks, ...(options?.pluginChecks ?? [])]),
          saved: () => doctorCache.forget(),
        },
        readRunValues: async (identifier, workspaceId) =>
          (await orchestrator?.readRunValues(identifier, workspaceId)) ?? null,
        applyToWaiting: async () => (await orchestrator?.applyAgentSettingsToWaiting()) ?? 0,
        runnerReadiness: (agent) => activeRunnerReadiness(store, agent),
        home: paths.home,
        repos: repositories.map((value) => repositoryIdOf(value)),
        readRepositoryConfig,
        riskGate: riskGateOn(runtime.publicUrl)
          ? { on: true }
          : { on: false, reason: RISK_GATE_NEEDS_PUBLIC_URL },
        upToDateRules: async (signal: AbortSignal) =>
          (await gitHub?.requiringUpToDate(repositories, signal)) ?? [],
      },
    });
  } catch (error) {
    return startFailed(error, [{ name: "telemetry", stop: stopTelemetry }]);
  }

  storageUsage.start();
  const startedServer = [
    { name: "issue sources", stop: async () => issueSources.stop() },
    { name: "blocker holds", stop: () => blockerHolds.stop() },
    { name: "issue intake", stop: async () => issueIntake.stop() },
    { name: "session mirror", stop: () => sessionMirror.stop() },
    { name: "webhook server", stop: async () => await webhookServer?.stop() },
    { name: "server", stop: () => server.stop(true) },
    { name: "storage usage", stop: () => storageUsage.stop() },
    { name: "telemetry", stop: stopTelemetry },
  ];
  // Invariant: Connected installs register with intake before it starts, so their first poll runs.
  await issueSources.start().catch((error: unknown) => startFailed(error, startedServer));
  // Why: Only a started source knows its webhook secret, so an earlier delivery would be refused.
  if (localWebhooks !== null && components.web)
    try {
      webhookServer = startWebhookServer(localWebhooks.port, webhookReceivers);
    } catch (error) {
      return startFailed(error, startedServer);
    }
  issueIntake.start();
  if (roleRunsJobs(runtime.role)) blockerHolds.start();
  void sessionMirror
    .start()
    .catch((error: unknown) => journalCaught(error, "sessionMirror.start", null));
  void sweepTemporaryFiles({ paths, store }).catch((error: unknown) =>
    journalCaught(error, "storage-cleanup.sweep", null),
  );

  const managed = workspace !== undefined && (withoutLinear || linearConnection !== null);
  if (!managed && !withoutLinear) journal(LINEAR_WORKSPACE_REQUIRED);
  const admission = createAdmission({ db: store, workspace: managed });
  if (components.worker) {
    await store.transaction((q) => liftStartupPausesSteps(q, null, "Paws started"));
    await store.transaction((q) => liftCheckHoldsSteps(q, null, "Paws started", Date.now()));
  }
  let mergeParallel = { at: -Infinity, value: 1 };
  const startedLinear = [
    ...startedServer,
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
      created.outbox.setTargetHandler(ISSUE_SOURCE_TARGET, deliverIssueUpdate);
      created.outbox.setTargetHandler(
        "webhook",
        workspaceWebhookDeliverer({
          store,
          secretsDir: paths.secretsDir,
          origin: runtime.publicUrl ?? "http://127.0.0.1:8787",
        }),
      );
      created.outbox.setTargetHandler(
        "alert",
        alertDeliverer({
          store,
          secretsDir: paths.secretsDir,
          origin: runtime.publicUrl ?? "http://127.0.0.1:8787",
        }),
      );
      created.jobs.register(
        JOB_KIND.runnerTurn,
        runnerTurnWaitHandler(store, {
          instanceId: instance.id,
          takeOver: (only) =>
            takeOverGoneRuns(store, instance.id, Date.now(), { role: runtime.role, only }),
        }),
      );
      created.jobs.register(PUBLISH_BUNDLE_JOB, async (job, context) => {
        const authority = await runnerReady;
        const bundles = authority?.runBundles;
        if (!authority || !bundles) throw new Error("The stored bundles are unavailable.");
        const publish: PublishReceipt = async (stored, target) => {
          const receipt = await bundles.receipt(stored.id, stored.workspaceId);
          if (!receipt) throw new RunBundleCorruptError("The stored bundle is unavailable.");
          await publishBundle(receipt, { bundles, ...target });
        };
        await publishBundleHandler(store, publish, (q, runId, workspaceId) =>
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
          return codeHost && selected && hostFor(selected, "read");
        }),
      );
      created.jobs.register(ISSUE_VM_SWEEP_JOB, () => issueVmSweep());
      created.jobs.register(JOB_KIND.vmSnapshots, (_job, context) =>
        whileJobSlotReleased(() => runVmSnapshots(snapshotJobs, context.signal)),
      );
      await enqueueJobOnce(store, {
        queue: JOB_KIND.vmSnapshots,
        jobKey: JOB_KIND.vmSnapshots,
        recurringEveryMs: VM_SNAPSHOT_EVERY_MS,
        now: Date.now(),
      });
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
      const attached = attachOrchestrator({
        verifyStages: verifyRegistrations(
          BUILTIN_VERIFY_STAGES,
          options?.verifyStages ?? [],
          installedPlugins.stages,
        ),
        missingStage: async (id) =>
          missingStage(installedPlugins, await store.run(pluginPackagesSteps), id),
        extensions,
        pluginHost: {
          installations: vmPlugins.installations.filter(
            ({ definition }) =>
              runSettingsOf(definition) &&
              !["network", "event-source", "agent-tool", "secrets-provider"].includes(
                definition.kind,
              ),
          ),
          granted: options?.pluginGrant,
        },
        accountChecks: signInChecks,
        store,
        instanceId: instance.id,
        jobs: created.jobs,
        outbox: created.outbox,
        executes: components.worker,
        pawsRoot: paths.home,
        sourceProjectOverview,
        sourceRepositoryHints,
        sourceRepositorySuggestions,
        appLogin: (repository) => commentFilter.appLogin(repository),
        commentFilter,
        remoteExecution,
        readRepositoryConfig: (mirror, commit) =>
          readMirrorRepositoryConfig(mirror, repositoryReader, commit),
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
              remoteFollowUp: async (itemId: string, body: string, key?: string) =>
                (await runnerReady)?.results.deliverFollowUp(itemId, body, key) ?? false,
              runnerPlacement: placement,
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
              issueVm: function* (q, itemId, now, opts) {
                const scope = yield* itemOwnerScopeSteps(q, itemId);
                if (scope === null) return null;
                return yield* issueVmPlacementSteps(q, {
                  repository: yield* itemIssueVmRepositorySteps(q, {
                    itemId,
                    admitted: opts?.repository,
                    configured: repositories,
                    source: ({ owner, repo }) => ({
                      name: repositoryIdOf({ owner, repo }),
                      read: () => issueVmRepositoryFile(mirrorPath(paths.home, owner, repo)),
                      testNeed: () =>
                        issueVmRepositoryFile.testNeed(mirrorPath(paths.home, owner, repo)),
                    }),
                  }),
                  workspaceId: scope.workspaceId,
                  memberUserId: scope.ownerUserId,
                  itemId,
                  providers: issueVmProviders(),
                  ownSizes: Object.fromEntries(
                    setupVms.flatMap(({ definition, setup }) =>
                      setup.size ? [[definition.name, setup.size]] : [],
                    ),
                  ),
                  now,
                  probeAgent: opts?.probeAgent,
                  probeProfiles: opts?.probeProfiles,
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
                const name = repositoryIdOf(repository);
                const bot = await commitBot(name);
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
                    repository: name,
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
        admission,
        journal,
        runnersUrl: dashboardUrl(runtime.publicUrl ?? "http://127.0.0.1:8787", "/runners"),
        publicUrl: runtime.publicUrl,
        scheduling: async () => ({ ownerCap: ownerCap(paths.home) }),
        commitPolicyForItem,
        pullRequestMember: delegatorPullRequestMember(store, workspace?.access),
        secretsDir: paths.secretsDir,
        closeoutEvidenceObjects: evidenceObjects,
        closeoutLogs,
        workFiles,
        issueFiles: async (sourceInstance) => {
          const provider = issueIntake.provider(sourceInstance);
          return provider?.files && (await provider.connection()).connected
            ? provider.files
            : undefined;
        },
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
        repositories,
        localRepositories,
        repositoryAccess: async (candidate, signal, access) =>
          isLocalRepository(candidate.owner) ||
          connected().canReach(candidate, access ?? "write", signal),
        repositoryToken: async (_item, candidate, signal, access) => {
          signal.throwIfAborted();
          const token = await connected().token(candidate, access);
          signal.throwIfAborted();
          return token;
        },
        githubForRepository: (selected) => gitHub?.repository(selected) ?? null,
        codeHostForRepository: (selected) => hostFor(selected),
        codeHostMissing: codeHost === null,
        githubMirrors: false,
        caps: {
          maxAwakeMs: runtime.maxAwakeMs,
          limits: () => resolveTimeLimits(loadSettings(paths.home), runtime.maxAwakeMs),
        },
      });
      orchestrator = attached;
      void attached
        .deliverPendingSessionMessages()
        .catch((error: unknown) => journalCaught(error, "index.startPendingSessionMessages", null));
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
      await registerFindingGrouping(created.jobs, {
        groupingTime: () => loadSettings(paths.home).findingsGroupingTime ?? "06:00",
        workspaces: () => listWorkspaceIds(store),
        run: (workspaceId, signal) =>
          findingGrouping.run(workspaceId, AbortSignal.any([signal, abort.signal])),
      });
      await registerScheduler(created.jobs, () => attached.reconcileExecution());
      await enqueueRunnerSetupChecks(store, Date.now());
      created.jobs.register("conversation.block.release", () => attached.releaseCleanupBlocks());
      await enqueueJobOnce(store, {
        queue: "conversation.block.release",
        jobKey: "conversation.block.release",
        recurringEveryMs: 30_000,
        now: Date.now(),
      });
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
      created.jobs.register(COST_BUDGET_JOB, async () => {
        await checkCostBudgets(store);
      });
      await enqueueJobOnce(store, {
        queue: COST_BUDGET_JOB,
        jobKey: COST_BUDGET_JOB,
        recurringEveryMs: COST_BUDGET_EVERY_MS,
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
        // Why: Without a code host there is nothing to read, and the saved summaries must stay.
        if (!codeHost) return;
        const refreshed = await refreshCloseoutPolicySummary({
          store,
          pawsRoot: paths.home,
          github: (repository, workspaceId, signal) =>
            createRepositoryReader({
              locate: () => ({
                access: gitHub?.accessWith(workspaceApp(workspaceId)) ?? noRepositoryAccess,
                repository: repositoryIdOf(repository),
              }),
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
      created.jobs.register(JOB_KIND.workSchedule, workScheduleJobHandler(store));
      created.jobs.register("worktree.sweep", (_job, context) =>
        attached.sweepWorktrees(context.signal),
      );
      await enqueueJobOnce(store, {
        queue: "worktree.sweep",
        jobKey: "worktree.sweep",
        recurringEveryMs: 3_600_000,
        now: Date.now(),
      });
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
      await registerCostExport(store, created.jobs, paths.home, s3, exporter);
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
    void restartWhenAsked?.().catch((error: unknown) =>
      journalCaught(error, "index.startPaws.restartWhenAsked", null),
    );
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
    webhookServer,
    ready,
    sharedObjects,
    async reloadTls(pairs) {
      const failures: unknown[] = [];
      const publicPair =
        pairs.publicTls !== undefined && tls !== undefined ? pairs.publicTls : undefined;
      if (publicPair !== undefined)
        await server.reloadTls(publicPair).catch((error: unknown) => failures.push(error));
      const runnerPair =
        pairs.runnerTls !== undefined && runnerConfig !== null ? pairs.runnerTls : undefined;
      if (runnerPair !== undefined) {
        try {
          await runnerReady;
          if (runnerHttp === undefined) throw new Error("Runner listener is unavailable.");
          await runnerHttp.reloadTls(runnerPair);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw failures[0];
      return publicPair !== undefined || runnerPair !== undefined;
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
    agentForItem: () => required,
  };
}

/* Why: What keeps a pull request comment from the agent: the Paws App's own comments and the
 * repository's ignored bots. The App's bot login is read once per repository in the background,
 * so its comments are known by `performed_via_github_app` until then.
 */
function pullCommentFilter(
  runtime: RuntimeConfig,
  gitHub: ReturnType<CodeHostEngine["connect"]> | null,
  resolveApp: (repository: string) => Promise<ActiveGitHubApp>,
  readRepositoryConfig: RepositoryConfigReader,
): PullCommentFilter {
  const logins = new Map<string, string | null>();
  const permissions = cachedRepositoryPermission();
  return {
    repositoryPermission: (repository, login) =>
      permissions(repository, login, async () => {
        const binding = repositoryBinding(repository);
        return binding && gitHub ? gitHub.memberPermission(binding, login) : "unknown";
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
        const identity = binding ? gitHub?.botIdentity(binding) : null;
        identity?.then((found) => logins.set(key, found.login)).catch(() => logins.delete(key));
      }
      return logins.get(key) ?? null;
    },
    ignoredComments: repositoryCommentFilter(readRepositoryConfig),
    /* Why: Read on every delivery, so a change to the repository's paws.yaml applies to the next
     * comment.
     */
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

const CLI_HELP = `usage: paws

Commands:
  paws                          start Paws on 127.0.0.1:8787
  paws install secrets          print the public URL and the browser setup link
  paws setup-link               print the browser setup link
  paws admin-link [email]       print a link that signs in an admin once
  paws runner <command>         enroll and run a remote runner
  paws storage backfill         copy this host's Linear files to shared storage
  paws plugin build <folder>    build a plugin package from its source folder
  paws plugin check <folder>    load a built plugin package and run its contract
  paws plugin pack <folder>     build a plugin and pack it into one file
  paws plugin install <file>    install a packed plugin, or build and install a folder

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

/* Why: Opens only the database, so it works while the saved secrets or Linear don't. */
export async function adminLinkMain(
  argv: string[],
  source: EnvSource,
  print: (text: string) => void = console.log,
): Promise<number> {
  if (argv.length > 1 || argv[0]?.startsWith("-")) {
    console.error("usage: paws admin-link [email]");
    return 1;
  }
  try {
    const env = loadEnv(source);
    if (env.publicUrl === null) {
      console.error("Set PAWS_PUBLIC_URL to the address people open Paws at.");
      return 1;
    }
    const url = databaseUrlOf(source);
    const { pgliteDir } = pawsPaths(env.home);
    if (url === null && !existsSync(pgliteDir)) {
      console.error(
        `There is no Paws database at ${pgliteDir}. Set PAWS_HOME, or PAWS_DATABASE_URL, as Paws has it.`,
      );
      return 1;
    }
    const { store, close } = await openPawsStore({ url, pgliteDir });
    let made;
    try {
      made = await createAdminLink(store, { publicUrl: env.publicUrl, person: argv[0] ?? null });
    } finally {
      await close();
    }
    if ("error" in made) {
      console.error(made.error);
      return 1;
    }
    print(made.link);
    console.error(
      `Signs in ${made.name} once, within ${ADMIN_LINK_MINUTES} minutes. Don't share it.`,
    );
    return 0;
  } catch (error) {
    if (error instanceof PgliteInUseError)
      console.error(
        "Paws is running and has its database open. Stop Paws, run this again, then start Paws and open the link.",
      );
    else journalCaught(error, "paws admin-link failed.", null);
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
  work: (store: Db | null) => Promise<T>,
  settings: string | null,
): Promise<T> {
  if (source.PAWS_SECRET_KEY) process.env.PAWS_SECRET_KEY ??= source.PAWS_SECRET_KEY;
  const database = await openCommandStore(source, settings);
  try {
    return await work(database?.store ?? null);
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
        withSecretStore(
          merged,
          async (store) =>
            work(
              store === null
                ? null
                : await storedOrDefaultSignIn(store, pawsPaths(loadEnv(merged).home).secretsDir),
            ),
          null,
        ),
      ),
    );
  if (command === "storage" && argv[1] === "backfill")
    process.exit(await storageBackfillMain(argv.slice(2), process.env));
  if (command === "plugin")
    process.exit(
      await runPluginCli(argv.slice(1), console.log, console.error, async () => {
        const url = databaseUrlOf(process.env);
        const { pgliteDir } = pawsPaths(loadEnv(process.env).home);
        // Why: A new empty database would take the plugin, and the real Paws would never see it.
        if (url === null && !existsSync(pgliteDir)) return null;
        return openPawsStore({ url, pgliteDir });
      }),
    );
  if (command === "admin-link") process.exit(await adminLinkMain(argv.slice(1), process.env));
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
    linearPlugin: true,
    restart: canStartAgain() ? () => shutdown(0, true) : undefined,
  });
  const { shutdown, stopping } = createShutdown({
    stop: (exitCode, done) =>
      starting.then(
        (started) => shutdownPaws(started, exitCode, done),
        () => undefined,
      ),
    exit: (code) => process.exit(code),
    startAgain: () => {
      removeRepositoryCopies();
      startAgain();
    },
  });
  process.on("SIGINT", () => shutdown());
  process.on("SIGTERM", () => shutdown());
  let paws: PawsProcess | undefined;
  let tlsReloads = Promise.resolve();
  const reloadTls = (pairs: TlsRenewal) => {
    const operation = tlsReloads.then(async () => {
      const started = paws ?? (await starting);
      if (stopping()) return;
      if (!(await started.reloadTls(pairs))) return;
      const tls = pairs.publicTls ?? pairs.runnerTls;
      if (tls !== undefined)
        journal(`TLS certificate reloaded; valid until ${new X509Certificate(tls.cert).validTo}`);
    });
    tlsReloads = operation.catch(() => undefined);
    return operation;
  };
  if (process.env.PAWS_PUBLIC_DASHBOARD === "1" || process.env.PAWS_RUNNER_ENROLLMENT_HOST)
    process.on("SIGHUP", () => {
      if (stopping()) return;
      void reloadPublicTls(process.env, {
        reload: reloadTls,
        rejected: (error) => journalCaught(error, "public TLS certificate renewal rejected", null),
      }).catch(() => undefined);
    });
  paws = await starting.catch((error: unknown) => {
    if (!(error instanceof UnknownDatabaseError || error instanceof SharedStorageError))
      throw error;
    console.error(error.message);
    process.exit(1);
  });
  try {
    await paws.ready;
  } catch (caughtError5) {
    if (!stopping()) journalCaught(caughtError5, "Paws startup failed.", null);
    shutdown(1);
    await new Promise<never>(() => {});
  }
  const origin = `${paws.server.protocol}://${paws.server.hostname}:${paws.server.port}`;
  /* Why: One write so a piped reader cannot observe the ready line before the dashboard line
   * exists.
   */
  console.log(`paws ready · ${origin}\ndashboard ${dashboardUrl(origin)}`);
}
