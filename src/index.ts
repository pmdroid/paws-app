import { embedSessions, indexSessions, refreshSessions } from "./session-search";
import {
  codeHostAccountLink,
  createNetworkHost,
  opensPullRequestsAsMember,
  pluginButtonsOf,
  readInstallationPlugin,
} from "./settings";
import { createExtensions, createPluginIssues } from "./extensions";
import { helperReady } from "./helper-models";
import {
  createIssueVmBootstrap,
  canCreateIssueVmSteps,
  createNewVmRunnerRelease,
  createVmPluginHost,
  ownVms,
  guardVmBootstrap,
} from "./issue-vm";
import { mcpConnectionLive } from "./mcp-oauth";
import { workspaceWebhookDeliverer } from "./workspace-webhooks";
import { alertDeliverer } from "./alert-destinations";
import {
  costExportButtons,
  costExportEnabled,
  costExportOn,
  registerCostExport,
} from "./cost-export";
import { createRepositoryChecksHandler } from "./repository-checks";
import { registerInfraCosts } from "./infra-costs";
import { createSharedCatalog, refreshModelPricesSoon, registerModelPrices } from "./model-prices";
import { revokeTokensInText } from "./mcp-oauth";
import { assetPath, buildVersion, compiled } from "./assets";
import { createAccountUsage, createAgentAuth, createSignInFacts } from "./agent-auth";
import { browserSetup, deploymentSettings, pendingLink, seedPreset } from "./first-run";
import { forgetSetupToken, SETUP_TOKEN_FILE, setupLink, setupToken } from "./onboarding";
import {
  canStartAgain,
  createShutdown,
  handleRestart,
  commandOfPaws,
  startAgain,
  watchForRestart,
} from "./restart";
import { trackerButtons } from "./issue-sources";
import { shutdownPaws, stopPawsComponents } from "./shutdown";
import { journalCaught } from "./journal";
import { workScheduleJobHandler } from "./work-start";
import { handleUnhandledRejection } from "./process";
import { runRunnerCli } from "./runner-cli";
import { installedRunnerVersion } from "./runner-control";
import {
  agentAccountChecks,
  createAccountManagement,
  recheckWorkspaceKeys,
  shareProviderKeys,
} from "./account-management";
import { X509Certificate } from "node:crypto";
import { join } from "node:path";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import {
  createVmProviderChecks,
  vmPluginKeyChecks,
  vmPluginPageChecks,
  VM_PROVIDER_CHECK_EVERY_MS,
  VM_PROVIDER_CHECK_JOB,
} from "./vm-provider-checks";
import { latestRunnerRelease } from "./provisioning";

import { envelopeSubkey, loadSecretKey, storeSecretKeys, useDatabaseSecrets } from "./credentials";
import { ArtifactRejectedError, mirrorPath } from "./acp";
import { createRunnerModelCatalog, repositoryProfileSteps } from "./runner-models";
import {
  createRepositoryVmReader,
  readMirrorRepositoryConfig,
  REPOSITORY_CONFIG_PATH,
  resolveRepositoryMergeSettings,
  type RepositoryConfigReader,
} from "./repository-config";
import { trustedMainFolder, trustedRootFilesAt, useGitReader } from "./closeout-spec";
import {
  createRunnerKind,
  readRefusedTool,
  readRunnerCommand,
  Refused,
  registerExecutionEvents,
  registerExecutions,
  restoreForRun,
} from "./executions";
import { parseRuntimeFiles, RUNTIME_FILES } from "./runtimes";
import {
  createRunSights,
  createWorkflows,
  createWorkflowsRoute,
  ownWords,
  WORKFLOWS_FOLDER,
} from "./workflows";
import {
  createOutsideStatuses,
  createStatusLook,
  STATUS_LOOK_MS,
  STATUS_SWEEP_MS,
} from "./outside-status";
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
  databaseUrlOf,
  roleOf,
  installedPluginsOff,
  sealGitHubAppFields,
  loadGitHubAppCredentials,
  gitHubWebhookSecret,
  loadRuntime,
  startupSettings,
  loadEnv,
  loadSettings,
  savedVmProviderKeys,
  readVmProviderToken,
  resolveTimeLimits,
  loadNetworkControl,
  loadRunnerRoles,
  loadRunnerControl,
  pawsPaths,
  readMergeSettings,
  readQueueSettings,
  signInModeOf,
  type SignInSetting,
  useSettingsStore,
  SETTINGS_SECTIONS,
  type EnvSource,
  type PawsEnv,
  type PawsPaths,
  type RuntimeConfig,
} from "./config";
import {
  type GitCommitPolicy,
  type Clock,
  JOB_KIND,
  type IssueClosedEvent,
  repositoryIdOf,
  hostedRepository,
  parseGitHubRemote,
  cachedRepositoryPermission,
  isLocalRepository,
  PawsShutdown,
  systemClock,
} from "./core";
import {
  workspaceMemberUsable,
  journal,
  UnknownDatabaseError,
  settingSectionsStore,
  openPawsStore,
  PgliteInUseError,
  type PawsStore,
  prepareShutdown,
  INSTANCE_HEARTBEAT_MS,
  roleComponents,
  roleRunsJobs,
  refreshRepositoryCatalog,
  startLoops,
  type JobLoop,
  type WorkItemRecord,
  type IssueVmProvider,
  type Q,
  workspaceMemberSteps,
  CLOSEOUT_POLICY_REFRESH,
  enqueueCloseoutPolicyRefresh,
  githubConnectionSteps,
  enqueueJobOnce,
  whileJobSlotReleased,
  shortenRecurringJob,
  maintainPglite,
  getPullRequestDraftSteps,
  issueVmByIdSteps,
  releaseNetworkIssueVmHoldsSteps,
  getWorkItemRepositorySteps,
  type AgentUse,
  type Db,
  heartbeatInstanceSteps,
  jobInstanceElsewhereSteps,
  recoverOnStartup,
  registerInstanceSteps,
  runPendingJobNowSteps,
  runRunnerAvailability,
  stopInstanceSteps,
  enqueueRunnerSetupChecks,
  failedWorkspaceKeysSteps,
  lastScheduledCostExportSteps,
  vmProviderChecksSteps,
  workspacePluginSwitchesSteps,
  githubBlobCache,
  postgresDb,
  observeDb,
  onCommittedTransition,
  standaloneWorkspace,
  anyWorkspace,
  ISSUE_SOURCE_TARGET,
  pluginAtWorkSteps,
  usedAlertDestinationsSteps,
  pluginPackagesSteps,
  FLOW_QUEUE,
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
  codeHostEventRows,
  costExportRows,
  createPluginCheckCache,
  doctorChecks,
  groupPluginChecks,
  pluginHealthRows,
  telemetryRows,
  realProbe,
  runningPlugins,
  storedPluginCheckRows,
  withSourceChecks,
  type DoctorCheck,
  type InstalledPlugin,
} from "./doctor";
import {
  agentFacts,
  DEFAULT_HELPER_PROVIDER,
  codeHostGuide,
  runSettingsOf,
  vmKeyOf,
  type AgentProvider,
  type InferenceProvider,
  type IssueProviderInstance,
  type IssueSource,
  type NetworkComputerHost,
  type PluginInstallation,
} from "./plugins";
import { createNetworkAddress, networkLabel } from "./network";
import {
  pluginIdOf,
  startupPluginSettingsSteps,
  trackerSessionReader,
  trackerWordsReader,
  pluginSetUpSteps,
} from "./plugin-settings";
import {
  costExporter,
  monitoringExporter,
  createNpmRegistry,
  activeCatalog,
  createNamedPluginInstall,
  createLanguageSupport,
  createPluginPackages,
  handlePluginPackages,
  liveAgents,
  missingStage,
  movedPluginChecks,
  pluginsOffChecks,
  pluginSetup,
  runPluginCli,
  shownPlugins,
  startInstalledPlugins,
  takeInstalledVms,
} from "./plugin-packages";
import {
  beginPluginGuard,
  createPluginGuard,
  stuckStopChecks,
  stuckStopsSteps,
  type PluginGuard,
} from "./plugin-guard";
import { createPluginPageRoute } from "./plugin-pages";
import {
  createGitHubIssueRoutes,
  githubIssueCredentials,
  stoppedGitHubIssues,
  createSourceWiring,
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
  codeHostRuntime,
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
  activityDetail,
  languageRepositoryReader,
  acceptCodeHostDelivery,
  itemCiJob,
  type PullCommentFilter,
  attachOrchestrator,
  pluginSettings,
  refreshCloseoutPolicySummary,
  repositoryAtPath,
  closeClosedIssueTasks,
  closeOldVisualReviews,
  closeoutRunnerWaitSteps,
  type Orchestrator,
  type OrchestratorOptions,
  type RepositoryBinding,
  riskGateOn,
  RISK_GATE_NEEDS_PUBLIC_URL,
  POLICY_BLOCK_CHECK_JOB,
  POLICY_BLOCK_CHECK_MS,
  HAND_MERGE_SWEEP_JOB,
  HAND_MERGE_SWEEP_MS,
  UPLOADED_COPIES_EVERY_MS,
  UPLOADED_COPIES_JOB,
  listedRepository,
  repositoryGrant,
  createRepositoryGit,
  repositoryCommentFilter,
  BUILTIN_VERIFY_STAGES,
  STAGE_OFF,
  verifyStageInfo,
  verifyRegistrations,
  mainCommitRepository,
  deliveryKinds,
} from "./loop";
import { registerLiveness } from "./liveness";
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
import { dashboardIssuePath, dashboardUrl } from "./dashboard-links";
import { liftCheckHoldsSteps, liftStartupPausesSteps } from "./intake";
import { createExecutionControls, EXECUTION_CONTROL_JOB } from "./execution-controls";
import { sessionPageActs } from "./session-mirror";
import {
  createIssueVmDrivers,
  enabledIssueVmProviders,
  usableProvidersSteps,
  pluginVmId,
  VM_SNAPSHOT_EVERY_MS,
  createIssueVmNetworkCheck,
  createVmSnapshots,
  runVmSnapshots,
  createIssueVmSweep,
  ISSUE_VM_ADVANCE_JOB,
  ISSUE_VM_SWEEP_EVERY_MS,
  ISSUE_VM_SWEEP_JOB,
  issueVmAdvanceJobVm,
  issueVmPlacementSteps,
  lookOnIssueVmSteps,
  itemIssueVmRepositorySteps,
  buildIssueVmProviders,
  vmAllocationChecks,
  issueVmDriverProblem,
  type IssueVmBootstrapSource,
  type IssueVmDrivers,
} from "./issue-vm";
import { createAdmission, registerRecoveryJobs, registerScheduler } from "./scheduler";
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
  itemRepositoryRunnerSteps,
} from "./runner-placement";
import { releaseVersionFromPath } from "./runner-protocol";
import {
  codeHostChecks,
  createGitHubSetupPages,
  connectedAppRoutes,
  appChecks,
  createIssueVmDebug,
  parseIssueVmDebugScope,
  startServer,
  startWebhookServer,
  type WebhookReceivers,
  type WebhookServer,
  type TlsServer,
  startHostAddresses,
  createNetworkSetup,
} from "./server";
import { createStorageUsage } from "./storage-usage";
import {
  TRACES_EXPORT_EVERY_MS,
  TRACES_EXPORT_JOB,
  createTelemetry,
  exportItemTraces,
  itemTransitionLogs,
  telemetryFacts,
} from "./telemetry";
import {
  handleNewIssuePlace,
  lostIssueAnswer,
  newIssuesReader,
  workIssueJobHandler,
} from "./tracker-issues";
import { handleVmHostRunnerRequest } from "./vm-hosts";
import { sweepTemporaryFiles } from "./storage-cleanup";
import {
  checkCostBudgets,
  COST_BUDGET_EVERY_MS,
  COST_BUDGET_JOB,
  createCostsHandler,
} from "./costs";
import { itemReviews } from "./dashboard";
import {
  loadEnrollmentTls,
  loadLocalDashboardTls,
  loadRunnerCa,
  publicTlsProxy,
  validatePublicTls,
  reloadPublicTls,
  type TlsRenewal,
} from "./deployment";
import {
  ADMIN_LINK_MINUTES,
  createAdminLink,
  startWorkspaceAccess,
  startLocalWorkspaceAccess,
  decideWorkspaceMode,
  commitSession,
  delegatorCommitCredit,
  delegatorPullRequestToken,
  type WorkspacePrincipal,
} from "./workspace";
import {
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
} from "./shared-storage";
import {
  createCheckPlacement,
  createRemoteAgentRunner,
  fetchRunnerCandidate,
  publishBundleHandler,
  publishCheckedCommit,
  type PublishReceipt,
  remoteCommandsGoneSteps,
  type StoredCheckpoint,
  stageCheckSecrets,
  stageTurn,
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
  /* Invariant: Inference providers to use besides the installed packages, for tests. */
  inferenceProviders?: readonly InferenceProvider[];
  issueProviders?: readonly IssueProviderInstance[];
  /* Invariant: The code host to use in place of the installed package, for tests. Without it only the package brings one. */
  gitHub?: CodeHostEngine;
  issueSources?: readonly IssueSource[];
  verifyStages?: OrchestratorOptions["verifyStages"];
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
  /* Why: Starts Paws again when a plugin keeps it from working. Tests run without it. */
  guard?: PluginGuard;
  /* Invariant: How Paws asks a network plugin for this computer's address, for tests. */
  networkAddress?: { run?: NetworkComputerHost["run"]; everyMs?: number };
};

const RUNNER_ADDRESS_MISSING =
  "Remote execution requires a runner address: an HTTPS dashboard at PAWS_PUBLIC_URL, PAWS_RUNNER_ENROLLMENT_URL, or a network plugin that gives this computer an address.";
const LOOPBACK = "127.0.0.1";
const SETTINGS_REFRESH_MS = 5_000;
const WORKFLOWS_READ_JOB = "workflows.read";
const WORKFLOWS_READ_EVERY_MS = 5 * 60_000;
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
        : loadLocalDashboardTls(envSource);
  const { listener: runnerConfig, dispatch: runnerDispatch } = loadRunnerRoles(
    envSource,
    settings.env,
    settings.role,
    execution,
  );
  // Why: Only one process may listen at the network's address, and a shared Paws can have several.
  const networkControl =
    settings.role === "all" && storageModeOf(envSource) !== "shared"
      ? loadNetworkControl(envSource, settings.env)
      : null;
  // Why: Without a database there is no network plugin either, so Paws refuses before it opens a file.
  const mayHaveNetwork =
    networkControl !== null &&
    !installedPluginsOff(envSource) &&
    (settings.databaseUrl !== null || existsSync(pawsPaths(settings.env.home).pgliteDir));
  if (execution === "remote" && runnerDispatch === null && !mayHaveNetwork)
    throw new Error(RUNNER_ADDRESS_MISSING);
  const enrollmentTls = loadEnrollmentTls(envSource, runnerConfig?.enrollment ?? null);
  const runnerAddress = loadRunnerControl(envSource, settings.env);
  const runnerCa = loadRunnerCa(runnerAddress?.caPath ?? null, enrollmentTls ?? tls);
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
    networkControl,
    enrollmentTls,
    runnerAddress,
    runnerCa,
  };
}

function readSignIn(envSource: EnvSource, publicDashboard: boolean): SignInSetting | null {
  const value = signInModeOf(envSource);
  if (value === "github" && !publicDashboard)
    throw new Error("PAWS_SIGN_IN=github requires PAWS_PUBLIC_DASHBOARD=1.");
  if (value === "local" && publicDashboard)
    throw new Error("PAWS_SIGN_IN=local has no sign-in, so it can't use PAWS_PUBLIC_DASHBOARD=1.");
  return value;
}

/* Security: Decided once, before anything is served. A refused setting or a database that can't be read stops the start. A Paws without its sign-in settings starts, but opens nothing. */
async function modeAtStart(
  store: Db,
  paths: PawsPaths,
  input: { signIn: SignInSetting | null; publicDashboard: boolean },
): Promise<{ local: boolean; closed: string | null }> {
  await seedPreset(store, paths.home);
  const start = await decideWorkspaceMode({
    store,
    local: input.signIn === "local",
    publicDashboard: input.publicDashboard,
  });
  if ("mode" in start) {
    // Security: An existing workspace must never receive another first-admin link.
    if (
      start.mode === "connected" &&
      (await anyWorkspace(store)) &&
      !(await standaloneWorkspace(store))
    )
      throw new Error(
        "This database already has a workspace without GitHub sign-in. Paws cannot set up a new admin in it.",
      );
    return { local: start.mode === "local", closed: null };
  }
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
  const deploymentSource = deploymentSettings(source ?? process.env);
  let envSource = deploymentSource;
  const issueVmDebugScope = parseIssueVmDebugScope(envSource.PAWS_ISSUE_VM_DEBUG);
  const execution = envSource.PAWS_EXECUTION;
  if (execution !== undefined && execution !== "remote")
    throw new Error("PAWS_EXECUTION must be remote.");
  let startup = checkStartup(envSource, execution);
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
    storageMode === "shared" ? () => verifySharedKey(paths.secretsDir) : undefined,
  );
  const networkSetup = await createNetworkSetup({
    store: database.store,
    deployment: deploymentSource,
    shared: storageMode === "shared" || startup.settings.role !== "all",
    run: options?.networkAddress?.run,
    validate: (candidate) => {
      checkStartup(candidate, execution);
    },
  }).catch(async (error: unknown) => {
    await database.close().catch(() => undefined);
    throw error;
  });
  if (networkSetup.source !== deploymentSource) {
    envSource = networkSetup.source;
    startup = checkStartup(envSource, execution);
  }
  const { publicDashboard, proxy, tls, enrollmentTls } = startup;
  const { runnerAddress, runnerCa } = startup;
  let runtime = await loadSecretRuntime(envSource, paths).catch(async (error: unknown) => {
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
  const webhookAddress = runtime.webhookAddress;
  // Security: A local dashboard has no sign-in, so its webhooks need a port of their own.
  if (webhookAddress !== null && webhookAddress.port === null && local) {
    await database.close();
    throw new Error("A local Paws takes webhooks only on PAWS_WEBHOOK_PORT. Set it too.");
  }
  // Why: Where services send webhooks. A local dashboard's own address is never one.
  const webhookOrigin = webhookAddress?.url ?? (local ? null : runtime.publicUrl);
  const hostWebhookOrigin =
    networkSetup.policy && !networkSetup.policy.permits("/webhooks/github") ? null : webhookOrigin;
  const githubSignIn = publicDashboard;
  const env = { ...runtime.env, host: publicDashboard || local ? runtime.env.host : LOOPBACK };
  const recordDbCall = observeDbCalls({ log: journal });
  const snapshotJobs = new Map<string, NonNullable<ReturnType<typeof createVmSnapshots>>>();
  const newVmRunner = createNewVmRunnerRelease({
    installed: installedRunnerVersion(),
    latest: () => latestRunnerRelease(),
  });
  const vmHost = createVmPluginHost({
    store: database.store,
    home: paths.home,
    publicUrl: runnerAddress?.enrollment?.url ?? runtime.publicUrl,
    serverCa: runnerCa,
    runnerRelease: newVmRunner,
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
  if (options?.guard && !pluginsOff) await beginPluginGuard(database.store, options.guard);
  const startedPlugins = await startInstalledPlugins({
    guard: options?.guard,
    store: database.store,
    folder: paths.tmpDir,
    off: pluginsOff,
    vmHost,
    networkHost: networks.host,
    githubPeople: githubSignIn || local,
    codeHost: options?.gitHub !== undefined,
    runsCodeHost: (plugin) => codeHostEngineOf(plugin) !== null,
    busy: (plugin) => store.run((q) => pluginAtWorkSteps(q, plugin, Date.now())),
  }).catch(async (error: unknown) => {
    await database.close().catch(() => undefined);
    throw error;
  });
  const { knownVm } = await import("./plugins");
  /* Invariant: Null when Paws has no code host. Everything that needs one says so. */
  const codeHostEngine =
    options?.gitHub ?? (startedPlugins.codeHost ? codeHostEngineOf(startedPlugins.codeHost) : null);
  const { imageVms, preparedVms, setupVms, ...installedPlugins } = takeInstalledVms(startedPlugins);
  const agents = liveAgents(installedPlugins, {
    own: options?.ownAgents,
    providers: options?.inferenceProviders,
    added: options?.agentProviders,
  });
  const { own: ownAgents, providers: inferenceProviders, find: agentProvider } = agents;
  const agentPrograms = {
    forWorkspace: () => ({
      resolve(id: string) {
        const found = agents.findAdded(id);
        if (!found) throw new Error("Unknown agent provider.");
        return found;
      },
    }),
  };
  const connectedApps = installedPlugins.connectedApps ?? [];
  const costExport = () => costExporter(installedPlugins);
  const monitoringPlugin = () => monitoringExporter(installedPlugins);
  const ownVmPlugins = [...imageVms, ...preparedVms, ...setupVms];
  const vmCatalogues = buildIssueVmProviders(installedPlugins.vmProviders, ownVmPlugins);
  const factsNow = () =>
    new Map(agents.list().map((entry) => [entry.definition.name, agentFacts(entry)] as const));
  let facts = factsNow();
  const trackers = [
    ...(options?.issueSources ?? []),
    ...installedPlugins.issueSources,
    ...(installedPlugins.repositoryTracker ? [installedPlugins.repositoryTracker] : []),
  ];
  const catalogued = ({ definition, label, endpoints = {}, helpers, key }: InferenceProvider) => ({
    helpers: key ? helpers : undefined,
    name: definition.name,
    label,
    endpoints,
  });
  const providersStore = postgresDb(
    database.store.orm,
    () => facts,
    vmCatalogues,
    createSignInFacts(agentProvider),
    (_workspaceId, assigned) =>
      (assigned ? agents.list() : agents.forNewWork())
        .map((provider) => ({
          id: provider.definition.name,
          label: provider.label,
          version: provider.definition.implementationVersion,
          ...providerProgramPin(provider),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    {
      defaultHelperProvider: DEFAULT_HELPER_PROVIDER,
      agent: (id) => agentProvider(id)?.inference,
      get providers() {
        return agents.providersForNewWork().map(catalogued);
      },
      get leaving() {
        const current = agents.providersForNewWork();
        return agents.providers.filter((entry) => !current.includes(entry)).map(catalogued);
      },
    },
    new Map(trackers.map(({ definition, label }) => [definition.name, label])),
    trackerSessionReader(trackers.map(({ definition }) => definition)),
    trackerWordsReader(trackers.map(({ definition }) => definition)),
    newIssuesReader({
      sources: new Set(
        trackers
          .filter((tracker) => tracker !== installedPlugins.repositoryTracker)
          .map(({ definition }) => definition.name),
      ),
      byRepository: installedPlugins.repositoryTracker?.definition.name ?? null,
    }),
  );
  const store = observeDb(providersStore, (ms, site) => {
    recordDuration("db.transaction", {}, ms);
    recordDbCall(ms, site);
  });
  const activeNetwork = await networks.activate(store, installedPlugins.networks ?? [], {
    enrollmentUrl: runnerAddress?.enrollment?.url ?? null,
    publicUrl: runtime.publicUrl,
  });
  const network = activeNetwork.plugin;
  const networkId = "network:" + activeNetwork.settings.network;
  const networkControl = network?.computer ? startup.networkControl : null;
  const runnerConfig = startup.runnerConfig ?? networkControl?.control ?? null;
  const runnerDispatch =
    startup.runnerDispatch ?? (networkControl && { root: networkControl.control.root });
  const placeOnRunner = runnerDispatch !== null;
  if (execution === "remote" && !placeOnRunner) {
    await database.close().catch(() => undefined);
    throw new Error(RUNNER_ADDRESS_MISSING);
  }
  const s3 = await Promise.try(() =>
    options?.runnerTranscriptObjects ? null : loadRunnerTranscriptS3(paths.home),
  ).catch(async (error: unknown) => {
    await database.close().catch(() => undefined);
    throw error;
  });
  await Promise.try(async () => {
    if (storageMode === "shared") await requireSharedObjects(paths.home, paths.secretsDir).check();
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
  const instance = await store.run((q) =>
    registerInstanceSteps(q, {
      role: runtime.role,
      host: hostname(),
      version: installedPawsVersion(),
      now: Date.now(),
      pid: process.pid,
    }),
  );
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
    const installationsNow = (): PluginInstallation[] => [
      ...(options?.pluginInstallations ?? []),
      ...agents.added.flatMap((provider) =>
        providerProgramPin(provider).program === null ? [] : [{ definition: provider.definition }],
      ),
      ...ownAgents.flatMap(({ definition }) => (runSettingsOf(definition) ? [{ definition }] : [])),
      ...(installedPlugins.extensions ?? []).map(({ definition }) => ({ definition })),
      ...(installedPlugins.ownExtensions ?? []).flatMap(({ extension: { definition } }) =>
        definition.settings ? [{ definition }] : [],
      ),
      ...(installedPlugins.languages ?? []).map(({ definition }) => ({ definition })),
      ...(installedPlugins.networks ?? []).map(({ definition }) => ({ definition })),
      ...installedPlugins.vmProviders.map(({ definition }) => ({ definition })),
      ...inferenceProviders.map(({ definition }) => ({ definition })),
      ...(installedPlugins.modelCatalogs ?? []).map(({ definition }) => ({ definition })),
      ...((githubSignIn || local) && issueTracker ? [{ definition: issueTracker.definition }] : []),
    ];
    // Invariant: Whoever holds this list sees the plugins that run now.
    const installations = installationsNow();
    let installed = pluginModule.createPluginRegistry(installations);
    return {
      ...registry,
      vms: ownVmPlugins,
      installed: () => installed,
      installations,
      refresh() {
        const next = installationsNow();
        installed = pluginModule.createPluginRegistry(next);
        installations.splice(0, installations.length, ...next);
      },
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
  runtime = loadRuntime(envSource);
  let refreshTelemetry: (() => Promise<void>) | undefined;
  const settingsTimer = setInterval(() => {
    void savedSettings
      .refresh()
      .catch((error: unknown) => journalCaught(error, "index.startPaws.refreshSettings", null));
    void refreshTelemetry?.().catch((error: unknown) =>
      journalCaught(error, "index.startPaws.refreshTelemetry", null),
    );
    // Why: Another process of this Paws may have installed or removed a plugin.
    void installedPlugins
      .sync()
      .catch((error: unknown) => journalCaught(error, "index.startPaws.syncPlugins", null));
  }, SETTINGS_REFRESH_MS);
  settingsTimer.unref?.();
  let repositorySweep: ReturnType<typeof setInterval> | undefined;
  const releaseSettings = () => {
    clearInterval(settingsTimer);
    clearInterval(repositorySweep);
    savedSettings.release();
  };
  const appActivation = createWorkspaceGitHubActivation(store, runtime.env.home);
  const hostContext = createCodeHostContext({
    db: store,
    home: runtime.env.home,
  });
  const resolveApp = (repository: string) => appActivation.resolve(repository);
  const usableVmProviders = (workspaceId: string) =>
    store.run((q) => usableProvidersSteps(q, { workspaceId, providers: issueVmProviders() }));
  const gitHub = codeHostEngine?.connect({ resolve: resolveApp, host: codeHostRuntime }) ?? null;
  const setupPages =
    codeHostEngine &&
    createGitHubSetupPages({
      store,
      home: runtime.env.home,
      github: codeHostEngine.setup(),
      host: () => codeHost,
      repositories: (connection, call) =>
        codeHost!.host(hostContext, connection).repositories(call),
      workspace: async () => {
        if (!workspace) throw new Error("Paws has no workspace to connect.");
        return workspace.access;
      },
      vmProviders: usableVmProviders,
      ...(webhookAddress !== null || local || networkSetup.policy
        ? { webhookOrigin: hostWebhookOrigin }
        : {}),
    });
  const codeHost = activeCodeHost(
    codeHostEngine ? [codeHostEngine.plugin({ setup: setupPages?.connect })] : [],
  );
  await startHostAddresses(store, codeHost);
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
  const connected = () => {
    if (!gitHub) throw new Error(NO_CODE_HOST);
    return gitHub;
  };
  const githubAppClient = () => {
    try {
      const app = loadGitHubAppCredentials(paths.home);
      if (!app) return undefined;
      const { clientId, clientSecret } = app;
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
    vmProviders: usableVmProviders,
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
      agentRead: gitHub?.access.agentRead,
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
  const issueVmRepositoryFile = createRepositoryVmReader(
    repositoryReader,
    (error) => journalCaught(error, "index.issueVmRepositoryFile", null),
    undefined,
    () => orchestrator?.requestExecution(),
  );
  useGitReader(repositoryReader);
  if (components.worker) {
    await recoverOnStartup(store, Date.now(), { role: runtime.role, instanceId: instance.id });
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
          const repository = hostedRepository(owner, repo);
          if (!repository) throw new Error(`${codeHost.label} gave no address for ${found.id}.`);
          return { ...repository, defaultBranch: found.defaultBranch, private: found.private };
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
  periodic.push(
    {
      ...{ queue: WORKFLOWS_READ_JOB, everyMs: WORKFLOWS_READ_EVERY_MS, atStartup: true },
      run: () => workflows.read(),
    },
    { queue: "workflows.schedule", everyMs: 60_000, run: () => workflows.tick() },
    { queue: "workflows.repair", everyMs: 60_000, run: () => workflows.repair() },
  );
  const probeCollection = createProbeCollection({
    store,
    plugin: () => extensions.suggestions,
    clientId: async () => (await workspace?.access)?.clientId() ?? "",
    pawsRoot: paths.home,
    secretsDir: paths.secretsDir,
    locate: (name) => {
      if (isLocalRepository(name))
        return {
          repository: { owner: name, repo: "", remoteUrl: "" },
          local: { path: mirrorPath(paths.home, name, ""), ref: "refs/heads/main" },
        };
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
        await languageSupport.refresh(AbortSignal.any([signal, abort.signal]));
      },
    });
  const pluginPackages = createPluginPackages({
    store,
    shutdown: abort.signal,
    registry: createNpmRegistry(),
    savedVmKeys: () => savedVmProviderKeys(paths.home),
    running: (name) =>
      installedPlugins.starts.get(name)?.some(({ problem }) => problem === null) ?? false,
    usedExporters: async () => {
      const used = [];
      const exporter = costExport();
      if (
        (exporter?.definition.name ?? "parquet") === "parquet" &&
        (await costExportEnabled(store, exporter))
      )
        used.push("parquet");
      for (const kind of await store.run(usedAlertDestinationsSteps)) used.push(`alert-${kind}`);
      return used;
    },
  });
  const languageSupport = createLanguageSupport({
    store,
    packages: pluginPackages,
    installed: installedPlugins,
    read: languageRepositoryReader(repositoryAccess, repositoryHost),
  });
  for (const { detail } of movedPluginChecks(await pluginPackages.moved())) journal(detail);
  const webhooks = runtime.webhooks;
  let workspace: ReturnType<typeof startWorkspaceAccess> | undefined;
  const pullRequestsAsMember = (workspaceId: string, userId: string) =>
    opensPullRequestsAsMember(store, codeHost, workspaceId, userId);
  if (githubSignIn) {
    try {
      const secretsDir = paths.secretsDir;
      const claimed = () => anyWorkspace(store);
      if (components.web && !(await claimed())) {
        await setupToken(secretsDir);
        console.log('Paws is ready for its first admin. Run "paws setup-link" for the setup link.');
      }
      workspace = startWorkspaceAccess({
        codeHostMissing: codeHost === null,
        codeHost: codeHostGuide(codeHost),
        pullRequestsAsMember,
        store,
        publicUrl: runtime.publicUrl!,
        clientId: "",
        secretsDir,
        githubAttributionClient: githubAppClient,
        setup: {
          configure: (fields) => sealGitHubAppFields(paths.home, fields),
          verify: codeHostEngine
            ? async (fields, signal) => {
                const app = await codeHostEngine
                  .setup()
                  .registration(
                    { appId: fields.appId, privateKeyPem: fields.privateKeyPem },
                    signal,
                  );
                return app.appId === fields.appId && app.clientId === fields.clientId;
              }
            : undefined,
          token: async () => ((await claimed()) ? null : await setupToken(secretsDir)),
          forget: () => forgetSetupToken(secretsDir),
        },
        onMemberRevoked: async () => {
          await runnerReady;
          await runnerHttp?.endRevokedRequests();
        },
        interruptItem: async (itemId) => {
          await orchestrator?.interruptItem(itemId);
        },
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
      codeHostMissing: codeHost === null,
      codeHost: codeHostGuide(codeHost),
      pullRequestsAsMember,
      githubAttributionClient: githubAppClient,
      store,
      secretsDir: paths.secretsDir,
      interruptItem: async (itemId) => {
        await orchestrator?.interruptItem(itemId);
      },
    });
  }
  const commitCredit = (member: Awaited<ReturnType<typeof delegatorCommitCredit>>) =>
    member && { login: member.login, name: member.name, email: member.email };
  const commitPolicyForItem = async (
    item: WorkItemRecord,
    chosen?: RepositoryBinding | null,
  ): Promise<GitCommitPolicy> => {
    const selected =
      chosen === undefined
        ? await store.run((q) => getWorkItemRepositorySteps(q, item.id))
        : chosen;
    if (!selected) throw new Error("Attribution repository is missing");
    const repository = repositoryIdOf(selected);
    const bot = readyValue(await repositoryAccess.bot(repository));
    const policy = options?.commitPolicyForItem
      ? await options.commitPolicyForItem(item)
      : {
          bot,
          credit: commitCredit(await delegatorCommitCredit(store, item.id)),
          ...(await commitSession(item.id, () => readRepositoryConfig(repository))),
        };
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
    exporter: monitoringPlugin(),
  });
  refreshTelemetry = async () => {
    const monitoring = monitoringPlugin();
    telemetry.use(monitoring);
    if (monitoring)
      await telemetry.refresh(store, () =>
        readInstallationPlugin(store, paths.secretsDir, monitoring.definition),
      );
  };
  await refreshTelemetry?.().catch((error: unknown) =>
    journalCaught(error, "index.startPaws.telemetry", null),
  );
  const stopTelemetry = () => {
    refreshTelemetry = undefined;
    return telemetry.shutdown();
  };
  const stopTransitionLogs = onCommittedTransition(itemTransitionLogs(telemetry));
  let latestRunner = { at: 0, version: Promise.resolve<string | null>(null) };
  const latestRunnerVersion = () => {
    if (Date.now() - latestRunner.at > 15 * 60_000)
      latestRunner = { at: Date.now(), version: latestRunnerRelease() };
    return latestRunner.version;
  };
  const publicCatalog = createSharedCatalog(
    () => activeCatalog(store, installedPlugins, pluginPackages),
    { shutdown: abort.signal },
  );
  const runnerModels = createRunnerModelCatalog({
    store,
    publicCatalog,
    agents: agents.list,
  });
  const runnerServiceOptions = (root: string): RunnerServiceOptions => ({
    renewSignIn: (id: string) => agentAuth.renew(id),
    settleTurnSteps: (q, ended) => placement.finishedSteps(q, ended),
    providerPilot: {
      ...agentPrograms,
      credentials: { refresh: (id: string) => agentAuth.refresh(id) },
    },
    db: store,
    agents: ownAgents,
    discoverModels: false,
    modelCatalog: runnerModels,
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
      publicUrl: runnerAddress === null ? null : runtime.publicUrl,
      enrollment: runnerConfig.enrollment && {
        url: runnerConfig.enrollment.url,
        listener: { ...runnerConfig.enrollment, tls: enrollmentTls ?? null },
      },
      serverCa: runnerCa,
      storageReports: (request, runnerId) => storageUsage.fetch(request, runnerId),
      issueVms: (request, runnerId) => handleVmHostRunnerRequest(request, runnerId, store),
      observeRequest: (labels, ms) => recordDuration("http.request", labels, ms),
    });
    runnerHttp = coordinator.http;
    return coordinator;
  };
  const networkAddress =
    networkControl && network?.computer
      ? createNetworkAddress({
          label: networkLabel(network.definition.name),
          computer: network.computer.bind(network),
          port: networkControl.port,
          async listen(address) {
            await runnerReady;
            return runnerHttp!.openNetworkListener(address);
          },
          onReady: () => store.run(releaseNetworkIssueVmHoldsSteps),
          ...options?.networkAddress,
        })
      : null;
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
  // Why: An admin restarts Paws after a change to the network, so what stopped the VMs before may be gone.
  await store.run(releaseNetworkIssueVmHoldsSteps);
  void networkAddress?.refresh();
  if (runnerDispatch !== null)
    void runnerReady.catch((caughtError1) => {
      journalCaught(caughtError1, "index.startPaws", null);
      return undefined;
    });
  const doctorCache = createPluginCheckCache();
  const PLUGIN_CHECK_MS = 10_000;
  const vmProviderChecks = createVmProviderChecks({
    networkRevision: networks.revision,
    db: store,
    home: paths.home,
    checks: {
      ...vmPluginKeyChecks(
        paths.home,
        [...imageVms, ...preparedVms],
        [...setupVms.filter(({ setup }) => setup.ready), ...installedPlugins.vmProviders],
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
  for (const plugin of [...preparedVms, ...installedVms]) {
    const id = plugin.definition.name;
    const job = createVmSnapshots({
      startupSettings: startupPlugins,
      store,
      plugin,
      bootstrap: () => issueVmBootstrap(id),
      agents: () => {
        return agentRequestFile(agents.forNewWork());
      },
      readToken: () => readVmProviderToken(paths.home, id),
      enabled: () => issueVmProviders().includes(id),
      controlPlaneUrl: () =>
        runtime.publicUrl ?? runnerAddress?.enrollment?.url ?? networkAddress?.state().url ?? null,
      checkNetwork: () => checkIssueVmNetwork(id),
    });
    if (job && !snapshotJobs.has(id)) snapshotJobs.set(id, job);
  }
  const issueVmDrivers = createIssueVmDrivers(store, options?.issueVmDrivers, {
    ...ownVms({ imageVms, preparedVms }),
    readToken: (provider) => readVmProviderToken(paths.home, provider),
    bootstrap: (provider) => issueVmBootstrap(provider),
    checkNetwork: (provider) => checkIssueVmNetwork(provider),
    installed: {
      providers: installedVms,
      startupSettings: startupPlugins,
      bootstrap: (plugin) => issueVmBootstrap(plugin.definition.name),
      runnerVersion: newVmRunner.current()?.version,
    },
    setupVms,
    preparedSnapshots: (id) => snapshotJobs.get(id)?.prepared,
    forgetNetworkMachine: network?.forgetMachine
      ? (vmId, provider) =>
          network.forgetMachine!({ vmId, provider, name: "paws-iv-" + vmId.toLowerCase() })
      : undefined,
  });
  const issueVmProviders = () =>
    options?.issueVmDrivers
      ? (Object.keys(issueVmDrivers) as IssueVmProvider[])
      : [
          ...enabledIssueVmProviders(issueVmDrivers, paths.home),
          ...setupVms.filter((vm) => vm.canPlace()).map(({ definition }) => definition.name),
        ];
  const issueVmSource: IssueVmBootstrapSource = {
    network,
    direct: activeNetwork.settings.direct,
    previewTag: async (name) => {
      const id = /^paws-(?:iv-|vm-)?([a-z0-9]{26})$/.exec(name)?.[1];
      if (!id) return null;
      const repository = await store.run(function* (q) {
        const vm = yield* issueVmByIdSteps(q, id.toUpperCase());
        return vm?.itemId ? yield* getWorkItemRepositorySteps(q, vm.itemId) : null;
      });
      if (!repository) return null;
      const file = await readRepositoryConfig(repositoryIdOf(repository));
      return file.preview ? (envSource.PAWS_PREVIEW_VM_TAG ?? "tag:paws-vm") : null;
    },
    providers: [
      ...[...imageVms, ...preparedVms, ...installedVms].flatMap(({ definition, adapter }) =>
        typeof adapter.exec === "function"
          ? [{ id: definition.name, execVm: adapter.exec.bind(adapter) }]
          : [],
      ),
    ],
    guardBootstrap: guardVmBootstrap([...ownVmPlugins, ...installedVms]),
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
    serverCa: runnerCa,
    runnerRelease: () => newVmRunner.resolve(),
    ...(networkAddress ? { networkAddress: networkAddress.state } : {}),
    // Why: A listener only for the network doesn't open PAWS_PUBLIC_URL to runners.
    runnerControl: async () => {
      await runnerReady;
      return startup.runnerConfig === null
        ? Boolean(startup.runnerDispatch?.root)
        : runnerHttp !== undefined;
    },
  };
  const issueVmBootstrap = createIssueVmBootstrap(issueVmSource);
  const checkIssueVmNetwork = createIssueVmNetworkCheck({
    store,
    source: issueVmSource,
    direct: activeNetwork.settings.direct,
    refresh: networkAddress?.refresh,
    checks: vmProviderChecks,
  });
  const placement = createRunnerPlacement({
    store,
    canCreateIssueVmSteps: (q, input) =>
      canCreateIssueVmSteps(q, { ...input, providers: issueVmProviders() }),
  });
  const placementBrowser = createRunnerPlacementBrowser({ store });
  const agentAuth = createAgentAuth({
    store,
    secretsDir: paths.secretsDir,
    providers: ownAgents,
    plugins: agents.findAdded,
  });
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
    run: () => recheckWorkspaceKeys(providerKeys),
  });
  const providerKeys = {
    store,
    secretsDir: paths.secretsDir,
    inferenceProviders,
    agents: agents.list,
  };
  await shareProviderKeys(providerKeys);
  const accountManagement = createAccountManagement({
    store,
    agentAuth,
    secretsDir: paths.secretsDir,
    providers: ownAgents,
    plugins: agents.findAdded,
    agents: agents.list,
    inferenceProviders,
    canRunWork: ({ workspaceId, userId }) =>
      store.run((q) =>
        canCreateIssueVmSteps(q, {
          workspaceId,
          memberUserId: userId,
          providers: issueVmProviders(),
          at: Date.now(),
        }),
      ),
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
  const itemCommits = (repository: { owner: string; repo: string }) =>
    isLocalRepository(repository.owner)
      ? localRepositories.commits(repositoryIdOf(repository))
      : connected().commits(repository);
  const remote = placeOnRunner
    ? runnerReady.then((coordinator) => {
        if (!coordinator?.transcripts) throw new Error("Remote transcript storage is unavailable.");
        return {
          coordinator,
          agents: createRemoteAgentRunner({
            local,
            store,
            ...coordinator,
            fetchCandidate: fetchRunnerCandidate,
            checkpointBot: commitBot,
            storedCandidates: itemCommits,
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
  const remoteExecution: OrchestratorOptions["remoteExecution"] = remote
    ? {
        dispatchOnAssignment: true,
        cancelItem: async (itemId) => {
          const backend = await remote;
          await backend.agents.cancelItem(itemId);
        },
        commandsGone: (q, itemId, since) => remoteCommandsGoneSteps(q, itemId, since),
        readCommand: async (at) => readRunnerCommand(store, (await remote).coordinator, at),
        refusedTool: async (review) =>
          readRefusedTool(store, (await remote).coordinator.work, review),
        publishCommit: (input) => publishCheckedCommit({ store, commits: itemCommits }, input),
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
    await networkAddress?.stop();
  }
  type StopGroups = Parameters<typeof stopPawsComponents>[0]["groups"];
  const issueVmSweep = createIssueVmSweep(store, {
    drivers: issueVmDrivers,
    canPlace: (provider) =>
      setupVms.find(({ definition }) => definition.name === provider)?.canPlace(),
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
  const ready = Promise.all([workspace?.access, runnerReady, remote]).then(() => {
    if (runnerStopping) throw new PawsShutdown();
  });
  void ready.catch((caughtError6) => {
    journalCaught(
      caughtError6,
      "index.startPaws.ready",
      null,
      runnerStopping && caughtError6 instanceof PawsShutdown
        ? "shutdown interrupted startup"
        : undefined,
    );
  });
  let jobLoop: JobLoop | null = null;
  const releases = gitHub?.releases(repositoryBinding) ?? (async () => null);
  const outsideStatuses = createOutsideStatuses({
    words: ownWords,
    codeHost: codeHost?.label ?? null,
  });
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
    issueStarts,
    newIssuePlaces,
    sourceRepositorySuggestions,
    linearSource,
  } = await createSourceWiring({
    store,
    paths,
    // Why: A webhook address is of no use while the sources only poll, so it turns their webhooks on.
    env:
      networkSetup.policy && !networkSetup.policy.tracker
        ? { ...envSource, PAWS_WEBHOOKS: "0" }
        : webhookAddress === null
          ? envSource
          : { PAWS_WEBHOOKS: "1", ...envSource },
    publicUrl: runtime.publicUrl,
    webhookUrl: webhookAddress?.url ?? null,
    ...(local
      ? {
          local: {
            webhookUrl: webhookAddress?.url ?? null,
            dashboardUrl: () =>
              `${server.protocol}://127.0.0.1:${components.web ? server.port : env.port}`,
          },
        }
      : {}),
    runsJobs: roleRunsJobs(runtime.role),
    activityDetail,
    statuses: outsideStatuses,
    acts: sessionPageActs({
      db: store,
      send: () => (orchestrator ? (input) => orchestrator!.sendFromPaws(input) : null),
      submit: () => (orchestrator ? (input) => orchestrator!.answerFromPaws(input) : null),
      stop: () => executionControls?.stopAs ?? null,
    }),
    closeIssue,
    releases,
    deployed,
    issueProviders: options?.issueProviders,
    issueSources: options?.issueSources,
    installedIssueSources: installedPlugins.issueSources,
    repositoryTracker: issueTracker,
    linearWebhooks: true,
  });
  const pageOf = (itemId: string) =>
    runtime.publicUrl && `${runtime.publicUrl.replace(/\/+$/, "")}${dashboardIssuePath(itemId)}`;
  const extensions = createExtensions(
    store,
    paths.secretsDir,
    installedPlugins.extensions ?? [],
    () => installedPlugins.ownExtensions ?? [],
    createPluginIssues({
      store,
      provider: issueIntake.provider,
      workUrl: pageOf,
    }),
    abort.signal,
    (owner, trigger, event) => workflows.start(owner, trigger, event),
    { statuses: outsideStatuses, read: readRepositoryConfig, link: pageOf },
  );
  const repositoryPath = (name: string) => {
    const [owner, repo] = name.split("/");
    return mirrorPath(paths.home, owner ?? "", repo ?? "");
  };
  const vmSourceOf = (name: string) => ({
    name,
    read: () => issueVmRepositoryFile(repositoryPath(name)),
    testNeed: () => issueVmRepositoryFile.testNeed(repositoryPath(name)),
  });
  const ownVmSizes = () =>
    Object.fromEntries(
      setupVms.flatMap(({ definition, setup }) =>
        setup.size ? [[definition.name, setup.size]] : [],
      ),
    );
  const workflows = createWorkflows({
    store,
    clock: systemClock,
    own: extensions.own,
    readFolder: (name) =>
      trustedMainFolder(repositoryPath(name), WORKFLOWS_FOLDER, repositoryReader),
    helper: {
      host: { store, secretsDir: paths.secretsDir },
      tools: extensions.forHelper,
      openReader: () => ({ reader: repositoryReader, pathOf: repositoryPath }),
    },
    sourceOf: (name) => {
      const repository = repositoryBinding(name);
      return repository && { access: repositoryAccess, repository: repositoryIdOf(repository) };
    },
    readMerge: async (itemId) => (orchestrator ? orchestrator.readMerge(itemId) : null),
    machines: {
      async repository(name) {
        if (!(await runnerReady)) throw new Refused("This Paws can't reach any runner.");
        const { agents: named, error, mainCommit } = await readRepositoryConfig(name);
        if (!mainCommit) throw new Error(error ?? `Paws couldn't read ${name}.`);
        const profile = named?.implementer;
        if (!profile)
          throw new Refused(error ?? `${REPOSITORY_CONFIG_PATH} of ${name} names no implementer.`);
        const files = await trustedRootFilesAt(repositoryPath(name), mainCommit, RUNTIME_FILES);
        if (!files.ok) throw new Error(files.message);
        return { profile, commit: mainCommit, runtimes: parseRuntimeFiles(files.files).runtimes };
      },
      stepSteps: (q, job) =>
        lookOnIssueVmSteps(
          q,
          {
            ...job,
            repository: vmSourceOf(job.look.repository),
            providers: issueVmProviders(),
            ownSizes: ownVmSizes(),
            now: systemClock.now(),
          },
          runner!.helpers,
        ),
    },
  });
  const forWorkspace = (id: string, stopped: readonly PluginInstallation[] = []) =>
    pluginSettings(store, async () => id, {
      installations: [...vmPlugins.installations, ...stopped],
      saving: issueSources.savingSteps,
    });
  const githubIssues =
    (githubSignIn || local) && codeHostEngine && issueTracker
      ? createGitHubIssueRoutes(
          store,
          issueIntake,
          githubIssueCredentials(store, paths.home, resolveApp),
          codeHostEngine.issues(),
          issueTracker,
          networkSetup.verifyHostDelivery,
        )
      : undefined;
  await githubIssues?.start();
  const readWorkflowsNow = async () => {
    const id = await enqueueJobOnce(store, {
      ...{ queue: WORKFLOWS_READ_JOB, jobKey: WORKFLOWS_READ_JOB },
      ...{ recurringEveryMs: WORKFLOWS_READ_EVERY_MS, now: Date.now() },
    });
    await store.run((q) => runPendingJobNowSteps(q, id, Date.now()));
  };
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
                    issues: (body, request) => githubIssues.receive(body, request),
                  }
                : {}),
              checks: async (id, event) => {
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
              accept: async (delivery) => {
                const accepted = await acceptCodeHostDelivery(
                  store,
                  delivery,
                  Date.now(),
                  commentFilter,
                  (itemId, body) =>
                    orchestrator ? orchestrator.followUpRunningAgent(itemId, body) : false,
                );
                const moved = mainCommitRepository(delivery);
                if (moved && (await workflows.readsFrom(moved))) await readWorkflowsNow();
                return accepted;
              },
            },
          },
        }
      : {}),
    eventWebhook: extensions.webhook,
    issueIntake: intakeWebhooks,
    webhooks: () => webhooks || gitHubWebhookSecret(paths.home) !== null,
  };
  const stagesNow = () => [
    ...verifyRegistrations(
      BUILTIN_VERIFY_STAGES,
      options?.verifyStages ?? [],
      installedPlugins.stages,
    ),
  ];
  // Invariant: Whoever holds these lists sees the plugins that run now.
  const verifyStages = stagesNow();
  const runPluginsNow = () => {
    const allowed = new Set(
      agents
        .list()
        .flatMap(({ signIns }) =>
          signIns.flatMap((method) =>
            method.kind === "browser" && method.neededSetting ? [method.provider] : [],
          ),
        ),
    );
    return vmPlugins.installations.filter(
      ({ definition }) =>
        runSettingsOf(definition) &&
        !["network", "agent-tool", "secrets-provider"].includes(definition.kind) &&
        (definition.kind !== "inference-provider" || allowed.has(definition.name)),
    );
  };
  const runPlugins = runPluginsNow();
  installedPlugins.onChange(() => {
    agents.refresh();
    facts = factsNow();
    vmPlugins.refresh();
    runPlugins.splice(0, runPlugins.length, ...runPluginsNow());
    verifyStages.splice(0, verifyStages.length, ...stagesNow());
    extensions.refresh();
    doctorCache.forget();
  });
  installedPlugins.onChange(() => shareProviderKeys(providerKeys));
  installedPlugins.onChange(() => workflows.pluginsChanged());
  installedPlugins.onChange(() => refreshTelemetry?.());
  let currentCatalog = installedPlugins.modelCatalogs?.[0];
  installedPlugins.onChange(async () => {
    await refreshModelPricesSoon(store);
    const next = installedPlugins.modelCatalogs?.[0];
    if (currentCatalog === next) return;
    currentCatalog = next;
    if (next && runnerDispatch !== null && roleRunsJobs(runtime.role)) {
      const queue = "runner.models.defaults";
      const id = await enqueueJobOnce(store, {
        queue,
        jobKey: queue,
        recurringEveryMs: 24 * 60 * 60_000,
        now: Date.now(),
      });
      await store.run((q) => runPendingJobNowSteps(q, id, Date.now()));
    }
  });
  const whyStageMissing = async (id: string) =>
    missingStage(installedPlugins, await store.run(pluginPackagesSteps), id);
  const whyStageOff = async (id: string, workspaceId: string) =>
    (await store.run((q) => workspacePluginSwitchesSteps(q, workspaceId))).off.includes(
      `extension:${id}`,
    )
      ? STAGE_OFF
      : undefined;
  let server: TlsServer;
  let webhookServer: WebhookServer | null = null;
  try {
    server = startServer({
      signedInRequests: extensions.signedIn,
      ...(linearPath ? { linearPath } : {}),
      issueSources,
      healthOnly: !components.web,
      ...(issueVmDebugScope
        ? {
            issueVmDebug: createIssueVmDebug({
              scope: issueVmDebugScope,
              installs: issueSources.activeIn,
              store,
            }),
          }
        : {}),
      connectedApp: connectedAppRoutes(store, connectedApps, envSource, paths.secretsDir),
      receiverHints: () => connectedApps.flatMap(({ app }) => app.setup?.webhook ?? []),
      role: runtime.role,
      storageUsage,
      deployLag,
      costs: createCostsHandler(store),
      repositoryChecks: createRepositoryChecksHandler({
        store,
        mirror: (name) => {
          const [owner, repo = ""] = name.split("/", 2);
          return mirrorPath(paths.home, owner ?? "", repo);
        },
        readConfig: readRepositoryConfig,
        plugin: async (check, workspaceId) => {
          const start = [...installedPlugins.starts.values()]
            .flat()
            .find((entry) => entry.kind === "extension" && entry.pluginId === check.stage.id);
          return {
            ...(await verifyStageInfo(verifyStages, check, {
              missing: whyStageMissing,
              off: (id) => whyStageOff(id, workspaceId),
            })),
            ...(start && start.problem === null ? { version: start.version } : {}),
          };
        },
      }),
      issueVmProviders,
      networkSetup: (request, workspaceId, personal) =>
        networkSetup.handler(request, workspaceId, personal, networkAddress?.state().url ?? null),
      pluginSetup: async () => {
        const stored = await pluginPackages.list();
        return {
          codeHost: codeHost ? "ready" : pluginSetup(installedPlugins, stored, "code-host"),
          agent: pluginSetup(
            { ...installedPlugins, agentProviders: agents.list() },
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
        /* Why: Work goes on without a plugin that isn't set up, so an admin has to see it here. */
        const notSetUpRow = async (workspaceId: string, id: string) => {
          if (!/^(extension|agent-provider):/.test(id)) return [];
          const installation = vmPlugins.installations.find(
            ({ definition }) => pluginIdOf(definition) === id,
          );
          if (!installation || !runSettingsOf(installation.definition)) return [];
          const { values, secrets } = await store.run((q) =>
            pluginSetUpSteps(q, workspaceId, installation),
          );
          // Why: An extension can have a secret that isn't always needed. An agent needs each of its own.
          const enough = id.startsWith("extension:")
            ? Math.min(1, secrets.declared)
            : secrets.declared;
          const complete = values && secrets.saved >= enough;
          return complete ? [] : pluginHealthRows(id, { state: "limited", facts: [] });
        };
        /* Why: The checks of plugins that bring their own (agent tools, secrets, event sources),
         * the exporters' last results and the agents' accounts, for this workspace.
         */
        const doctorPluginRows = async (
          workspaceId: string | null,
          fresh: boolean,
          plugins: readonly InstalledPlugin[],
          off: ReadonlySet<string>,
          checkedAt: Map<string, number>,
        ): Promise<DoctorCheck[]> => {
          if (workspaceId === null) return [];
          const running = plugins.filter(
            (plugin) => plugin.problem === null && !off.has(`${plugin.kind}:${plugin.pluginId}`),
          );
          const runs = new Map([...extensions.checks, ...(options?.pluginChecks ?? [])]);
          const own = await Promise.all(
            running.map(async (plugin) => {
              const id = `${plugin.kind}:${plugin.pluginId}`;
              const run = runs.get(id);
              if (!run) return await notSetUpRow(workspaceId, id);
              try {
                const { value, at } = await doctorCache.read(
                  `plugin:${workspaceId}:${id}`,
                  fresh,
                  () => run(workspaceId, AbortSignal.timeout(PLUGIN_CHECK_MS), new Map()),
                );
                checkedAt.set(id, at);
                return pluginHealthRows(id, value);
              } catch (error) {
                journalCaught(error, "index.doctor.pluginCheck", null);
                return [
                  {
                    name: `${plugin.pluginId}-check`,
                    label: "Setup check",
                    owner: id,
                    ok: true,
                    warn: true,
                    detail: "the plugin's check didn't finish",
                  },
                ];
              }
            }),
          );
          const rows: DoctorCheck[] = own.flat();
          const monitoring = monitoringPlugin();
          if (monitoring) {
            const status = telemetry.status();
            rows.push(
              ...telemetryRows(`exporter:${monitoring.definition.name}`, {
                enabled: telemetry.settings().enabled,
                error: status.error,
                signals: [status.metrics, status.logs, status.traces],
              }),
            );
          }
          const exporter = costExport();
          if (exporter) {
            const last = await store.run((q) => lastScheduledCostExportSteps(q, workspaceId));
            rows.push(
              ...costExportRows(`exporter:${exporter.definition.name}`, {
                enabled: await costExportOn(store, exporter, workspaceId),
                storage: s3 !== null,
                last: last ?? null,
              }),
            );
          }
          try {
            rows.push(
              ...(await agentAccountChecks({
                store,
                secretsDir: paths.secretsDir,
                workspaceId,
                now: Date.now(),
                agents: running
                  .filter((plugin) => plugin.kind === "agent-provider")
                  .map((plugin) => {
                    const provider = agentProvider(plugin.pluginId) ?? null;
                    return {
                      id: plugin.pluginId,
                      label: provider?.label ?? plugin.label,
                      provider,
                    };
                  }),
              })),
            );
          } catch (error) {
            journalCaught(error, "index.doctor.agentAccounts", null);
          }
          return rows;
        };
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
            name: row.id,
            label: row.label,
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
        const storedPlugins = await pluginPackages.list();
        const keyChecks = [
          ...workspaceKeyAlerts(failedKeys).map(({ title, detail }) => ({
            name: title,
            ok: false,
            detail,
          })),
          ...(await appChecks(store, connectedApps, envSource)),
          ...(await vmAllocationChecks(
            store,
            Object.keys(issueVmDrivers),
            scope?.workspaceId ?? undefined,
          )),
          ...movedChecks,
          ...pluginsOffChecks(installedPlugins, storedPlugins),
          ...stuckStopChecks(
            await store.run((q) => stuckStopsSteps(q, Date.now())),
            (name) =>
              storedPlugins.findLast(({ manifest }) => manifest.package === name)?.manifest.label ??
              name,
          ),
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
        const ownChecks = await doctorPluginRows(workspaceId, fresh, plugins, off, checkedAt);
        const codeHostEvents = (installedPlugins.ownExtensions ?? [])
          .filter(({ extension }) => extension.on?.["branch.checked"])
          .map(({ extension }) => pluginIdOf(extension.definition));
        const grouped = (rows: readonly DoctorCheck[]) =>
          groupPluginChecks({ rows: [...rows, ...ownChecks], plugins, off, checkedAt });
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
                  ...codeHostEvents.flatMap((owner) =>
                    codeHostEventRows(owner, {
                      codeHost: probe.facts.codeHost?.label ?? null,
                      delivery: probe.facts.githubDelivery ?? null,
                    }),
                  ),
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
          ...vmPlugins
            .installed()
            .list()
            .filter(({ name }) => !knownVm(name)),
        ]) {
          if (kind !== "vm-provider") continue;
          const builtin = vmPlugins.resolveInstalled(kind, id);
          const definition = builtin ?? vmPlugins.installed().resolveInstalled(kind, id);
          const vm = definition?.vm;
          const plugin = installedVms.find((p) => p.definition.name === id);
          if (!definition || !vmKeyOf(definition)) continue;
          const label = vm?.label ?? id;
          const own = setupVms.find((entry) => entry.definition.name === id);
          if (own) {
            const { setup } = own;
            entries.push({
              id,
              label,
              canPlace: own.canPlace(),
              set: setup.ready && vmHost(id).setup?.keyReadable() === true,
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
          });
        }
        return entries;
      },
      alertAdapter: installedPlugins.alertAdapter,
      probeCollection: (request, context) =>
        handleProbeCollectionRequest(request, { ...context, collection: probeCollection }),
      server: options?.server,
      riskApproval: async (itemId) => orchestrator?.riskDisplay(itemId) ?? null,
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
      installedAgents: agents.forNewWork,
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
            runnerApi: (request: Request, timeout: (seconds: number) => void) =>
              runnerHttp
                ? runnerHttp.api(request, timeout)
                : Promise.resolve(new Response(null, { status: 503 })),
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
      linearWebhookReady: async () => (await linearSource?.webhookReady?.()) ?? false,
      ...networkSetup.watch(webhookReceivers, "dashboard"),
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
      trackerAlerts: issueSources.alerts,
      runSights: createRunSights({ contextOf: workflows.contextOf, codeHost: codeHost?.label }),
      checkActivity: {
        openEvent: async (row) => (await runnerReady)?.work.openEvent(row),
        reviewerPlacement: (itemId, profile, now) =>
          store.run((q) =>
            itemRunnerVerdictsSteps(q, store, { itemId, ...profile, now }, { restoreForRun }),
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
          freshIssue: issueIntake.freshIssue,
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
      pluginPages: createPluginPageRoute({
        ...{ store, extensions: extensions.own, starts: () => installedPlugins.starts },
      }),
      workflows: createWorkflowsRoute({
        ...{ store, clock: systemClock, own: extensions.own },
        ...{ contextOf: workflows.contextOf, readNow: readWorkflowsNow, codeHost: codeHost?.label },
      }),
      issueStarts,
      newIssuePlace: (request, principal) =>
        handleNewIssuePlace(request, { store, places: newIssuePlaces, principal }),
      lostIssue: lostIssueAnswer({
        store,
        places: newIssuePlaces,
        provider: issueIntake.provider,
        read: issueIntake.newIssue,
      }),
      agentSettings: {
        pluginPackages: (request, context) =>
          handlePluginPackages(request, {
            ...context,
            store,
            packages: pluginPackages,
            languageStatus: languageSupport.status,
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
          packages: async () => shownPlugins(installedPlugins, await pluginPackages.list()),
          vms: vmPlugins.vms,
          networks: installedPlugins.networks,
          inferenceProviders,
          forWorkspace,
          repositoryRows: new Map([
            ["issue-provider:github-issues", githubIssues?.rows ?? stoppedGitHubIssues],
          ]),
          get probeProvider() {
            const plugin = extensions.suggestions;
            return plugin ? "agent-tool:" + plugin.definition.name : undefined;
          },
          get servers() {
            return extensions.withServers;
          },
          get inspectRepository() {
            if (!installedPlugins.extensions?.length && !installedPlugins.ownExtensions?.length)
              return;
            return async (workspaceId: string, repository: string) =>
              extensions.inspectRepository(
                workspaceId,
                repository,
                await readRepositoryConfig(repository),
              );
          },
          get checks() {
            return new Map<string, import("./settings").PluginCheckRun>([
              ...extensions.checks,
              ...vmPluginPageChecks(vmProviderChecks, store),
              ...(options?.pluginChecks ?? []),
            ]);
          },
          helpersReady: (workspaceId) => helperReady(store, workspaceId),
          entryTools: (...input) => extensions.entryTools(...input),
          vmKeyChanged: (provider) => vmProviderChecks.runVmProviderCheck(provider),
          saved: async (id) => {
            doctorCache.forget();
            const monitoring = monitoringPlugin();
            if (monitoring && id === `exporter:${monitoring.definition.name}`)
              await refreshTelemetry?.().catch((error: unknown) =>
                journalCaught(error, "index.savedTelemetry", null),
              );
          },
          async changed(workspaceId, id) {
            await issueSources.settingsChanged(workspaceId, id);
            await workflows.setupChanged(workspaceId);
          },
          switched: workflows.setupChanged,
          get actions() {
            const exporter = costExport();
            const monitoring = monitoringPlugin();
            return pluginButtonsOf([
              ...(installedPlugins.extensions ?? []),
              ...(installedPlugins.networks ?? []),
              ...inferenceProviders,
              ...ownVmPlugins,
              ...installedVms,
              ...agents.list(),
              issueTracker && {
                ...issueTracker,
                async settingsStatus(context) {
                  const own = await issueTracker.settingsStatus?.(context);
                  if (context.memberId !== undefined) return own ?? {};
                  const place = await newIssuePlaces.facts(context.workspaceId);
                  return { ...own, facts: [...(own?.facts ?? []), ...place] };
                },
              },
              ...trackerButtons(issueSources),
              codeHost ?? undefined,
              ...(exporter ? [{ ...exporter, ...costExportButtons(store, s3, exporter) }] : []),
              ...(monitoring
                ? [
                    {
                      definition: monitoring.definition,
                      runAction: monitoring.runAction,
                      settingsStatus: async () => ({ facts: telemetryFacts(telemetry) }),
                    },
                  ]
                : []),
            ]);
          },
          accountLinks: (request) =>
            codeHostAccountLink(codeHost, async (workspaceId, userId) =>
              (await workspace!.access).githubAccount(request, { workspaceId, userId }),
            ),
          addresses: async (workspaceId, id, dashboard) => {
            const [kind, name] = id.split(":");
            if (kind === "issue-provider") {
              const endpoints = await issueSources.addresses(workspaceId, name!, dashboard);
              const hook = endpoints["webhook-url"];
              return networkSetup.policy &&
                hook &&
                !networkSetup.policy.permits(new URL(hook).pathname)
                ? { ...endpoints, "webhook-url": null }
                : endpoints;
            }
            if (kind === "code-host")
              return {
                "webhook-url":
                  hostWebhookOrigin &&
                  (!networkSetup.policy || networkSetup.policy.permits("/webhooks/github"))
                    ? new URL("/webhooks/github", hostWebhookOrigin).href
                    : null,
              };
            return !networkSetup.policy &&
              kind === "extension" &&
              extensions.takesRequests(name!) &&
              webhookOrigin &&
              (webhookAddress !== null || webhookReceivers.webhooks())
              ? {
                  "webhook-url": new URL(`/webhooks/events/${workspaceId}/${name}`, webhookOrigin)
                    .href,
                }
              : {};
          },
        },
        readRunValues: async (identifier, workspaceId) =>
          (await orchestrator?.readRunValues(identifier, workspaceId)) ?? null,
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
  if (webhookAddress?.port != null && components.web)
    try {
      webhookServer = startWebhookServer(
        webhookAddress.port,
        networkSetup.watch(webhookReceivers, "dedicated"),
        networkSetup.policy,
      );
    } catch (error) {
      if (!networkSetup.policy) return startFailed(error, startedServer);
      networkSetup.policy.failed();
      journalCaught(error, "networkSetup.listener", null);
    }
  issueIntake.start();
  if (roleRunsJobs(runtime.role)) blockerHolds.start();
  void sessionMirror
    .start()
    .catch((error: unknown) => journalCaught(error, "sessionMirror.start", null));
  void sweepTemporaryFiles({ paths, store }).catch((error: unknown) =>
    journalCaught(error, "storage-cleanup.sweep", null),
  );

  const admission = createAdmission({ db: store, workspace: workspace !== undefined });
  if (components.worker) {
    await store.transaction((q) => liftStartupPausesSteps(q, null, "Paws started"));
    await store.transaction((q) => liftCheckHoldsSteps(q, null, "Paws started", Date.now()));
  }
  let mergeParallel = { at: -Infinity, value: 1 };
  const startedOrchestrator = [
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
      created.outbox.setTargetHandler("extension", extensions.deliverEvent);
      created.outbox.setTargetHandler(
        "alert",
        alertDeliverer({
          alertAdapter: installedPlugins.alertAdapter,
          store,
          secretsDir: paths.secretsDir,
          origin: runtime.publicUrl ?? "http://127.0.0.1:8787",
        }),
      );
      created.jobs.register(
        PUBLISH_BUNDLE_JOB,
        async (job, context) => {
          const authority = await runnerReady;
          const bundles = authority?.runBundles;
          if (!authority || !bundles) throw new Error("The stored bundles are unavailable.");
          const publish: PublishReceipt = async (stored, target) => {
            const receipt = await bundles.receipt(stored.id, stored.workspaceId);
            if (!receipt) throw new RunBundleCorruptError("The stored bundle is unavailable.");
            await publishBundle(receipt, { bundles, ...target });
          };
          await publishBundleHandler(
            store,
            publish,
            (q, runId, workspaceId) => authority.work.scopeSteps(q, runId, workspaceId),
            Date.now,
            (q, ended) => placement.finishedSteps(q, ended),
          )(job, context);
        },
        60 * 60_000,
      );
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
      created.jobs.register(ISSUE_VM_SWEEP_JOB, () => issueVmSweep(), 60 * 60_000);
      created.jobs.register(
        JOB_KIND.vmSnapshots,
        (_job, context) => whileJobSlotReleased(() => runVmSnapshots(snapshotJobs, context.signal)),
        90 * 60_000,
      );
      await enqueueJobOnce(store, {
        queue: JOB_KIND.vmSnapshots,
        jobKey: JOB_KIND.vmSnapshots,
        recurringEveryMs: VM_SNAPSHOT_EVERY_MS,
        now: Date.now(),
      });
      created.jobs.register(
        ISSUE_VM_ADVANCE_JOB,
        async (job) => {
          const vmId = issueVmAdvanceJobVm(job.payload);
          if (vmId !== null) await issueVmSweep.start(vmId);
        },
        60 * 60_000,
      );
      await enqueueJobOnce(store, {
        queue: ISSUE_VM_SWEEP_JOB,
        jobKey: ISSUE_VM_SWEEP_JOB,
        recurringEveryMs: ISSUE_VM_SWEEP_EVERY_MS,
        now: Date.now(),
      });
      const attached = attachOrchestrator({
        verifyStages,
        missingStage: whyStageMissing,
        stageOff: whyStageOff,
        extensions,
        pluginHost: {
          installations: runPlugins,
          granted: options?.pluginGrant,
        },
        store,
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
        readRepositoryConfig: (mirror, commit, signal) =>
          readMirrorRepositoryConfig(mirror, repositoryReader, commit, signal),
        languagePlugins: languageSupport.prepare,
        installNamedPlugins: createNamedPluginInstall({
          packages: pluginPackages,
          installed: installedPlugins,
        }),
        readDescriptionConfig: readRepositoryConfig,
        sessionClientId: async () => (workspace ? (await workspace.access).clientId() : ""),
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
              ownerHasRunner: (q: Q, itemId: string, use: AgentUse, now: number) =>
                itemOwnerHasEligibleRunnerSteps(q, { itemId, ...use, now }),
              itemRunners: (
                q: Q,
                itemId: string,
                profile: AgentUse & { model?: string | null },
                now: number,
                repository?: { owner: string; repo: string },
              ) =>
                itemRunnerVerdictsOutcomeSteps(
                  q,
                  store,
                  { itemId, ...profile, now, repository },
                  { restoreForRun },
                ),
              onRunnerHostRefusals: runnerHostRefusals.report,
              issueVmRunner: () => newVmRunner.current(),
              issueVm: function* (q, itemId, now, opts) {
                const scope = yield* itemOwnerScopeSteps(q, itemId);
                if (scope === null) return null;
                return yield* issueVmPlacementSteps(q, {
                  repository: yield* itemIssueVmRepositorySteps(q, {
                    itemId,
                    admitted: opts?.repository,
                    configured: repositories,
                    source: (repository) => vmSourceOf(repositoryIdOf(repository)),
                  }),
                  workspaceId: scope.workspaceId,
                  memberUserId: scope.ownerUserId,
                  itemId,
                  providers: issueVmProviders(),
                  ownSizes: ownVmSizes(),
                  now,
                  probeAgent: opts?.probeAgent,
                  probeProfiles: opts?.probeProfiles,
                  ...(opts?.create === undefined ? {} : { create: opts.create }),
                });
              },
              canCreateIssueVm: (itemId: string, at: number) =>
                store.run(function* (q) {
                  const scope = yield* itemOwnerScopeSteps(q, itemId);
                  return (
                    scope !== null &&
                    (yield* canCreateIssueVmSteps(q, {
                      workspaceId: scope.workspaceId,
                      memberUserId: scope.ownerUserId,
                      providers: issueVmProviders(),
                      at,
                      requireSlot: true,
                    }))
                  );
                }),
              runnerSetupNeed: (itemId: string, use: AgentUse, now: number) =>
                store.run((q) => itemOwnerRunnerSetupNeedSteps(q, { itemId, ...use, now })),
              eligibleRunner: (itemId: string, use: AgentUse, now: number) =>
                store.run((q) => itemOwnerEligibleRunnerSteps(q, { itemId, ...use, now })),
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
        codeHostLabel: codeHost?.label,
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
        await runQueuedSessionMessage(
          store,
          job,
          (input) => attached.sendFromPaws(input),
          Date.now,
          issueIntake.freshIssue,
        );
      });
      await registerRecoveryJobs(created.jobs, () => attached.requestExecution());
      await registerScheduler(created.jobs, (signal) => attached.reconcileExecution(signal));
      await enqueueRunnerSetupChecks(store, Date.now());
      created.jobs.register("runner_setup.recheck", () => attached.recheckRunnerSetup());
      await enqueueJobOnce(store, {
        queue: "runner_setup.recheck",
        jobKey: "runner_setup.recheck",
        recurringEveryMs: 60_000,
        now: Date.now(),
      });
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
      created.jobs.register(UPLOADED_COPIES_JOB, async (_job, { signal }) => {
        await attached.deleteUploadedCopies(signal);
      });
      await enqueueJobOnce(store, {
        queue: UPLOADED_COPIES_JOB,
        jobKey: UPLOADED_COPIES_JOB,
        recurringEveryMs: UPLOADED_COPIES_EVERY_MS,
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
          codeHost: codeHost ?? undefined,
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
      const statusLook = createStatusLook({
        db: store,
        places: async () => [...sessionMirror.statusPlaces(), ...(await extensions.statusPlaces())],
        statuses: outsideStatuses,
      });
      created.jobs.register(JOB_KIND.statusLook, ({ payload }) =>
        (payload as { all?: true }).all ? statusLook.all() : statusLook.due(),
      );
      for (const all of [false, true])
        await enqueueJobOnce(store, {
          queue: JOB_KIND.statusLook,
          jobKey: all ? `${JOB_KIND.statusLook}.all` : JOB_KIND.statusLook,
          recurringEveryMs: all ? STATUS_SWEEP_MS : STATUS_LOOK_MS,
          ...(all ? { payload: { all } } : {}),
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
      await closeOldVisualReviews(store, Date.now());
      await registerLiveness(created.jobs, () => attached.requestExecution(), {
        codeHostMissing: codeHost === null,
        closeout: attached.closeoutMonitor(),
      });
      created.jobs.register(JOB_KIND.workSchedule, workScheduleJobHandler(store));
      created.jobs.register(
        JOB_KIND.workIssue,
        workIssueJobHandler({
          store,
          places: newIssuePlaces,
          provider: issueIntake.provider,
          read: issueIntake.newIssue,
          workUrl: pageOf,
        }),
      );
      created.jobs.register(
        "worktree.sweep",
        (_job, context) => attached.sweepWorktrees(context.signal),
        60 * 60_000,
      );
      await enqueueJobOnce(store, {
        queue: "worktree.sweep",
        jobKey: "worktree.sweep",
        recurringEveryMs: 3_600_000,
        now: Date.now(),
      });
      const sessionSearch = (signal: AbortSignal) => ({
        store,
        signal,
        readConfig: readRepositoryConfig,
        log: journal,
        secretsDir: paths.secretsDir,
        env: envSource,
        async download(runId: string, generation: number) {
          const transcripts = (await runnerReady)?.transcripts;
          if (!transcripts) throw new Error("Transcript storage is unavailable.");
          return transcripts.download(runId, generation);
        },
      });
      periodic.push(
        {
          queue: "session-search.index",
          everyMs: 60_000,
          run: (signal) => indexSessions(sessionSearch(signal)),
        },
        {
          queue: "session-search.embed",
          everyMs: 60_000,
          run: (signal) => embedSessions(sessionSearch(signal)),
        },
        {
          queue: "session-search.refresh",
          everyMs: 86_400_000,
          atStartup: true,
          run: (signal) => refreshSessions(sessionSearch(signal)),
        },
      );
      created.jobs.register(
        RUNNER_TRANSCRIPT_ENCRYPT_JOB,
        (_job, context) =>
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
        60 * 60_000,
      );
      created.jobs.register(
        RUNNER_EVENT_ENCRYPT_JOB,
        (_job, context) =>
          encryptRunnerEvents({
            db: store,
            key: loadRunnerEventKey(join(paths.secretsDir, RUNNER_EVENT_KEY_FILE)),
            signal: AbortSignal.any([context.signal, abort.signal]),
          }).then(({ sealed }) => journal(`runner events encrypted: ${sealed} events sealed`)),
        60 * 60_000,
      );
      created.jobs.register(
        RUNNER_EVENT_PRUNE_JOB,
        async (_job, context) => {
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
          const expired = await extensions.own.prune(signal);
          if (expired) journal(`plugin data pruned: ${expired} rows deleted`);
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
        },
        60 * 60_000,
      );
      await enqueueJobOnce(store, {
        queue: RUNNER_EVENT_PRUNE_JOB,
        jobKey: RUNNER_EVENT_PRUNE_JOB,
        recurringEveryMs: RUNNER_EVENT_PRUNE_EVERY_MS,
        now: Date.now(),
      });
      await maintainPglite(store, created.jobs, journal);
      await registerInfraCosts(store, created.jobs);
      await registerModelPrices(store, created.jobs, {
        catalog: publicCatalog,
        agents: agents.list,
        providers: inferenceProviders,
      });
      await registerCostExport(store, created.jobs, s3, costExport);
      created.jobs.register(PROBE_COLLECT_JOB, async (job, context) => {
        await probeCollection.run(
          job.payload,
          AbortSignal.any([context.signal, abort.signal]),
          job.id,
        );
      });
      const runnerKind = createRunnerKind({
        store,
        work: async () => (await runnerReady)?.work,
        placement,
        waits: closeoutRunnerWaitSteps,
        repositoryChecks: {
          place: createCheckPlacement({ store, placement }),
          inputs: async (itemId, to, signal) => {
            const secrets = await orchestrator?.checkSecrets(itemId, signal);
            if (!secrets) return {};
            return stageCheckSecrets((await runnerReady)?.inputs, secrets, to);
          },
        },
        issueVm: async (itemId) => (await orchestrator?.issueVmForCheck(itemId)) ?? null,
        turnInputs: async (turn, to, signal) => {
          const inputs = await orchestrator!.turnInputs(turn, to.runId, signal);
          return stageTurn((await runnerReady)?.inputs, inputs, to);
        },
      });
      const hostOf = (repository: string) => orchestrator?.hostOf(repository) ?? null;
      const kinds = {
        ...workflows.kinds,
        runner: runnerKind,
        ...deliveryKinds({ store, hostOf, now: () => systemClock.now() }),
      };
      await registerExecutions(store, created.jobs, systemClock, kinds, abort.signal);
      registerExecutionEvents(store, created.jobs, async () => {
        const { work, results } = (await runnerReady)!;
        return { work, results, handlers: orchestrator!.reviewerEvents };
      });
      created.jobs.register(FLOW_QUEUE, (job) =>
        workflows.follow((job.payload as { run: string }).run),
      );
      created.jobs.register("probes.review", async (job) => {
        await probeCollection.review(job.payload as Parameters<typeof probeCollection.review>[0]);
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
  }).catch((error: unknown) => startFailed(error, startedOrchestrator));
  jobLoop = loops.jobs;

  const hostMetrics = { recordDuration, setGauge };
  const lagWatchdog = createLagWatchdog({
    recover: (lag, startedAt) => recoverRunnerWorkStall(store, startedAt, lag),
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
  let stopping: Promise<void> | undefined;
  return {
    env,
    paths,
    store,
    server,
    webhookServer,
    ready,
    async reloadTls(pairs) {
      const failures: unknown[] = [];
      const publicPair =
        pairs.publicTls !== undefined && tls !== undefined ? pairs.publicTls : undefined;
      if (publicPair !== undefined)
        await server.reloadTls(publicPair).catch((error: unknown) => failures.push(error));
      const runnerPair =
        pairs.runnerTls !== undefined && enrollmentTls !== undefined ? pairs.runnerTls : undefined;
      if (runnerPair !== undefined) {
        try {
          await runnerReady;
          if (runnerHttp === undefined) throw new Error("Runner control is unavailable.");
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
          startedOrchestrator,
          [{ name: "job and outbox loops", stop: () => loops.stop() }],
        ],
        [instanceTimer, metricsTimer],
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
  const [owner, repo, ...rest] = value?.split("/") ?? [];
  return owner && repo && rest.length === 0 ? hostedRepository(owner, repo) : null;
}

const CLI_HELP = `usage: paws

Commands:
  paws                          start Paws on 127.0.0.1:8787
  paws setup                    guide a fresh installation on loopback
  paws install secrets          print the public URL and the browser setup link
  paws setup-link               print the browser setup link
  paws admin-link [email]       print a link that signs in an admin once
  paws runner <command>         enroll and run a remote runner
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
    const privateLink = pendingLink(paths.home);
    const publicUrl = loadEnv(deploymentSettings(source)).publicUrl;
    print(
      privateLink ??
        (await withSecretStore(source, async () => setupLink(paths.secretsDir, publicUrl), null)),
    );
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

async function withDatabaseSecrets(
  opened: PawsStore,
  url: string | null,
  secretsDir: string,
  verify?: () => Promise<void>,
): Promise<PawsStore> {
  try {
    const secrets = await useDatabaseSecrets(opened.store, secretsDir, {
      files: url === null ? [SETUP_TOKEN_FILE] : [],
    });
    await verify?.().catch(async (error: unknown) => {
      await secrets.close();
      throw error;
    });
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
        withSecretStore(merged, work, null),
      ),
    );
  if (command === "plugin")
    process.exit(
      await runPluginCli(argv.slice(1), console.log, console.error, async () => {
        const url = databaseUrlOf(process.env);
        const { pgliteDir, secretsDir } = pawsPaths(loadEnv(process.env).home);
        // Why: A new empty database would take the plugin, and the real Paws would never see it.
        if (url === null && !existsSync(pgliteDir)) return null;
        return { ...(await openPawsStore({ url, pgliteDir })), secretsDir };
      }),
    );
  if (command === "admin-link") process.exit(await adminLinkMain(argv.slice(1), process.env));
  if (command === "setup-link") process.exit(await setupLinkMain(argv.slice(1), process.env));
  const setupRequested = command === "setup" && argv.length === 1;
  const unknown = setupRequested ? undefined : argv.find((arg) => arg !== "--no-tunnel");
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
  const guard = createPluginGuard({ command: canStartAgain() ? commandOfPaws() : null });
  const firstRun = await browserSetup(process.env, setupRequested);
  const starting = startPaws(process.env, {
    refreshRepositories: true,
    guard,
    restart: canStartAgain() ? () => shutdown(0, true) : undefined,
  });
  const { shutdown, stopping } = createShutdown({
    stop: (exitCode, done) => {
      guard.ending();
      return starting.then(
        (started) => shutdownPaws(started, exitCode, done),
        () => undefined,
      );
    },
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
  if (firstRun) {
    const { settings } = firstRun.selected;
    const target =
      settings.access === "team"
        ? setupLink(pawsPaths(loadEnv().home).secretsDir, settings.origin)
        : dashboardUrl(origin);
    if (target.startsWith("http")) firstRun.listener.ready(target);
    else firstRun.listener.failed();
  }
  /* Why: One write so a piped reader cannot observe the ready line before the dashboard line
   * exists.
   */
  console.log(`paws ready · ${origin}\ndashboard ${dashboardUrl(origin)}`);
}
