import { manageHelpers, hasHelperKeySteps } from "../helper-models";
import { repositoryIdOf } from "../core";
import { issueWebhookInstance, type IssueIntake } from "../issue-intake";
import { handleIssueSourceRequest, ISSUE_SOURCES_PATH, type IssueSources } from "../issue-sources";
import type { AgentProvider, Exporter } from "../plugins";
import { handleInstalledAgentsRequest } from "./installed-agents";
import { sameToken, readJson } from "../settings";
import { approvePreview, workspacePluginSwitchesSteps } from "../db";
import { ISSUE_VM_DEBUG_PATH, type IssueVmDebug } from "./issue-vm-debug";
import { routeApp } from "./connected-app";
import { routeHootIntegration } from "./hoot-integration";
import {
  manageWebhookSetup,
  manageWorkspaceWebhooks,
  redeemWebhookSetup,
  WEBHOOK_SETUP_REDEEM_PATH,
  WEBHOOK_SETUP_SETTINGS_PATH,
  WORKSPACE_WEBHOOKS_PATH,
} from "../workspace-webhooks";
import {
  COST_EXPORT_RUN_PATH,
  costExportPath,
  handleCostExportRequest,
  type CostExportStorage,
} from "../cost-export";
import {
  handleModelPricesRequest,
  handleRunnerPricesRequest,
  MODEL_PRICES_PATH,
  RUNNER_PRICES_PATH,
} from "../infra-costs";
import { startHealthServer } from "./health-server";
import { createHealthReport, type HealthOptions } from "./health";
import type { JobLoopLiveness } from "../db";
import { journal, journalCaught } from "../journal";
import { envelopeSubkey } from "../credentials";
import {
  createLiveAttachmentStore,
  createLiveRuntimeReader,
  createLiveWorkWriter,
  type ReadRepositoryAccess,
} from "../mcp";
import {
  createMcpWorkControl,
  handleMcpWritesRequest,
  isMcpWritesPath,
  type ExecutionControlCore,
  type McpWorkControl,
} from "../mcp-writes";
import {
  createMcpEndpoint,
  handleMcpConnectionsRequest,
  isMcpOAuthPath,
  MCP_CONNECTIONS_API_PATH,
  type McpEndpoint,
} from "../mcp-oauth";
import { connectCodeHost } from "./code-host-connect";
import { handleCodeHostWebhook, type ServerCodeHost } from "./code-host-webhook";
import type { DoctorCheck } from "../doctor";
import { recordDuration } from "../metrics";
import { observeRequest, type RequestMetrics } from "./request-metrics";
import { COST_BUDGET_PATH, handleCostBudgetRequest, type createCostsHandler } from "../costs";
import { ALERTS_PATH, readAlerts, type Alert, type DeployLagCheck } from "../alerts";
import { ALERT_DESTINATIONS_PATH, handleAlertDestinationsRequest } from "../alert-destinations";
import type { PublicTls } from "../deployment";
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  loadRuntime,
  loadSettings,
  resolveAgentProfiles,
  pawsPaths,
} from "../config";
import { createFollowUpRoute, saveFindingGroupSteps } from "../follow-ups";
import { webhookChecksNeeded, type LinearUsage } from "../linear";
import {
  AGENTS_API_PATH,
  FINDING_ISSUE_PATH,
  FOLLOW_UP_DISMISS_PATH,
  FOLLOW_UP_START_PATH,
  fakeStatusProvider,
  FINDINGS_API_PATH,
  handleFindingsRequest,
  handleFindingGroupsRequest,
  FINDING_GROUPS_API_PATH,
  handleStatusRequest,
  dashboardResources,
  SETUP_API_PATH,
  type SetupResponse,
  type ReadLinearArtifact,
  type LiveStatusOptions,
  type StartLinearSession,
  type StatusServerOptions,
} from "../dashboard";
import {
  isEvidenceFilePath,
  handleEvidenceRequest,
  handleVisualReviewChanges,
  VISUAL_REVIEW_CHANGES_PATH,
  closeoutEvidenceItemOf,
  closeoutLogStorage,
  hydrateItemCloseoutEvidence,
  withCloseoutOutput,
  type EvidenceObjects,
  type EvidenceStorage,
  type VisualReviewChanges,
} from "../evidence";
import {
  BRIEF_SETTINGS_PATH,
  handleBriefSettingsRequest,
  FINDING_SETTINGS_PATH,
  AGENT_UPDATE_SETTINGS_PATH,
  handleAgentUpdateSettingsRequest,
  HOOK_SETTINGS_PATH,
  SKILL_SETTINGS_PATH,
  handleAgentSettingsRequest,
  REQUIRED_ACCOUNTS_PATH,
  handleRequiredAccountsRequest,
  handleMergeSettingsRequest,
  type MergeSettingsOptions,
  handleFindingSettingsRequest,
  handleHookSettingsRequest,
  handleSkillSettingsRequest,
  handleIssueVmSettingsRequest,
  ISSUE_VM_SETTINGS_PATH,
  handlePluginSettings,
  PLUGIN_PACKAGES_PATH,
  PLUGINS_SETTINGS_PATH,
  type PluginAdministration,
  EXPERIMENTAL_SETTINGS_PATH,
  handleRunnerVmKeysSettingsRequest,
  RUNNER_VM_KEYS_SETTINGS_PATH,
  handleLinearWebhookSecretSettingsRequest,
  LINEAR_WEBHOOK_SECRET_SETTINGS_PATH,
  handleLinearClientSettingsRequest,
  LINEAR_CLIENT_SETTINGS_PATH,
  handleVmProvidersSettingsRequest,
  VM_PROVIDERS_CHECK_PATH,
  VM_PROVIDERS_SETTINGS_PATH,
  handleTimeLimitSettingsRequest,
  handleItemLimitSettingsRequest,
  ITEM_LIMIT_SETTINGS_PATH,
  handleExperimentalSettingsRequest,
  handleLinearSessionSettingsRequest,
  LINEAR_SESSION_SETTINGS_PATH,
  handleStorageSettingsRequest,
  STORAGE_CHECK_PATH,
  STORAGE_SETTINGS_PATH,
  handleTelemetrySettingsRequest,
  TELEMETRY_CHECK_PATH,
  TELEMETRY_SETTINGS_PATH,
  type TelemetrySettingsOptions,
  handleStorageUsageRequest,
  handleMetricsRequest,
  METRICS_STAGES_PATH,
  METRICS_PATH,
  STORAGE_USAGE_PATH,
  STORAGE_USAGE_REFRESH_PATH,
  TIME_LIMIT_SETTINGS_PATH,
  type AgentSettingsOptions,
  type BriefSettingsOptions,
  type StorageUsageSettingsOptions,
  type SkillSettingsOptions,
  type VmProviderCheckService,
  type VmPluginCatalogue,
  type OverlapHoldView,
} from "../settings";
import type { SkillResolver, SkillUpdates } from "../skills";
import {
  auditWorkspaceAccess,
  auditWorkspaceAccessSteps,
  firstWorkspaceIdSteps,
  getArtifactSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  hotFilesSteps,
  listItemHoldsSteps,
  listWorkspaceRepositoryNamesSteps,
  workspaceSessionIdsSteps,
  storedWorkspaceModeSteps,
  viewerSetupFactsSteps,
  hasRunWorkSteps,
  viewerAccountNeedsSteps,
  workspacePayerSteps,
  type Db,
  type Q,
  type Steps,
  itemVisibleWith,
} from "../db";
import {
  handleWorkspaceGitHubIntegration,
  refuseLocalRequest,
  isWorkspaceAdmin,
  requestWorkspaceSessionSteps,
  validWorkspaceCsrf,
  type WorkspaceAccess,
  type WorkspaceClient,
  type WorkspacePrincipal,
} from "../workspace";
import { createNotebookHttp } from "../notebook";
import {
  handleLocalChangeRequest,
  handleLocalRepositoriesRequest,
  isLocalRepositoriesPath,
  LOCAL_CHANGE_PATH,
  type LocalRepositories,
} from "../local-repositories";
import {
  canCreateIssueVmSteps,
  issueVmAllowanceSteps,
  handleIssueVmGrantRequest,
  handleIssueVmListRequest,
  ISSUE_VMS_PATH,
  isIssueVmGrantPath,
  ISSUE_VM_MEMBERS_PATH,
  ISSUE_VM_ORDER_PATH,
  ISSUE_VM_SPEND_PATH,
} from "../issue-vm";
import type { IssueVmProvider, WorkspaceSession } from "../db";
import {
  createWorkArchiveRoute,
  createWorkRelationsRoute,
  handleWorkRequest,
  isWorkSchedulesPath,
  WORK_API_PATH,
  WORK_ARCHIVE_PATH,
  WORK_PROPOSALS_PATH,
  WORK_RELATIONS_API_PATH,
  WORK_TEMPLATES_PATH,
} from "../work-start";
import {
  handleWorkFilesRequest,
  isWorkFilesPath,
  workFormFiles,
  type WorkFileStorage,
} from "../work-files";
import { dashboardPath, isDashboardPage, isDashboardPath } from "../dashboard-links";
import {
  handleVmHostRequest,
  handleVmHostsListRequest,
  isVmHostPath,
  VM_HOSTS_PATH,
} from "../vm-hosts";

const LINEAR_SETTINGS_PATHS = [
  LINEAR_CLIENT_SETTINGS_PATH,
  LINEAR_WEBHOOK_SECRET_SETTINGS_PATH,
  LINEAR_SESSION_SETTINGS_PATH,
];

export type ServerOptions = {
  metrics?: RequestMetrics;
  server?: Bun.Server<undefined>;
  onboarding?: (request: Request, client: WorkspaceClient) => Promise<Response | null>;
  tls?: PublicTls;
  proxy?: boolean;
  /* Invariant: `startPaws` always gives the access or says with `closed` why there is none. Only tests serve without both. */
  workspaceAccess?: WorkspaceAccess | Promise<WorkspaceAccess>;
  /* Security: Why this Paws opens nothing. Every request but the health check gets a 503. */
  closed?: string | null;
  runnerHostEnrollment?: (request: Request) => Promise<Response>;
  agentAccounts?: (request: Request, principal: WorkspacePrincipal) => Promise<Response | null>;
  /* Invariant: Lists, registers and removes the Git folders of the computer that runs Paws. */
  localRepositories?: Pick<
    LocalRepositories,
    "browse" | "register" | "remove" | "accept" | "change"
  >;
  runnerModels?: (request: Request, principal: WorkspacePrincipal) => Promise<Response>;
  installedAgents?: () => readonly AgentProvider[];
  runnerControl?: (
    request: Request,
    principal: WorkspacePrincipal,
    sessionIds: readonly string[],
  ) => Promise<Response | null>;
  storageUsage?: StorageUsageSettingsOptions["usage"];
  telemetry?: TelemetrySettingsOptions["telemetry"];
  probeCollection?: (
    request: Request,
    context: { csrfToken: string; workspaceId: string } & {
      [key in "role" | "userId" | "trustedOrigin"]?: string;
    },
  ) => Promise<Response>;
  vmProviderChecks?: VmProviderCheckService;
  vmPluginCatalogue?: VmPluginCatalogue;
  doctor?: (scope?: { workspaceId: string | null }) => Promise<readonly DoctorCheck[]>;
  deployLag?: DeployLagCheck;
  /* Invariant: What an admin must do before Linear works again. */
  linearAlerts?: () => Promise<Alert[]>;
  costs?: ReturnType<typeof createCostsHandler>;
  costExportStorage?: CostExportStorage | null;
  costExporter?: Exporter | null;
  executionControls?: (
    request: Request,
    principal: WorkspacePrincipal,
    sessionIds: readonly string[],
  ) => Promise<Response | null>;
  /* Invariant: Reads live whether the GitHub App can still read a repository, before an MCP start. */
  readRepositoryAccess?: ReadRepositoryAccess;
  mcpControls?: () => ExecutionControlCore | null;
  linkAsks?: (
    request: Request,
    principal: WorkspacePrincipal | undefined,
    sessionIds: readonly string[] | undefined,
  ) => Promise<Response | null>;
  questionAnswers?: (
    request: Request,
    principal: WorkspacePrincipal | undefined,
    sessionIds: readonly string[] | undefined,
  ) => Promise<Response | null>;
  sessionMessages?: (
    request: Request,
    principal: WorkspacePrincipal | undefined,
    sessionIds: readonly string[] | undefined,
  ) => Promise<Response | null>;
  needsInput?: (
    request: Request,
    principal: WorkspacePrincipal | undefined,
    sessionIds: readonly string[] | undefined,
  ) => Promise<Response | null>;
  findingIssues?: (
    request: Request,
    access:
      | {
          principal: WorkspacePrincipal;
          session: WorkspaceSession;
          origin: string;
          sessionIds: readonly string[];
        }
      | undefined,
  ) => Promise<Response | null>;
  hostname?: string;
  port?: number;
  linearWebhookSecret?: string | null | (() => Promise<string | null>);
  codeHost?: ServerCodeHost;
  linearPath?: { route(request: Request): Promise<Response> };
  linearMissing?: boolean;
  eventWebhook?: (workspace: string, name: string, request: Request) => Promise<Response>;
  issueIntake?: Pick<IssueIntake, "handleWebhook">;
  issueSources?: Pick<
    IssueSources,
    "list" | "saveSettings" | "connect" | "callback" | "disconnect" | "identity" | "identities"
  >;
  linearUsage?: () => Promise<LinearUsage>;
  riskApproval?: (itemId: string) => Promise<{ head: string; detail: string } | null>;
  riskSettingsChanged?: () => void;
  webhooks?: boolean;
  db?: Db;
  store?: Db;
  healthNow?: () => number;
  dashboardNow?: () => Date;
  issueVmDebug?: IssueVmDebug;
  issueVmProviders?: () => readonly IssueVmProvider[];
  pluginSetup?: () => Promise<NonNullable<SetupResponse["plugins"]>>;
  jobLoop?: () => JobLoopLiveness | null;
  healthDisk?: HealthOptions["disk"];
  instanceId?: string;
  role?: string;
  healthOnly?: boolean;
  statusEnv?: Record<string, string | undefined>;
  closeoutHome?: string;
  readAgentTranscript?: StatusServerOptions["readAgentTranscript"];
  checkActivity?: LiveStatusOptions["checkActivity"];
  evidenceRoot?: string;
  evidenceDir?: string;
  evidenceObjects?: EvidenceObjects;
  closeoutEvidence?: EvidenceStorage;
  workFiles?: WorkFileStorage;
  visualReviewChanges?: VisualReviewChanges;
  readLinearArtifact?: ReadLinearArtifact;
  startLinearSession?: StartLinearSession;
  linearSessionStarterFor?: (
    workspaceId: string,
    builtin?: StartLinearSession,
  ) => Promise<StartLinearSession | undefined>;
  connectedApp?: (request: Request) => Promise<Response> | undefined;
  hootIntegration?: (request: Request) => Promise<Response>;
  hootInstalled?: boolean;
  agentSettings?: Omit<AgentSettingsOptions, "csrfToken"> & {
    readRunValues?: (
      identifier: string,
      workspaceId?: string,
    ) => ReturnType<BriefSettingsOptions["readRunValues"]>;
    upToDateRules?: (signal: AbortSignal) => Promise<string[]>;
    riskGate?: { on: boolean; reason?: string };
    plugins?: PluginAdministration;
    pluginPackages?: (
      request: Request,
      context: { principal: WorkspacePrincipal; csrfToken: string; trustedOrigin?: string },
    ) => Promise<Response>;
    restart?: (
      request: Request,
      context: { principal: WorkspacePrincipal; csrfToken: string; trustedOrigin?: string },
    ) => Promise<Response>;
    readRepositoryConfig?: MergeSettingsOptions["readRepositoryConfig"];
  };
  skillSettings?: {
    home?: string;
    root: string;
    resolver: SkillResolver;
    updates?: SkillUpdates;
    objects?: SkillSettingsOptions["objects"];
    limit?: number;
  };
};

export function serverStore(options: Pick<ServerOptions, "db" | "store">): Db | undefined {
  return options.store ?? options.db;
}

export type TlsServer = Bun.Server<undefined> & {
  reloadTls(tls: { key: string; cert: string }): Promise<void>;
};

type ServerState = {
  live: () => Bun.Server<undefined>;
  draining: Set<Bun.Server<undefined>>;
};
const serverStates = new WeakMap<Bun.Server<undefined>, ServerState>();

function withReloadTls(
  server: Bun.Server<undefined>,
  reloadTls: TlsServer["reloadTls"],
): TlsServer {
  return Object.assign(server, { reloadTls });
}

export function startServer(options: ServerOptions = {}): TlsServer {
  if (options.healthOnly)
    return withReloadTls(
      startHealthServer({
        ...(serverStore(options) ? { store: serverStore(options) } : {}),
        ...(options.jobLoop === undefined ? {} : { jobLoop: options.jobLoop }),
        ...(options.healthDisk === undefined ? {} : { disk: options.healthDisk }),
        ...(options.instanceId === undefined ? {} : { instanceId: options.instanceId }),
        ...(options.role === undefined ? {} : { role: options.role }),
      }),
      () => Promise.reject(new Error("Server does not serve TLS.")),
    );
  const hostname = options.hostname ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const linearSecret = options.linearWebhookSecret ?? null;
  const linearWebhookSecret =
    typeof linearSecret === "function" ? linearSecret : async () => linearSecret;
  const codeHost = options.codeHost;
  const webhooks = options.webhooks ?? webhookChecksNeeded();
  const db = options.db;
  const store = serverStore(options);
  const health = createHealthReport({
    ...(store ? { store } : {}),
    linearWebhook: async () =>
      webhooks &&
      Boolean(
        await linearWebhookSecret().catch((error: unknown) => {
          journalCaught(error, "serve.health.linearWebhookSecret", null);
          return null;
        }),
      ),
    githubWebhook: async () =>
      webhooks &&
      Boolean(
        await codeHost?.context.shared.secret("webhook-secret").catch((error: unknown) => {
          journalCaught(error, "serve.health.codeHostWebhookSecret", null);
          return null;
        }),
      ),
    now: options.healthNow,
    ...(options.jobLoop === undefined ? {} : { jobLoop: options.jobLoop }),
    ...(options.healthDisk === undefined ? {} : { disk: options.healthDisk }),
    ...(options.instanceId === undefined ? {} : { instanceId: options.instanceId }),
    ...(options.role === undefined ? {} : { role: options.role }),
  });
  const statusEnv = options.statusEnv;
  const publicUrl = (statusEnv ?? process.env).PAWS_PUBLIC_URL?.trim();
  const published = options.tls && publicUrl ? URL.parse(publicUrl) : null;
  const closeoutHome = options.closeoutHome;
  const evidenceRoot = options.evidenceRoot;
  const csrfToken = crypto.randomUUID();
  let workspaceAccess: WorkspaceAccess | null | undefined =
    options.workspaceAccess === undefined ? undefined : null;
  if (options.workspaceAccess !== undefined)
    void Promise.resolve(options.workspaceAccess).then(
      (value) => {
        workspaceAccess = value;
      },
      (caughtError1) => {
        journalCaught(caughtError1, "serve.startServer.resolve", null);
      },
    );
  const metrics = options.metrics ?? { recordDuration };
  let mcpWrites: McpWorkControl | undefined;
  function workControl(): McpWorkControl | null {
    if (!workspaceAccess || workspaceAccess.mode === "local" || !store || !options.mcpControls)
      return null;
    const access = workspaceAccess;
    mcpWrites ??= createMcpWorkControl({
      store,
      controls: options.mcpControls,
      linearClientId: () => access.clientId(),
    });
    return mcpWrites;
  }
  let mcpEndpoint: McpEndpoint | undefined;
  function mcp(): McpEndpoint | null {
    if (!workspaceAccess?.signIn || !store) return null;
    if (mcpEndpoint === undefined) {
      const access = workspaceAccess;
      const env = options.statusEnv ?? process.env;
      const home = loadRuntime(env).env.home;
      const control = workControl();
      mcpEndpoint = createMcpEndpoint({
        store,
        signInPath: workspaceAccess.signIn === "github" ? "/auth/github" : "/auth/linear",
        ...(control ? { control } : {}),
        origin: () => access.origin,
        reader: createLiveRuntimeReader({
          store,
          linearClientId: () => access.clientId(),
          pawsHome: home,
          env,
        }),
        ...(options.workFiles
          ? { files: createLiveAttachmentStore({ store, storage: options.workFiles }) }
          : {}),
        writer: createLiveWorkWriter({
          store,
          origin: () => access.origin,
          ...(options.readRepositoryAccess ? { readRepository: options.readRepositoryAccess } : {}),
        }),
        registrationKey: envelopeSubkey(pawsPaths(home).secretsDir, "paws-mcp-client-registration"),
      });
    }
    return mcpEndpoint;
  }
  const requests = new Set<Promise<Response>>();
  let stopping = false;
  const serveOptions = {
    hostname,
    port,
    ...(options.tls ? { tls: options.tls, development: false, reusePort: true } : {}),
    fetch(received: Request, current?: Bun.Server<undefined>) {
      if (stopping) return new Response("Paws is stopping.", { status: 503 });
      const peer = current?.requestIP(received)?.address ?? null;
      const forwarded = options.proxy
        ? received.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim()
        : undefined;
      const ip = forwarded || peer;
      const request = options.proxy ? publicRequest(received) : received;
      // Why: Building or downloading a plugin can take longer than the server waits for an answer.
      if (
        request.method === "POST" &&
        [COST_EXPORT_RUN_PATH, PLUGIN_PACKAGES_PATH].includes(new URL(request.url).pathname)
      )
        current?.timeout(received, 0);
      const operation = (async () =>
        (workspaceAccess?.mode === "local"
          ? refuseLocalRequest(received, { peer, listening: current?.url, published })
          : null) ??
        (options.closed ? closedResponse(request, options.closed) : null) ??
        (workspaceAccess && store && new URL(request.url).pathname === WEBHOOK_SETUP_REDEEM_PATH
          ? await redeemWebhookSetup(request, {
              store,
              secretsDir: pawsPaths(loadRuntime(options.statusEnv ?? process.env).env.home)
                .secretsDir,
              clientIp: ip,
            })
          : null) ??
        (isMcpOAuthPath(new URL(request.url).pathname)
          ? await mcp()?.handle(request, { ip })
          : null) ??
        (await (options.connectedApp ?? routeApp)(request)) ??
        (await routeHootIntegration(request, options.hootIntegration)) ??
        (await options.onboarding?.(request, { ip })) ??
        route(request, {
          health,
          linearWebhookSecret,
          ...(codeHost ? { codeHost } : {}),
          eventWebhook: options.eventWebhook,
          ...(options.issueIntake ? { issueIntake: options.issueIntake } : {}),
          ...(options.issueSources ? { issueSources: options.issueSources } : {}),
          linearUsage: options.linearUsage,
          issueVmDebug: options.issueVmDebug,
          issueVmProviders: options.issueVmProviders,
          pluginSetup: options.pluginSetup,
          ...(options.dashboardNow ? { dashboardNow: options.dashboardNow } : {}),
          riskApproval: options.riskApproval,
          riskSettingsChanged: options.riskSettingsChanged,
          webhooks,
          csrfToken,
          ip,
          ...(workspaceAccess === undefined ? {} : { workspaceAccess }),
          ...(options.runnerHostEnrollment
            ? { runnerHostEnrollment: options.runnerHostEnrollment }
            : {}),
          ...(options.agentAccounts ? { agentAccounts: options.agentAccounts } : {}),
          ...(options.localRepositories ? { localRepositories: options.localRepositories } : {}),
          runnerModels: options.runnerModels,
          installedAgents: options.installedAgents,
          ...(options.runnerControl ? { runnerControl: options.runnerControl } : {}),
          ...(options.storageUsage ? { storageUsage: options.storageUsage } : {}),
          ...(options.telemetry ? { telemetry: options.telemetry } : {}),
          ...(options.vmProviderChecks ? { vmProviderChecks: options.vmProviderChecks } : {}),
          ...(options.vmPluginCatalogue ? { vmPluginCatalogue: options.vmPluginCatalogue } : {}),
          ...(options.doctor ? { doctor: options.doctor } : {}),
          ...(options.costs ? { costs: options.costs } : {}),
          costExportStorage: options.costExportStorage,
          costExporter: options.costExporter,
          hootInstalled: options.hootInstalled,
          ...(options.deployLag ? { deployLag: options.deployLag } : {}),
          linearAlerts: options.linearAlerts,
          ...(options.probeCollection ? { probeCollection: options.probeCollection } : {}),
          ...(options.executionControls ? { executionControls: options.executionControls } : {}),
          ...(options.readRepositoryAccess
            ? { readRepositoryAccess: options.readRepositoryAccess }
            : {}),
          mcpWrites: workControl(),
          ...(options.linkAsks ? { linkAsks: options.linkAsks } : {}),
          ...(options.linearPath ? { linearPath: options.linearPath } : {}),
          linearMissing: options.linearMissing === true,
          ...(options.questionAnswers ? { questionAnswers: options.questionAnswers } : {}),
          ...(options.sessionMessages ? { sessionMessages: options.sessionMessages } : {}),
          ...(options.needsInput ? { needsInput: options.needsInput } : {}),
          ...(options.findingIssues ? { findingIssues: options.findingIssues } : {}),
          ...(options.readLinearArtifact ? { readLinearArtifact: options.readLinearArtifact } : {}),
          ...(options.linearSessionStarterFor
            ? { linearSessionStarterFor: options.linearSessionStarterFor }
            : {}),
          ...(options.startLinearSession ? { startLinearSession: options.startLinearSession } : {}),
          ...(options.agentSettings
            ? { agentSettings: { ...options.agentSettings, csrfToken } }
            : {}),
          ...(options.skillSettings ? { skillSettings: options.skillSettings } : {}),
          ...(db ? { db } : {}),
          ...(store ? { store } : {}),
          ...(statusEnv ? { statusEnv } : {}),
          ...(options.checkActivity ? { checkActivity: options.checkActivity } : {}),
          ...(closeoutHome ? { closeoutHome } : {}),
          readAgentTranscript: options.readAgentTranscript,
          ...(evidenceRoot ? { evidenceRoot } : {}),
          ...(options.evidenceDir ? { evidenceDir: options.evidenceDir } : {}),
          ...(options.evidenceObjects ? { evidenceObjects: options.evidenceObjects } : {}),
          ...(options.closeoutEvidence ? { closeoutEvidence: options.closeoutEvidence } : {}),
          ...(options.workFiles ? { workFiles: options.workFiles } : {}),
          ...(options.visualReviewChanges
            ? { visualReviewChanges: options.visualReviewChanges }
            : {}),
        }))();
      const observed = observeRequest(metrics, request, operation);
      requests.add(observed);
      return observed.finally(() => requests.delete(observed));
    },
    error(error: unknown) {
      journalCaught(error, "serve.startServer.fetch", null);
      return new Response("Internal Server Error", { status: 500 });
    },
  };
  const inherited = options.server === undefined ? undefined : serverStates.get(options.server);
  if (inherited) serverStates.delete(options.server!);
  const server = inherited?.live() ?? options.server ?? Bun.serve(serveOptions);
  if (options.server) server.reload(serveOptions);
  const fixedOrigin = { protocol: server.protocol, hostname: server.hostname, port: server.port };
  for (const key of ["protocol", "hostname", "port"] as const)
    Object.defineProperty(server, key, {
      configurable: true,
      enumerable: true,
      get: () => fixedOrigin[key],
    });
  const stop = server.stop.bind(server);
  const stopServer = (target: Bun.Server<undefined>, closeActiveConnections?: boolean) =>
    target === server ? stop(closeActiveConnections) : target.stop(closeActiveConnections);
  let current = server;
  const draining = inherited?.draining ?? new Set<Bun.Server<undefined>>();
  let tlsReloads = Promise.resolve();
  const reloadTls = (tls: { key: string; cert: string }): Promise<void> => {
    if (!options.tls) return Promise.reject(new Error("Server does not serve TLS."));
    const operation = tlsReloads.then(async () => {
      if (stopping) throw new Error("Server is stopping.");
      const old = current;
      const listenPort = old.port ?? serveOptions.port;
      let next: Bun.Server<undefined>;
      try {
        next = Bun.serve({ ...serveOptions, port: listenPort, tls });
      } catch (error) {
        journal(
          `TLS certificate reload failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        throw error;
      }
      current = next;
      draining.add(old);
      const drained = () => draining.delete(old);
      void Promise.resolve(stopServer(old, false)).then(drained, (error: unknown) => {
        journalCaught(error, "serve.reloadTls.stopOld", null);
        drained();
      });
    });
    tlsReloads = operation.catch(() => undefined);
    return operation;
  };
  server.stop = async (closeActiveConnections) => {
    stopping = true;
    await Promise.allSettled(
      [current, ...draining].map((target) => stopServer(target, closeActiveConnections)),
    );
    await Promise.allSettled([...requests]);
  };
  serverStates.set(server, {
    live: () => current,
    draining,
  });
  return withReloadTls(server, reloadTls);
}

function closedResponse(request: Request, reason: string): Response | null {
  const { pathname } = new URL(request.url);
  if (pathname === "/health" && request.method === "GET") return null;
  const init = { status: 503, headers: { "cache-control": "no-store" } };
  return pathname.startsWith("/api/")
    ? Response.json({ error: reason }, init)
    : new Response(`${reason}\n`, init);
}

function publicRequest(request: Request): Request {
  const url = new URL(request.url);
  if (url.protocol !== "http:") return request;
  url.protocol = "https:";
  return new Request(url.href, request);
}

type Secrets = {
  health: ReturnType<typeof createHealthReport>;
  ip?: string | null;
  workspaceAccess?: WorkspaceAccess | null;
  runnerHostEnrollment?: ServerOptions["runnerHostEnrollment"];
  agentAccounts?: ServerOptions["agentAccounts"];
  localRepositories?: ServerOptions["localRepositories"];
  runnerModels?: ServerOptions["runnerModels"];
  installedAgents?: ServerOptions["installedAgents"];
  runnerControl?: ServerOptions["runnerControl"];
  storageUsage?: ServerOptions["storageUsage"];
  telemetry?: ServerOptions["telemetry"];
  probeCollection?: ServerOptions["probeCollection"];
  vmProviderChecks?: ServerOptions["vmProviderChecks"];
  vmPluginCatalogue?: ServerOptions["vmPluginCatalogue"];
  doctor?: ServerOptions["doctor"];
  deployLag?: ServerOptions["deployLag"];
  linearAlerts?: ServerOptions["linearAlerts"];
  costs?: ServerOptions["costs"];
  costExportStorage?: ServerOptions["costExportStorage"];
  costExporter?: ServerOptions["costExporter"];
  hootInstalled?: ServerOptions["hootInstalled"];
  executionControls?: ServerOptions["executionControls"];
  readRepositoryAccess?: ServerOptions["readRepositoryAccess"];
  mcpWrites?: McpWorkControl | null;
  linkAsks?: ServerOptions["linkAsks"];
  linearPath?: ServerOptions["linearPath"];
  linearMissing: boolean;
  questionAnswers?: ServerOptions["questionAnswers"];
  sessionMessages?: ServerOptions["sessionMessages"];
  needsInput?: ServerOptions["needsInput"];
  findingIssues?: ServerOptions["findingIssues"];
  linearWebhookSecret: () => Promise<string | null>;
  codeHost?: ServerCodeHost;
  issueIntake?: Pick<IssueIntake, "handleWebhook">;
  issueSources?: ServerOptions["issueSources"];
  linearUsage?: (() => Promise<LinearUsage>) | undefined;
  dashboardNow?: ServerOptions["dashboardNow"];
  issueVmDebug?: IssueVmDebug;
  issueVmProviders?: ServerOptions["issueVmProviders"];
  pluginSetup?: ServerOptions["pluginSetup"];
  riskApproval?: ServerOptions["riskApproval"];
  riskSettingsChanged?: ServerOptions["riskSettingsChanged"];
  eventWebhook?: (workspace: string, name: string, request: Request) => Promise<Response>;
  webhooks: boolean;
  csrfToken: string;
  readLinearArtifact?: ReadLinearArtifact;
  startLinearSession?: StartLinearSession;
  linearSessionStarterFor?: ServerOptions["linearSessionStarterFor"];
  agentSettings?: ServerOptions["agentSettings"] & { csrfToken: string };
  skillSettings?: ServerOptions["skillSettings"];
  db?: Db;
  store?: Db;
  statusEnv?: Record<string, string | undefined>;
  closeoutHome?: string;
  readAgentTranscript?: StatusServerOptions["readAgentTranscript"];
  checkActivity?: LiveStatusOptions["checkActivity"];
  evidenceRoot?: string;
  evidenceDir?: string;
  evidenceObjects?: EvidenceObjects;
  closeoutEvidence?: EvidenceStorage;
  workFiles?: WorkFileStorage;
  visualReviewChanges?: VisualReviewChanges;
};

async function route(request: Request, secrets: Secrets): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (request.method === "GET" && path === "/health") {
    const report = await secrets.health();
    return Response.json(report, {
      status: report.ok ? 200 : 503,
      headers: { "cache-control": "no-store" },
    });
  }
  if (path === "/api/runner-enrollments" && secrets.runnerHostEnrollment !== undefined)
    return secrets.runnerHostEnrollment(request);
  const setupHeaders = path === SETUP_API_PATH ? { "cache-control": "no-store" } : undefined;
  if (setupHeaders && !secrets.workspaceAccess)
    return Response.json({ error: "Sign in to Paws." }, { status: 401, headers: setupHeaders });
  if (secrets.workspaceAccess === null && !path.startsWith("/webhooks")) {
    if (isDashboardPage(path)) {
      const page = await handleStatusRequest(request, {});
      if (page !== null) return page;
    }
    return Response.json(
      { error: "Paws workspace access is not ready. Check the Linear app installation." },
      { status: 503 },
    );
  }
  const workspace =
    secrets.workspaceAccess?.mode === "local"
      ? { ...secrets.workspaceAccess, origin: new URL(request.url).origin }
      : (secrets.workspaceAccess ?? undefined);
  let csrfToken = secrets.csrfToken;
  let sessionIds: readonly string[] | undefined;
  let principal: WorkspacePrincipal | undefined;
  if (workspace !== undefined) {
    const auth = await workspace.handle(request, { ip: secrets.ip ?? null });
    if (auth !== null) return auth;
    if (isDashboardPath(path) && secrets.store !== undefined) {
      const access = await secrets.store.run((q) =>
        requestWorkspaceSessionSteps(q, request, Date.now()),
      );
      if (access !== null) csrfToken = access.session.csrfToken;
    }
    if (
      (path === "/api/workspaces/github-app" ||
        path === "/api/workspaces/github-app/webhook-secret" ||
        path === "/api/workspaces/github-connect" ||
        path === "/api/workspaces/github-setup" ||
        path === "/auth/github-app/callback") &&
      secrets.store
    ) {
      let signedIn;
      try {
        signedIn = await workspace.authenticate(request);
      } catch (caughtError1) {
        journalCaught(caughtError1, "serve.route.authenticate", null);
        return Response.json({ error: "Workspace access could not be verified." }, { status: 503 });
      }
      return connectCodeHost(request, secrets.store, workspace.origin, signedIn, secrets.codeHost);
    }
    if (path.startsWith("/api/")) {
      let access;
      try {
        access = await workspace.authenticate(request);
      } catch (caughtError2) {
        journalCaught(caughtError2, "serve.route.authenticate", null);
        return Response.json({ error: "Workspace access could not be verified." }, { status: 503 });
      }
      if (access === null || secrets.store === undefined)
        return Response.json({ error: "Sign in to Paws." }, { status: 401, headers: setupHeaders });
      const { store } = secrets;
      const selected =
        new URL(request.url).searchParams.get("workspaceId") ??
        request.headers.get("x-paws-workspace");
      if (selected !== null && selected !== access.principal.workspaceId) {
        const denied = {
          workspaceId: access.principal.workspaceId,
          userId: access.principal.userId,
          action: "access.denied",
          subject: path,
          now: Date.now(),
        };
        await store.run((q) => auditWorkspaceAccessSteps(q, denied));
        return Response.json({ error: "Workspace access denied." }, { status: 403 });
      }
      if (path === "/api/settings/issue-sources/identities" && request.method === "GET") {
        const { workspaceId, userId } = access.principal;
        const sources = (await secrets.issueSources?.identities(workspaceId, userId)) ?? [];
        return Response.json({ sources }, { headers: { "Cache-Control": "no-store" } });
      }
      const privileged =
        (path.startsWith("/api/settings/") &&
          !(
            (path === ISSUE_VM_MEMBERS_PATH ||
              path === ISSUE_VM_ORDER_PATH ||
              path === ISSUE_VM_SPEND_PATH ||
              path === "/api/settings/agents" ||
              path === PLUGINS_SETTINGS_PATH ||
              path === EXPERIMENTAL_SETTINGS_PATH ||
              path === ITEM_LIMIT_SETTINGS_PATH) &&
            request.method === "GET"
          ) &&
          !(
            path.startsWith(ISSUE_SOURCES_PATH + "/") &&
            /^\/[a-z][a-z0-9-]*\/(link|unlink|callback)$/.test(
              path.slice(ISSUE_SOURCES_PATH.length),
            )
          ) &&
          path !== LINEAR_SESSION_SETTINGS_PATH) ||
        (path === "/api/linear/sessions" && request.method !== "GET");
      const unsafe = !["GET", "HEAD", "OPTIONS"].includes(request.method);
      if (
        (privileged && !isWorkspaceAdmin(access.principal.role)) ||
        (unsafe &&
          (request.headers.get("origin") !== workspace.origin ||
            !validWorkspaceCsrf(request, access.session)))
      ) {
        const denied = {
          workspaceId: access.principal.workspaceId,
          userId: access.principal.userId,
          action: "access.denied",
          subject: path,
          now: Date.now(),
        };
        await store.run((q) => auditWorkspaceAccessSteps(q, denied));
        return Response.json(
          { error: "Workspace administration and a valid CSRF token are required." },
          { status: 403 },
        );
      }
      if (path === "/api/settings/helpers") {
        const { home } = loadRuntime(secrets.statusEnv ?? process.env).env;
        return manageHelpers(request, access.principal, {
          store,
          secretsDir: pawsPaths(home).secretsDir,
        });
      }
      if (path === WEBHOOK_SETUP_SETTINGS_PATH) {
        const runtime = loadRuntime(secrets.statusEnv ?? process.env);
        return manageWebhookSetup(request, {
          store,
          principal: access.principal,
          secretsDir: pawsPaths(runtime.env.home).secretsDir,
        });
      }
      if (path === WORKSPACE_WEBHOOKS_PATH || path.startsWith(WORKSPACE_WEBHOOKS_PATH + "/")) {
        const runtime = loadRuntime(secrets.statusEnv ?? process.env);
        return manageWorkspaceWebhooks(request, {
          store,
          principal: access.principal,
          secretsDir: pawsPaths(runtime.env.home).secretsDir,
          hoot: secrets.hootInstalled ?? false,
        });
      }
      if (path === "/api/workspaces/github-integration" && secrets.db) {
        const { codeHost } = secrets;
        return (await handleWorkspaceGitHubIntegration(request, {
          store: secrets.db,
          principal: access.principal,
          session: access.session,
          origin: workspace.origin,
          now: Date.now,
          check: async (repository, signal) =>
            (await codeHost?.check(repository, "write", signal)) ?? false,
        }))!;
      }
      csrfToken = access.session.csrfToken;
      principal = access.principal;
      const { workspaceId, userId } = access.principal;
      if (path === SETUP_API_PATH) {
        if (request.method !== "GET")
          return Response.json(
            { error: "Method not allowed" },
            { status: 405, headers: setupHeaders },
          );
        const admin = isWorkspaceAdmin(principal.role);
        const providers = secrets.issueVmProviders?.() ?? [];
        const plugins = await secrets.pluginSetup?.();
        const at = (secrets.dashboardNow?.() ?? new Date()).getTime();
        const setup = await store.run(function* (q): Steps<SetupResponse> {
          const facts = yield* viewerSetupFactsSteps(q, workspaceId, userId, admin);
          const viewer = { workspaceId, memberUserId: userId, at };
          return {
            role: admin ? "admin" : "member",
            ...facts,
            ...((yield* storedWorkspaceModeSteps(q)) === "local" ? { local: true } : {}),
            // Why: Work that only waits for the first agent still needs the first steps. A Paws that has already run work keeps its plugins through the Plugins page, not the first steps.
            ...(plugins && !(yield* hasRunWorkSteps(q)) ? { plugins } : {}),
            ...((yield* workspacePayerSteps(q, workspaceId)) === "workspace"
              ? { workspacePays: true }
              : yield* viewerAccountNeedsSteps(q, workspaceId, userId)),
            issueVms: yield* canCreateIssueVmSteps(q, { ...viewer, providers }),
            issueVmAllowance: (yield* issueVmAllowanceSteps(q, viewer)) > 0,
            ...(admin ? { helperKey: yield* hasHelperKeySteps(q, workspaceId) } : {}),
          };
        });
        return Response.json(setup, { headers: setupHeaders });
      }
      if (path === MCP_CONNECTIONS_API_PATH || path.startsWith(`${MCP_CONNECTIONS_API_PATH}/`)) {
        const response = await handleMcpConnectionsRequest(request, {
          store,
          principal: access.principal,
          now: Date.now,
          ...(secrets.readRepositoryAccess ? { readRepository: secrets.readRepositoryAccess } : {}),
        });
        if (response !== null) return response;
      }
      if (isMcpWritesPath(path))
        return (await handleMcpWritesRequest(request, {
          control: secrets.mcpWrites ?? null,
          principal: access.principal,
        }))!;
      if (path === ISSUE_VM_DEBUG_PATH)
        return secrets.issueVmDebug
          ? secrets.issueVmDebug(
              request,
              { principal, origin: workspace.origin, csrfToken: access.session.csrfToken },
              async () => {
                const clientId = await workspace.clientId();
                return store.run((q) => workspaceSessionIdsSteps(q, workspaceId, userId, clientId));
              },
            )
          : Response.json({ error: "Issue VM diagnostics are not configured." }, { status: 404 });
      const clientId = await workspace.clientId();
      sessionIds = await store.run((q) =>
        workspaceSessionIdsSteps(q, workspaceId, userId, clientId),
      );
      if (path === "/api/questions/preview") {
        if (request.method !== "POST" || !sameToken(request.headers.get("x-paws-csrf"), csrfToken))
          return new Response(null, { status: 403 });
        const data = await readJson(request).catch(() => null);
        if (
          !data ||
          typeof data !== "object" ||
          !("itemId" in data) ||
          typeof data.itemId !== "string" ||
          !("runId" in data) ||
          typeof data.runId !== "string" ||
          !("head" in data) ||
          typeof data.head !== "string" ||
          !("url" in data) ||
          typeof data.url !== "string"
        )
          return new Response(null, { status: 400 });
        const ok = await approvePreview(
          store,
          { workspaceId, userId, sessionIds },
          { itemId: data.itemId, runId: data.runId, url: data.url, head: data.head },
        );
        return Response.json({ ok }, { status: ok ? 200 : 409 });
      }
      if (path === "/api/execution-controls" && secrets.executionControls !== undefined) {
        const response = await secrets.executionControls(request, access.principal, sessionIds);
        if (response !== null) return response;
      }
      if (path === ISSUE_VMS_PATH)
        return handleIssueVmListRequest(
          request,
          store,
          access.principal,
          sessionIds,
          secrets.vmPluginCatalogue?.() ?? undefined,
        );
      if (isVmHostPath(path))
        return (await handleVmHostRequest(request, { db: store, principal: access.principal }))!;
      if (path === VM_HOSTS_PATH)
        return (await handleVmHostsListRequest(request, {
          db: store,
          principal: access.principal,
        }))!;
      if (path.startsWith("/api/runners/agent-accounts") && secrets.agentAccounts !== undefined) {
        const response = await secrets.agentAccounts(request, access.principal);
        if (response !== null) return response;
      }
      if (path === AGENTS_API_PATH && secrets.installedAgents) {
        const { off } = await store.run((q) => workspacePluginSwitchesSteps(q, workspaceId));
        return handleInstalledAgentsRequest(request, access.principal, () =>
          secrets.installedAgents!().filter(
            (agent) => !off.includes("agent-provider:" + agent.definition.name),
          ),
        );
      }
      if (path === "/api/runners/models" && secrets.runnerModels !== undefined)
        return secrets.runnerModels(request, access.principal);
      if (path.startsWith("/api/runners") && secrets.runnerControl !== undefined) {
        const response = await secrets.runnerControl(request, access.principal, sessionIds);
        if (response !== null) return response;
      }
      if (path === LOCAL_CHANGE_PATH)
        return handleLocalChangeRequest(request, {
          folders: secrets.localRepositories,
          principal: access.principal,
          session: access.session,
        });
      if (isLocalRepositoriesPath(path))
        return handleLocalRepositoriesRequest(request, {
          folders: secrets.localRepositories,
          principal: access.principal,
          session: access.session,
        });
      if (path === WORK_ARCHIVE_PATH) {
        const response = await createWorkArchiveRoute({ db: store })(request, {
          principal: access.principal,
          session: access.session,
          origin: workspace.origin,
          sessionIds,
        });
        if (response !== null) {
          if (response.status === 200) dashboardResources.clear();
          return response;
        }
      }
      if (
        path === WORK_API_PATH ||
        path === WORK_PROPOSALS_PATH ||
        path === WORK_TEMPLATES_PATH ||
        path.startsWith(`${WORK_TEMPLATES_PATH}/`) ||
        isWorkSchedulesPath(path)
      )
        return (await handleWorkRequest(request, {
          store,
          principal: access.principal,
          session: access.session,
          sessionIds,
          ...(secrets.workFiles ? { files: workFormFiles(store, secrets.workFiles) } : {}),
          machineReady: (q, member) =>
            canCreateIssueVmSteps(q, {
              workspaceId: member.workspaceId,
              memberUserId: member.userId,
              providers: secrets.issueVmProviders?.() ?? [],
              at: (secrets.dashboardNow?.() ?? new Date()).getTime(),
            }),
        }))!;
      if (path === WORK_RELATIONS_API_PATH)
        return (await createWorkRelationsRoute({ db: store })(request, {
          principal: access.principal,
          session: access.session,
          origin: workspace.origin,
          sessionIds,
        }))!;
      if (isWorkFilesPath(path))
        return (await handleWorkFilesRequest(request, {
          store,
          storage: secrets.workFiles,
          principal: access.principal,
          sessionIds: sessionIds.filter((id) => id.startsWith("item:")),
        }))!;
      if (path === "/api/notebooks" || path.startsWith("/api/notebooks/")) {
        const response = await createNotebookHttp({
          db: store,
        })(request, access.principal);
        if (response !== null) return response;
      }
      if (path === FOLLOW_UP_START_PATH || path === FOLLOW_UP_DISMISS_PATH) {
        const response = await createFollowUpRoute({ db: store })(request, {
          principal: access.principal,
          session: access.session,
          origin: workspace.origin,
          sessionIds,
        });
        if (response !== null) return response;
      }
      if (path === FINDING_ISSUE_PATH && secrets.findingIssues !== undefined) {
        const response = await secrets.findingIssues(request, {
          principal: access.principal,
          session: access.session,
          origin: workspace.origin,
          sessionIds,
        });
        if (response !== null) return response;
      }
    }
  }
  if (path === "/api/link-asks" && secrets.linkAsks !== undefined) {
    const response = await secrets.linkAsks(request, principal, sessionIds);
    if (response !== null) return response;
  }
  if (path === "/api/questions/answer" && secrets.questionAnswers !== undefined) {
    const response = await secrets.questionAnswers(request, principal, sessionIds);
    if (response !== null) return response;
  }
  if (path === "/api/session/messages" && secrets.sessionMessages !== undefined) {
    const response = await secrets.sessionMessages(request, principal, sessionIds);
    if (response !== null) return response;
  }
  if (
    (path === "/api/needs-input" || path === "/api/needs-input/seen") &&
    secrets.needsInput !== undefined
  ) {
    const response = await secrets.needsInput(request, principal, sessionIds);
    if (response !== null) return response;
  }
  if (path === VISUAL_REVIEW_CHANGES_PATH) {
    if (!secrets.db || !secrets.evidenceDir || !secrets.visualReviewChanges)
      return Response.json({ error: "Not found." }, { status: 404 });
    return (await handleVisualReviewChanges(request, {
      store: secrets.store ?? secrets.db,
      root: secrets.evidenceDir,
      objects: secrets.evidenceObjects,
      principal,
      sessionIds,
      submit: secrets.visualReviewChanges,
    }))!;
  }
  if (path === FINDING_GROUPS_API_PATH) {
    if (!secrets.store) return Response.json({ error: "Not found." }, { status: 404 });
    return (await handleFindingGroupsRequest(request, {
      saveGroup: saveFindingGroupSteps,
      ...(workspace ? { clientId: await workspace.clientId() } : {}),
      store: secrets.store,
      ...(principal ? { principal } : {}),
      ...(sessionIds ? { sessionIds } : {}),
    }))!;
  }
  if (path === FINDINGS_API_PATH) {
    if (secrets.store === undefined) return Response.json({ error: "Not found." }, { status: 404 });
    return (await handleFindingsRequest(request, {
      store: secrets.store,
      ...(principal === undefined ? {} : { principal }),
      ...(sessionIds === undefined ? {} : { sessionIds }),
    }))!;
  }
  if (isEvidenceFilePath(path)) {
    if (secrets.db === undefined || secrets.evidenceDir === undefined)
      return Response.json({ error: "Not found." }, { status: 404 });
    return (await handleEvidenceRequest(request, {
      store: secrets.store ?? secrets.db,
      root: secrets.evidenceDir,
      objects: secrets.evidenceObjects,
      sessionIds,
    }))!;
  }
  if (path === "/api/runners" && request.method === "GET" && !secrets.runnerControl)
    return Response.json({
      runners: [],
      setupRequired: true,
      workspaceReady: workspace !== undefined,
    });
  if (path === SKILL_SETTINGS_PATH && secrets.skillSettings && secrets.store) {
    const store = secrets.store;
    return (await handleSkillSettingsRequest(request, {
      ...secrets.skillSettings,
      workspaceId: principal?.workspaceId,
      store,
      csrfToken,
      ...(principal === undefined ? {} : { role: principal.role }),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId: principal?.workspaceId ?? null,
          userId: principal?.userId ?? null,
          action,
          subject,
          now: Date.now(),
        }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (path === AGENT_UPDATE_SETTINGS_PATH && secrets.store) {
    const store = secrets.store;
    return (await handleAgentUpdateSettingsRequest(request, {
      store,
      csrfToken,
      ...(principal === undefined ? {} : { role: principal.role }),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId: principal?.workspaceId ?? null,
          userId: principal?.userId ?? null,
          action,
          subject,
          now: Date.now(),
        }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (path === FINDING_SETTINGS_PATH && secrets.store) {
    const store = secrets.store;
    const workspaceId = principal?.workspaceId ?? (await store.run(firstWorkspaceIdSteps));
    if (!workspaceId) return Response.json({ error: "Set up a workspace first." }, { status: 404 });
    const home = secrets.agentSettings?.home;
    return (await handleFindingSettingsRequest(request, {
      store,
      csrfToken,
      workspaceId,
      ...(home === undefined ? {} : { home }),
      ...(principal === undefined ? {} : { role: principal.role }),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId: principal?.workspaceId ?? null,
          userId: principal?.userId ?? null,
          action,
          subject,
          now: Date.now(),
        }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (
    (path === ISSUE_SOURCES_PATH || path.startsWith(`${ISSUE_SOURCES_PATH}/`)) &&
    secrets.issueSources &&
    secrets.store
  ) {
    const store = secrets.store;
    if (principal === undefined || workspace === undefined)
      return Response.json({ error: "Sign in to Paws." }, { status: 401 });
    const { workspaceId, userId } = principal;
    return (await handleIssueSourceRequest(request, {
      memberOnly: !isWorkspaceAdmin(principal.role),
      sources: secrets.issueSources,
      workspaceId,
      userId,
      csrfToken,
      origin: workspace.origin,
      integrationsPath: dashboardPath("/workspace/integrations"),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId,
          userId,
          action,
          subject,
          now: Date.now(),
        }),
    }))!;
  }
  if ((path === METRICS_PATH || path === METRICS_STAGES_PATH) && secrets.store)
    return (await handleMetricsRequest(request, {
      store: secrets.store,
      ...(principal === undefined ? {} : { role: principal.role }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  if ((path === STORAGE_USAGE_PATH || path === STORAGE_USAGE_REFRESH_PATH) && secrets.storageUsage)
    return (await handleStorageUsageRequest(request, {
      usage: secrets.storageUsage,
      csrfToken,
      ...(principal === undefined ? {} : { role: principal.role }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  if (costExportPath(path) && secrets.store)
    return handleCostExportRequest(
      request,
      secrets.store,
      loadRuntime(secrets.statusEnv ?? process.env).env.home,
      principal,
      csrfToken,
      workspace?.origin,
      secrets.costExportStorage ?? null,
      secrets.costExporter ?? null,
    );
  if (path === MODEL_PRICES_PATH && secrets.store)
    return handleModelPricesRequest(
      request,
      secrets.store,
      principal,
      csrfToken,
      workspace?.origin,
    );
  if (path === COST_BUDGET_PATH && secrets.store)
    return handleCostBudgetRequest(request, secrets.store, principal, csrfToken, workspace?.origin);
  if (path === ALERT_DESTINATIONS_PATH && secrets.store) {
    const runtime = loadRuntime(secrets.statusEnv ?? process.env);
    return handleAlertDestinationsRequest(request, {
      store: secrets.store,
      secretsDir: pawsPaths(runtime.env.home).secretsDir,
      origin: runtime.publicUrl ?? "http://127.0.0.1:8787",
      principal,
      csrfToken,
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    });
  }
  if (path === RUNNER_PRICES_PATH && secrets.store)
    return handleRunnerPricesRequest(
      request,
      secrets.store,
      principal,
      csrfToken,
      workspace?.origin,
    );
  if (path === "/api/settings/probes/collect" && secrets.probeCollection && secrets.store) {
    const workspaceId = principal?.workspaceId ?? (await secrets.store.run(firstWorkspaceIdSteps));
    if (!workspaceId) return Response.json({ error: "Set up a workspace first." }, { status: 404 });
    return secrets.probeCollection(request, {
      csrfToken,
      workspaceId,
      ...(principal === undefined ? {} : { role: principal.role, userId: principal.userId }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    });
  }
  if ((path === STORAGE_SETTINGS_PATH || path === STORAGE_CHECK_PATH) && secrets.store) {
    const store = secrets.store;
    return (
      (await handleStorageSettingsRequest(request, {
        home: loadRuntime(secrets.statusEnv ?? process.env).env.home,
        csrfToken,
        store,
        ...(principal === undefined ? {} : { role: principal.role }),
        audit: (action, subject) =>
          auditWorkspaceAccess(store, {
            workspaceId: principal?.workspaceId ?? null,
            userId: principal?.userId ?? null,
            action,
            subject,
            now: Date.now(),
          }),
        ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
      })) ?? Response.json({ error: "Not found" }, { status: 404 })
    );
  }
  if (
    (path === TELEMETRY_SETTINGS_PATH || path === TELEMETRY_CHECK_PATH) &&
    secrets.store &&
    secrets.telemetry
  ) {
    const store = secrets.store;
    return (await handleTelemetrySettingsRequest(request, {
      home: loadRuntime(secrets.statusEnv ?? process.env).env.home,
      store,
      telemetry: secrets.telemetry,
      csrfToken,
      ...(principal === undefined ? {} : { role: principal.role }),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId: principal?.workspaceId ?? null,
          userId: principal?.userId ?? null,
          action,
          subject,
          now: Date.now(),
        }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (path === "/api/costs" && secrets.costs) return secrets.costs(request, principal);
  if (path === ALERTS_PATH && secrets.store) {
    if (request.method !== "GET")
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    if (principal !== undefined && !isWorkspaceAdmin(principal.role))
      return Response.json({ error: "Workspace admin required." }, { status: 403 });
    const home = secrets.agentSettings?.home;
    const agents = home === undefined ? undefined : resolveAgentProfiles(loadSettings(home));
    return Response.json([
      ...((await secrets.linearAlerts?.()) ?? []),
      ...(await readAlerts(
        secrets.store,
        Date.now(),
        secrets.deployLag,
        agents,
        principal?.workspaceId,
      )),
    ]);
  }
  if (path === "/api/settings/doctor" && secrets.doctor) {
    if (request.method !== "GET")
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    if (principal !== undefined && !isWorkspaceAdmin(principal.role))
      return Response.json({ error: "Workspace admin required." }, { status: 403 });
    return Response.json({
      checks: await secrets.doctor({ workspaceId: principal?.workspaceId ?? null }),
    });
  }
  if (secrets.linearMissing && LINEAR_SETTINGS_PATHS.includes(path))
    return Response.json({ error: "This Paws has no Linear plugin." }, { status: 404 });
  if (
    (path === LINEAR_WEBHOOK_SECRET_SETTINGS_PATH || path === LINEAR_CLIENT_SETTINGS_PATH) &&
    secrets.store
  ) {
    const store = secrets.store;
    const handler =
      path === LINEAR_CLIENT_SETTINGS_PATH
        ? handleLinearClientSettingsRequest
        : handleLinearWebhookSecretSettingsRequest;
    return (await handler(request, {
      store,
      home: loadRuntime(secrets.statusEnv ?? process.env).env.home,
      csrfToken,
      env: secrets.statusEnv ?? process.env,
      ...(principal === undefined ? {} : { role: principal.role }),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId: principal?.workspaceId ?? null,
          userId: principal?.userId ?? null,
          action,
          subject,
          now: Date.now(),
        }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (path === RUNNER_VM_KEYS_SETTINGS_PATH && secrets.store) {
    const store = secrets.store;
    return (await handleRunnerVmKeysSettingsRequest(request, {
      ...(secrets.vmPluginCatalogue ? { pluginCatalogue: secrets.vmPluginCatalogue } : {}),
      home: loadRuntime(secrets.statusEnv ?? process.env).env.home,
      csrfToken,
      store,
      ...(secrets.vmProviderChecks ? { checks: secrets.vmProviderChecks } : {}),
      ...(principal === undefined ? {} : { role: principal.role }),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId: principal?.workspaceId ?? null,
          userId: principal?.userId ?? null,
          action,
          subject,
          now: Date.now(),
        }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (
    (path === VM_PROVIDERS_SETTINGS_PATH || path === VM_PROVIDERS_CHECK_PATH) &&
    secrets.agentSettings &&
    secrets.store &&
    secrets.vmProviderChecks
  ) {
    const store = secrets.store;
    return (await handleVmProvidersSettingsRequest(request, {
      home: secrets.agentSettings.home,
      store,
      checks: secrets.vmProviderChecks,
      ...(secrets.vmPluginCatalogue ? { pluginCatalogue: secrets.vmPluginCatalogue } : {}),
      csrfToken,
      ...(principal === undefined
        ? {}
        : { role: principal.role, workspaceId: principal.workspaceId, userId: principal.userId }),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId: principal?.workspaceId ?? null,
          userId: principal?.userId ?? null,
          action,
          subject,
          now: Date.now(),
        }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (isIssueVmGrantPath(path) && secrets.store && principal) {
    return (await handleIssueVmGrantRequest(request, {
      db: secrets.store,
      principal,
      csrfToken,
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (path === ISSUE_VM_SETTINGS_PATH && secrets.agentSettings && secrets.store) {
    const store = secrets.store;
    return (await handleIssueVmSettingsRequest(request, {
      home: secrets.agentSettings.home,
      csrfToken,
      ...(principal === undefined ? {} : { role: principal.role }),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId: principal?.workspaceId ?? null,
          userId: principal?.userId ?? null,
          action,
          subject,
          now: Date.now(),
        }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }

  if (path === REQUIRED_ACCOUNTS_PATH && principal && secrets.agentSettings && secrets.store) {
    return handleRequiredAccountsRequest(request, {
      store: secrets.store,
      home: secrets.agentSettings.home,
      csrfToken,
      principal,
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    });
  }

  if (path === PLUGINS_SETTINGS_PATH && principal && secrets.agentSettings && secrets.store) {
    const { home, plugins } = secrets.agentSettings;
    return handlePluginSettings(request, {
      store: secrets.store,
      home,
      principal,
      csrfToken,
      plugins,
      trustedOrigin: workspace?.origin,
    });
  }
  if (path === PLUGIN_PACKAGES_PATH && principal && secrets.agentSettings?.pluginPackages)
    return secrets.agentSettings.pluginPackages(request, {
      principal,
      csrfToken,
      trustedOrigin: workspace?.origin,
    });
  if (path === "/api/settings/restart" && principal && secrets.agentSettings?.restart)
    return secrets.agentSettings.restart(request, {
      principal,
      csrfToken,
      trustedOrigin: workspace?.origin,
    });
  if (path === EXPERIMENTAL_SETTINGS_PATH && secrets.agentSettings && secrets.store) {
    const store = secrets.store;
    return (await handleExperimentalSettingsRequest(request, {
      home: secrets.agentSettings.home,
      csrfToken,
      ...(principal === undefined ? {} : { role: principal.role }),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId: principal?.workspaceId ?? null,
          userId: principal?.userId ?? null,
          action,
          subject,
          now: Date.now(),
        }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (path === LINEAR_SESSION_SETTINGS_PATH && secrets.agentSettings && secrets.store) {
    const store = secrets.store;
    return (await handleLinearSessionSettingsRequest(request, {
      home: secrets.agentSettings.home,
      csrfToken,
      store,
      workspaceId: principal?.workspaceId ?? null,
      userId: principal?.userId ?? null,
      ...(principal === undefined ? {} : { role: principal.role }),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId: principal?.workspaceId ?? null,
          userId: principal?.userId ?? null,
          action,
          subject,
          now: Date.now(),
        }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (path === ITEM_LIMIT_SETTINGS_PATH && secrets.agentSettings && secrets.store) {
    const store = secrets.store;
    return (await handleItemLimitSettingsRequest(request, {
      home: secrets.agentSettings.home,
      csrfToken,
      ...(principal === undefined ? {} : { role: principal.role }),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId: principal?.workspaceId ?? null,
          userId: principal?.userId ?? null,
          action,
          subject,
          now: Date.now(),
        }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (path === TIME_LIMIT_SETTINGS_PATH && secrets.agentSettings && secrets.store) {
    const store = secrets.store;
    return (await handleTimeLimitSettingsRequest(request, {
      home: secrets.agentSettings.home,
      csrfToken,
      ...(principal === undefined ? {} : { role: principal.role }),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId: principal?.workspaceId ?? null,
          userId: principal?.userId ?? null,
          action,
          subject,
          now: Date.now(),
        }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (path === HOOK_SETTINGS_PATH && secrets.store) {
    const store = secrets.store;
    return (await handleHookSettingsRequest(request, {
      ...secrets.skillSettings,
      store,
      csrfToken,
      ...(principal === undefined ? {} : { role: principal.role }),
      audit: (action, subject) =>
        auditWorkspaceAccess(store, {
          workspaceId: principal?.workspaceId ?? null,
          userId: principal?.userId ?? null,
          action,
          subject,
          now: Date.now(),
        }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (secrets.agentSettings) {
    const { upToDateRules, riskGate, ...agentSettings } = secrets.agentSettings;
    const repositoryNames = (store: Db) =>
      store.run((q) => listWorkspaceRepositoryNamesSteps(q, principal?.workspaceId));
    const shared = {
      ...agentSettings,
      csrfToken,
      ...(principal === undefined || secrets.store === undefined
        ? {}
        : {
            audit: (action: string, subject: string) =>
              auditWorkspaceAccess(secrets.store!, {
                workspaceId: principal!.workspaceId,
                userId: principal!.userId,
                action,
                subject,
                now: Date.now(),
              }),
          }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    };
    const settings =
      (await handleAgentSettingsRequest(request, {
        ...shared,
        ...(principal &&
          secrets.store && {
            workspaceChoice: {
              store: secrets.store,
              workspaceId: principal.workspaceId,
              userId: principal.userId,
            },
          }),
        ...(principal === undefined ? {} : { role: principal.role }),
      })) ??
      (await handleBriefSettingsRequest(request, {
        ...shared,
        readRunValues: async (identifier) =>
          (await shared.readRunValues?.(identifier, principal?.workspaceId)) ?? null,
        ...(path === BRIEF_SETTINGS_PATH && secrets.store
          ? {
              repos: [...(shared.repos ?? []), ...(await repositoryNames(secrets.store))],
            }
          : {}),
      })) ??
      (await handleMergeSettingsRequest(request, {
        ...shared,
        ...(principal === undefined
          ? {}
          : { role: principal.role, workspaceId: principal.workspaceId }),
        ...(secrets.riskSettingsChanged ? { changed: secrets.riskSettingsChanged } : {}),
        ...(secrets.store
          ? {
              store: secrets.store,
              hotFiles: (rule) => secrets.store!.run((q) => hotFilesSteps(q, Date.now(), rule)),
              overlapHolds: () => secrets.store!.run((q) => overlapHoldsSteps(q)),
            }
          : {}),
        ...(upToDateRules ? { upToDateRules } : {}),
        ...(riskGate ? { riskGate } : {}),
      }));
    if (settings !== null) return settings;
  }
  const closeoutItem = secrets.closeoutEvidence ? closeoutEvidenceItemOf(request) : null;
  if (closeoutItem !== null && secrets.db)
    await hydrateItemCloseoutEvidence(
      secrets.store ?? secrets.db,
      secrets.closeoutEvidence!,
      closeoutItem,
      sessionIds,
    ).catch((error: unknown) => journalCaught(error, "serve.hydrateItemCloseoutEvidence", null));
  const startLinearSession =
    path === "/api/linear/sessions" && principal && secrets.linearSessionStarterFor
      ? await secrets.linearSessionStarterFor(principal.workspaceId, secrets.startLinearSession)
      : secrets.startLinearSession;
  const status = await handleStatusRequest(request, {
    csrfToken,
    resourceCache: dashboardResources,
    ...(secrets.dashboardNow ? { now: secrets.dashboardNow } : {}),
    ...(sessionIds === undefined ? {} : { sessionIds }),
    ...(principal === undefined ? {} : { viewerId: principal.userId }),
    ...(principal === undefined
      ? {}
      : { viewer: { workspaceId: principal.workspaceId, userId: principal.userId } }),
    ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    ...(secrets.readLinearArtifact
      ? {
          readLinearArtifact: async (id: string, signal?: AbortSignal) => {
            if (sessionIds !== undefined) {
              const store = secrets.store!;
              const artifact = await store.run((q) => getArtifactSteps(q, id));
              const item =
                artifact === null
                  ? null
                  : await store.run((q) => getWorkItemSteps(q, artifact.itemId));
              if (item === null || !itemVisibleWith(item, sessionIds)) return null;
            }
            return secrets.readLinearArtifact!(id, signal);
          },
        }
      : {}),
    ...(startLinearSession ? { startLinearSession } : {}),
    ...(secrets.store
      ? {
          store: secrets.store,
          readAgentTranscript: secrets.readAgentTranscript,
          ...(secrets.linearUsage ? { linearUsage: secrets.linearUsage } : {}),
          ...(secrets.riskApproval ? { riskApproval: secrets.riskApproval } : {}),
          ...(secrets.statusEnv ? { env: secrets.statusEnv } : {}),
          ...(secrets.checkActivity ? { checkActivity: secrets.checkActivity } : {}),
          ...(secrets.closeoutHome
            ? {
                closeoutHome: secrets.closeoutHome,
                closeoutOutput: (record) =>
                  withCloseoutOutput(
                    secrets.store!,
                    closeoutLogStorage(secrets.closeoutHome!, secrets.evidenceObjects),
                    record,
                  ),
              }
            : {}),
          ...(secrets.evidenceRoot ? { evidenceRoot: secrets.evidenceRoot } : {}),
        }
      : {
          provider: fakeStatusProvider(),
          ...(secrets.statusEnv ? { env: secrets.statusEnv } : {}),
        }),
  });
  if (status !== null) {
    if (workspace === undefined) return status;
    const headers = new Headers(status.headers);
    for (const name of [...headers.keys()])
      if (name.toLowerCase().startsWith("access-control-")) headers.delete(name);
    return new Response(status.body, { status: status.status, headers });
  }
  if (path === "/webhooks" || path.startsWith("/webhooks/")) {
    if (request.method === "POST" && path === "/webhooks/github") {
      if (!secrets.codeHost) return new Response("not found", { status: 404 });
      return handleCodeHostWebhook(request, secrets.codeHost, { enabled: secrets.webhooks });
    }
    const source = /^\/webhooks\/events\/([a-zA-Z0-9_-]+)\/([a-z0-9-]+)$/.exec(path);
    if (source && request.method === "POST" && secrets.eventWebhook)
      return secrets
        .eventWebhook(source[1]!, source[2]!, request)
        .catch(() => new Response(null, { status: 503 }));
    const issueInstance = issueWebhookInstance(path);
    if (request.method === "POST" && issueInstance !== null && secrets.issueIntake) {
      try {
        return await secrets.issueIntake.handleWebhook(issueInstance, request);
      } catch (error) {
        journalCaught(error, "serve.route.issueWebhook", null);
        return Response.json({ ok: false, reason: "unavailable" }, { status: 503 });
      }
    }
    if (!secrets.webhooks) return new Response("not found", { status: 404 });
    if (request.method === "POST" && path === "/webhooks/linear" && secrets.linearPath) {
      try {
        return await secrets.linearPath.route(request);
      } catch (error) {
        journalCaught(error, "serve.route.linearWebhook", null);
        return Response.json({ ok: false, reason: "unavailable" }, { status: 503 });
      }
    }
    return new Response("not found", { status: 404 });
  }
  return new Response("not found", { status: 404 });
}

function* overlapHoldsSteps(q: Q): Steps<OverlapHoldView[]> {
  const holds: OverlapHoldView[] = [];
  for (const hold of yield* listItemHoldsSteps(q)) {
    if (hold.reason !== "overlap" || !hold.blockers.length) continue;
    const binding = yield* getWorkItemRepositorySteps(q, hold.itemId);
    if (!binding) continue;
    const item = yield* getWorkItemSteps(q, hold.itemId);
    holds.push({
      held: item?.key ?? hold.itemId,
      holder: hold.blockers[0]!,
      repository: repositoryIdOf(binding),
      files: hold.files ?? [],
    });
  }
  return holds;
}
