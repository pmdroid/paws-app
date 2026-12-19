import { manageWorkspaceWebhooks, WORKSPACE_WEBHOOKS_PATH } from "../workspace-webhooks";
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
import { journalCaught } from "../journal";
import { refreshStoredSecrets } from "../credentials";
import { throttleWebhookSecretRefresh } from "./webhook-secret-refresh";
import type { DoctorCheck } from "../doctor";
import { recordDuration } from "../metrics";
import { observeRequest, type RequestMetrics } from "./request-metrics";
import type { createCostsHandler } from "../costs";
import { ALERTS_PATH, readAlerts, type DeployLagCheck } from "../alerts";
import { createGitHubRepositorySetup } from "./github-repository-setup";
import { createHostedGitHubConnect } from "./github-connect";
import { createGitHubStatusCache, type GitHubStatusCache } from "./github-status-cache";
import {
  createInstallationRepositoryCache,
  refreshingInstallations,
  type InstallationRepositoryCache,
} from "./github-installation-cache";
import {
  acceptSlackInteraction,
  acceptSlackMention,
  type SlackChannelChat,
  acceptSlackMessageChange,
  acceptSlackSessionStop,
  createSlackAuth,
  slackCaller,
  createSlackChannelAccess,
  createSlackChannelApproval,
  createSlackConnect,
  createSlackLinkPage,
  createSlackLinks,
  createSlackRevocation,
  handleSlackWebhook,
} from "../slack";
import type { PublicTls } from "../deployment";
import { createGitHubInstallationCheck, createWorkspaceGitHubActivation } from "../auth";
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  gitHubWebhookSecret,
  gitHubWebhookSecrets,
  loadEnv,
  loadRuntime,
  loadSettings,
  readSlackAgentGate,
  resolveAgentProfiles,
  pawsPaths,
} from "../config";
import {
  SENTRY_CALLBACK_PATH,
  SENTRY_STATUS_PATH,
  SENTRY_WEBHOOK_PATH,
  sentryRoutes,
} from "../sentry";
import { handleGitHubWebhook, hasGitHubSignatureFormat, type GitHubWebhook } from "../github";
import {
  handleLinearWebhook,
  webhookChecksNeeded,
  type LinearUsage,
  type LinearWebhookDeps,
} from "../linear";
import {
  FINDING_ISSUE_PATH,
  fakeStatusProvider,
  FINDINGS_API_PATH,
  handleFindingsRequest,
  handleFindingGroupsRequest,
  FINDING_GROUPS_API_PATH,
  type FindingGroupServices,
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
  RUNNER_PACKAGES_SETTINGS_PATH,
  handleRunnerPackagesSettingsRequest,
  type RunnerPackagesSettingsOptions,
  handleBriefSettingsRequest,
  ALERT_SETTINGS_PATHS,
  FINDING_SETTINGS_PATH,
  AGENT_UPDATE_SETTINGS_PATH,
  handleAgentUpdateSettingsRequest,
  HOOK_SETTINGS_PATH,
  SKILL_SETTINGS_PATH,
  handleAgentSettingsRequest,
  handleMergeSettingsRequest,
  type MergeSettingsOptions,
  handleAlertSettingsRequest,
  handleFindingSettingsRequest,
  handleHookSettingsRequest,
  handleSkillSettingsRequest,
  handleMemberVmSettingsRequest,
  handleIssueVmSettingsRequest,
  ISSUE_VM_SETTINGS_PATH,
  SPLIT_SETTINGS_PATH,
  PLANNING_SETTINGS_PATH,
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
  handleSplitSettingsRequest,
  handlePlanningSettingsRequest,
  handleExperimentalSettingsRequest,
  handleLinearSessionSettingsRequest,
  LINEAR_SESSION_SETTINGS_PATH,
  handleGitHubAccessSettingsRequest,
  GITHUB_ACCESS_SETTINGS_PATH,
  handleCloseoutSummaryRequest,
  CLOSEOUT_SUMMARY_PATH,
  handleStorageSettingsRequest,
  STORAGE_CHECK_PATH,
  STORAGE_SETTINGS_PATH,
  handleTelemetrySettingsRequest,
  TELEMETRY_CHECK_PATH,
  TELEMETRY_SETTINGS_PATH,
  isMcpSettingsPath,
  handleMcpOrDatadogSettingsRequest,
  CONNECTIONS_SETTINGS_PATH,
  handleConnectionsSettingsRequest,
  homeConnections,
  SLACK_MODEL_SETTINGS_PATH,
  AWS_SETTINGS_PATH,
  forgetAwsSession,
  forgetDatadogTokens,
  handleAwsSettingsRequest,
  homeAwsSessions,
  handleSlackModelSettingsRequest,
  homeSlackModel,
  type TelemetrySettingsOptions,
  handleStorageCleanupRequest,
  handleStorageUsageRequest,
  handleMetricsRequest,
  METRICS_STAGES_PATH,
  METRICS_PATH,
  STORAGE_CLEANUP_PATH,
  STORAGE_USAGE_PATH,
  STORAGE_USAGE_REFRESH_PATH,
  MEMBER_VM_SETTINGS_PATH,
  TIME_LIMIT_SETTINGS_PATH,
  type AgentSettingsOptions,
  type BriefSettingsOptions,
  type StorageCleanupSettingsOptions,
  type StorageUsageSettingsOptions,
  type SkillSettingsOptions,
  type VmProviderCheckService,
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
  viewerSetupFactsSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import {
  handleWorkspaceGitHubIntegration,
  isWorkspaceAdmin,
  requestWorkspaceSessionSteps,
  validWorkspaceCsrf,
  type WorkspaceAccess,
  type WorkspaceClient,
  type WorkspacePrincipal,
} from "../workspace";
import { createNotebookHttp, type NotebookChannelAccess } from "../notebook";
import {
  canCreateIssueVmSteps,
  handleIssueVmGrantRequest,
  handleIssueVmListRequest,
  ISSUE_VMS_PATH,
  isIssueVmGrantPath,
  ISSUE_VM_MEMBERS_PATH,
  ISSUE_VM_SPEND_PATH,
} from "../issue-vm";
import type { IssueVmProvider, WorkspaceSession } from "../db";
import { isDashboardPage, isDashboardPath } from "../dashboard-links";
import {
  handleVmHostRequest,
  handleVmHostsListRequest,
  isVmHostPath,
  VM_HOSTS_PATH,
} from "../vm-hosts";

export type ServerOptions = {
  metrics?: RequestMetrics;
  findingGroups?: FindingGroupServices;
  server?: Bun.Server<undefined>;
  onboarding?: (request: Request, client: WorkspaceClient) => Promise<Response | null>;
  tls?: PublicTls;
  proxy?: boolean;
  workspaceAccess?: WorkspaceAccess | Promise<WorkspaceAccess>;
  /** `POST /api/runner-enrollments`, where a host enrolls itself with a member's token. */
  runnerHostEnrollment?: (request: Request) => Promise<Response>;
  agentAccounts?: (request: Request, principal: WorkspacePrincipal) => Promise<Response | null>;
  runnerModels?: (request: Request, principal: WorkspacePrincipal) => Promise<Response>;
  runnerControl?: (
    request: Request,
    principal: WorkspacePrincipal,
    sessionIds: readonly string[],
  ) => Promise<Response | null>;
  storageUsage?: StorageUsageSettingsOptions["usage"];
  storageCleanup?: StorageCleanupSettingsOptions["cleanup"];
  telemetry?: TelemetrySettingsOptions["telemetry"];
  probeCollection?: (
    request: Request,
    context: { csrfToken: string; workspaceId: string } & {
      [key in "role" | "userId" | "trustedOrigin"]?: string;
    },
  ) => Promise<Response>;
  vmProviderChecks?: VmProviderCheckService;
  doctor?: () => Promise<readonly DoctorCheck[]>;
  deployLag?: DeployLagCheck;
  costs?: ReturnType<typeof createCostsHandler>;
  costExportStorage?: CostExportStorage | null;
  retros?: (
    request: Request,
    principal: WorkspacePrincipal,
    sessionIds: readonly string[],
  ) => Promise<Response | null>;
  improvements?: (
    request: Request,
    principal: WorkspacePrincipal,
    sessionIds: readonly string[],
  ) => Promise<Response | null>;
  executionControls?: (
    request: Request,
    principal: WorkspacePrincipal,
    sessionIds: readonly string[],
  ) => Promise<Response | null>;
  blockerChecks?: (
    request: Request,
    principal: WorkspacePrincipal,
    sessionIds: readonly string[],
  ) => Promise<Response | null>;
  /** `POST /api/link-asks`: a decision a signed-in person makes on the item page. */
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
  /**
   * `POST /api/review-findings/issues`: file a pre-existing review finding in Linear. The
   * server checked the origin and the CSRF token; the handler checks them again with `access`.
   */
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
  githubWebhookSecret?: string | null;
  githubWebhook?: GitHubWebhook;
  slackSigningSecret?: string | null | (() => string | null);
  linearWebhook?: LinearWebhookDeps;
  linearUsage?: () => Promise<LinearUsage>;
  riskApproval?: (itemId: string) => Promise<{ head: string; detail: string } | null>;
  riskSettingsChanged?: () => void;
  /**
   * Webhook routes. Default follows `LINEAR_WEBHOOKS` via `webhookChecksNeeded`.
   * Off, every `/webhooks/*` path is 404.
   */
  webhooks?: boolean;
  /** Engine database. The dashboard resources read it. Omit it for empty live resources. */
  db?: Db;
  /** The async `Db` over `db` for converted routes. Defaults to `sqliteDb(db)`. */
  store?: Db;
  /** Clock for local health checks. */
  healthNow?: () => number;
  /** Clock the dashboard resources read their time-derived fields from. Defaults to the system clock. */
  dashboardNow?: () => Date;
  issueVmProviders?: () => readonly IssueVmProvider[];
  /** Job-loop liveness, read by `/health` apart from the listener accepting connections. */
  jobLoop?: () => JobLoopLiveness | null;
  healthDisk?: HealthOptions["disk"];
  instanceId?: string;
  role?: string;
  /** A worker's only listener: GET /health on loopback, on a port of its own. */
  healthOnly?: boolean;
  statusEnv?: Record<string, string | undefined>;
  closeoutHome?: string;
  readAgentTranscript?: StatusServerOptions["readAgentTranscript"];
  checkActivity?: LiveStatusOptions["checkActivity"];
  evidenceRoot?: string;
  evidenceDir?: string;
  evidenceObjects?: EvidenceObjects;
  closeoutEvidence?: EvidenceStorage;
  visualReviewChanges?: VisualReviewChanges;
  readLinearArtifact?: ReadLinearArtifact;
  startLinearSession?: StartLinearSession;
  agentSettings?: Omit<AgentSettingsOptions, "csrfToken"> & {
    readIssue?: BriefSettingsOptions["readIssue"];
    readRunValues?: (
      identifier: string,
      workspaceId?: string,
    ) => ReturnType<NonNullable<BriefSettingsOptions["readRunValues"]>>;
    /** Configured repositories whose main has a GitHub merge queue, for Settings → Merging. */
    githubQueues?: (signal: AbortSignal) => Promise<string[]>;
    upToDateRules?: (signal: AbortSignal) => Promise<string[]>;
    /** Whether high-risk pull requests wait for an approval in Paws, for Settings → Merging. */
    riskGate?: { on: boolean; reason?: string };
    readRepositoryConfig?: MergeSettingsOptions["readRepositoryConfig"];
    readRepositoryVm?: RunnerPackagesSettingsOptions["readVm"];
  };
  /** Registered agent skills: bundles under `root` (`~/.paws/skills`), pins in `db`. */
  skillSettings?: {
    home?: string;
    root: string;
    resolver: SkillResolver;
    updates?: SkillUpdates;
    objects?: SkillSettingsOptions["objects"];
    limit?: number;
  };
};

/** The `Db` the routes reach: the one startup passes, or `sqliteDb(db)`. */
export function serverStore(options: Pick<ServerOptions, "db" | "store">): Db | undefined {
  return options.store ?? options.db;
}

export function startServer(options: ServerOptions = {}): Bun.Server<undefined> {
  if (options.healthOnly)
    return startHealthServer({
      ...(serverStore(options) ? { store: serverStore(options) } : {}),
      ...(options.jobLoop === undefined ? {} : { jobLoop: options.jobLoop }),
      ...(options.healthDisk === undefined ? {} : { disk: options.healthDisk }),
      ...(options.instanceId === undefined ? {} : { instanceId: options.instanceId }),
      ...(options.role === undefined ? {} : { role: options.role }),
    });
  const hostname = options.hostname ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const linearSecret = options.linearWebhookSecret ?? null;
  const linearWebhookSecret =
    typeof linearSecret === "function" ? linearSecret : async () => linearSecret;
  const slackSigningSecret = options.slackSigningSecret ?? null;
  const installations = createInstallationRepositoryCache();
  const sweep = setInterval(() => void installations.sweep(), 60_000);
  sweep.unref();
  const githubWebhook = refreshingInstallations(installations, options.githubWebhook);
  const githubWebhookSecret = options.githubWebhookSecret ?? null;
  const linearWebhook = options.linearWebhook;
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
    githubWebhook:
      webhooks &&
      Boolean(
        githubWebhookSecret ??
        gitHubWebhookSecret(
          loadRuntime(options.statusEnv ?? process.env).env.home,
          options.statusEnv ?? process.env,
        ),
      ),
    now: options.healthNow,
    ...(options.jobLoop === undefined ? {} : { jobLoop: options.jobLoop }),
    ...(options.healthDisk === undefined ? {} : { disk: options.healthDisk }),
    ...(options.instanceId === undefined ? {} : { instanceId: options.instanceId }),
    ...(options.role === undefined ? {} : { role: options.role }),
  });
  const statusEnv = options.statusEnv;
  const githubStatus = createGitHubStatusCache();
  const notebookChannels = store
    ? createSlackChannelAccess({
        store,
        home: () => loadRuntime(statusEnv ?? process.env).env.home,
        env: statusEnv ?? process.env,
      })
    : undefined;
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
  const requests = new Set<Promise<Response>>();
  let stopping = false;
  const serveOptions = {
    hostname,
    port,
    ...(options.tls ? { tls: options.tls, development: false } : {}),
    fetch(received: Request, current?: Bun.Server<undefined>) {
      if (stopping) return new Response("Paws is stopping.", { status: 503 });
      const peer = current?.requestIP(received)?.address ?? null;
      const forwarded = options.proxy
        ? received.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim()
        : undefined;
      const ip = forwarded || peer;
      const request = options.proxy ? publicRequest(received) : received;
      if (request.method === "POST" && new URL(request.url).pathname === COST_EXPORT_RUN_PATH)
        current?.timeout(received, 0);
      const operation = (async () =>
        (await options.onboarding?.(request, { ip })) ??
        route(request, {
          health,
          slackSigningSecret,
          linearWebhookSecret,
          githubWebhook,
          githubWebhookSecret,
          linearWebhook,
          linearUsage: options.linearUsage,
          issueVmProviders: options.issueVmProviders,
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
          runnerModels: options.runnerModels,
          ...(options.runnerControl ? { runnerControl: options.runnerControl } : {}),
          ...(options.retros ? { retros: options.retros } : {}),
          ...(options.storageUsage ? { storageUsage: options.storageUsage } : {}),
          ...(options.telemetry ? { telemetry: options.telemetry } : {}),
          ...(options.vmProviderChecks ? { vmProviderChecks: options.vmProviderChecks } : {}),
          ...(options.doctor ? { doctor: options.doctor } : {}),
          ...(options.costs ? { costs: options.costs } : {}),
          costExportStorage: options.costExportStorage,
          ...(options.deployLag ? { deployLag: options.deployLag } : {}),
          ...(options.storageCleanup ? { storageCleanup: options.storageCleanup } : {}),
          ...(options.probeCollection ? { probeCollection: options.probeCollection } : {}),
          ...(options.improvements ? { improvements: options.improvements } : {}),
          ...(options.executionControls ? { executionControls: options.executionControls } : {}),
          ...(options.blockerChecks ? { blockerChecks: options.blockerChecks } : {}),
          ...(options.findingGroups ? { findingGroups: options.findingGroups } : {}),
          ...(options.linkAsks ? { linkAsks: options.linkAsks } : {}),
          ...(options.questionAnswers ? { questionAnswers: options.questionAnswers } : {}),
          ...(options.findingIssues ? { findingIssues: options.findingIssues } : {}),
          ...(options.readLinearArtifact ? { readLinearArtifact: options.readLinearArtifact } : {}),
          ...(options.startLinearSession ? { startLinearSession: options.startLinearSession } : {}),
          ...(options.agentSettings
            ? { agentSettings: { ...options.agentSettings, csrfToken } }
            : {}),
          ...(options.skillSettings ? { skillSettings: options.skillSettings } : {}),
          ...(db ? { db } : {}),
          ...(store ? { store } : {}),
          ...(statusEnv ? { statusEnv } : {}),
          githubStatus,
          installations,
          ...(notebookChannels ? { notebookChannels } : {}),
          ...(options.checkActivity ? { checkActivity: options.checkActivity } : {}),
          ...(closeoutHome ? { closeoutHome } : {}),
          readAgentTranscript: options.readAgentTranscript,
          ...(evidenceRoot ? { evidenceRoot } : {}),
          ...(options.evidenceDir ? { evidenceDir: options.evidenceDir } : {}),
          ...(options.evidenceObjects ? { evidenceObjects: options.evidenceObjects } : {}),
          ...(options.closeoutEvidence ? { closeoutEvidence: options.closeoutEvidence } : {}),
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
  const server = options.server ?? Bun.serve(serveOptions);
  if (options.server) server.reload(serveOptions);
  const stop = server.stop.bind(server);
  server.stop = async (closeActiveConnections) => {
    stopping = true;
    clearInterval(sweep);
    await stop(closeActiveConnections);
    await Promise.allSettled([...requests]);
  };
  return server;
}

function chat(store: Db, home: string): SlackChannelChat {
  return {
    channelChat: async (workspaceId) =>
      (await homeSlackModel(home, store).route(workspaceId)).agent === "api",
  };
}

function publicRequest(request: Request): Request {
  const url = new URL(request.url);
  if (url.protocol !== "http:") return request;
  url.protocol = "https:";
  return new Request(url.href, request);
}

type Secrets = {
  findingGroups?: FindingGroupServices;
  health: ReturnType<typeof createHealthReport>;
  /** The socket peer address, for the sign-in rate limits. */
  ip?: string | null;
  workspaceAccess?: WorkspaceAccess | null;
  runnerHostEnrollment?: ServerOptions["runnerHostEnrollment"];
  agentAccounts?: ServerOptions["agentAccounts"];
  runnerModels?: ServerOptions["runnerModels"];
  runnerControl?: ServerOptions["runnerControl"];
  retros?: ServerOptions["retros"];
  storageUsage?: ServerOptions["storageUsage"];
  storageCleanup?: ServerOptions["storageCleanup"];
  telemetry?: ServerOptions["telemetry"];
  probeCollection?: ServerOptions["probeCollection"];
  vmProviderChecks?: ServerOptions["vmProviderChecks"];
  doctor?: ServerOptions["doctor"];
  deployLag?: ServerOptions["deployLag"];
  costs?: ServerOptions["costs"];
  costExportStorage?: ServerOptions["costExportStorage"];
  improvements?: ServerOptions["improvements"];
  executionControls?: ServerOptions["executionControls"];
  blockerChecks?: ServerOptions["blockerChecks"];
  linkAsks?: ServerOptions["linkAsks"];
  questionAnswers?: ServerOptions["questionAnswers"];
  findingIssues?: ServerOptions["findingIssues"];
  slackSigningSecret: string | null | (() => string | null);
  linearWebhookSecret: () => Promise<string | null>;
  githubWebhookSecret: string | null;
  githubWebhook: GitHubWebhook | undefined;
  linearWebhook: LinearWebhookDeps | undefined;
  linearUsage?: (() => Promise<LinearUsage>) | undefined;
  dashboardNow?: ServerOptions["dashboardNow"];
  issueVmProviders?: ServerOptions["issueVmProviders"];
  riskApproval?: ServerOptions["riskApproval"];
  riskSettingsChanged?: ServerOptions["riskSettingsChanged"];
  webhooks: boolean;
  csrfToken: string;
  readLinearArtifact?: ReadLinearArtifact;
  startLinearSession?: StartLinearSession;
  agentSettings?: ServerOptions["agentSettings"] & { csrfToken: string };
  skillSettings?: ServerOptions["skillSettings"];
  db?: Db;
  store?: Db;
  statusEnv?: Record<string, string | undefined>;
  githubStatus?: GitHubStatusCache;
  installations?: InstallationRepositoryCache;
  notebookChannels?: NotebookChannelAccess;
  closeoutHome?: string;
  readAgentTranscript?: StatusServerOptions["readAgentTranscript"];
  checkActivity?: LiveStatusOptions["checkActivity"];
  evidenceRoot?: string;
  evidenceDir?: string;
  evidenceObjects?: EvidenceObjects;
  closeoutEvidence?: EvidenceStorage;
  visualReviewChanges?: VisualReviewChanges;
};

const refreshWebhookSecrets = throttleWebhookSecretRefresh(
  () => performance.now(),
  refreshStoredSecrets,
);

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
  const workspace = secrets.workspaceAccess ?? undefined;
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
      try {
        await workspace.authenticate(request);
      } catch (caughtError1) {
        journalCaught(caughtError1, "serve.route.authenticate", null);
        return Response.json({ error: "Workspace access could not be verified." }, { status: 503 });
      }
      const env = secrets.statusEnv ?? process.env;
      const runtime = loadRuntime(env);
      const setup = await createGitHubRepositorySetup({
        store: secrets.store,
        home: runtime.env.home,
        env,
        origin: workspace.origin,
        teams: (setupRequest, signal) => workspace.repositoryTeams(setupRequest, signal),
        cache: secrets.githubStatus,
        installations: secrets.installations,
      })(request);
      if (setup) return setup;
      return (await createHostedGitHubConnect({
        store: secrets.store,
        home: runtime.env.home,
        env,
        origin: workspace.origin,
        cache: secrets.githubStatus,
      })(request))!;
    }
    if (
      (path === "/oauth/slack/callback" ||
        path === "/api/settings/slack-app" ||
        path === "/oauth/slack/link" ||
        path.startsWith("/api/workspaces/slack")) &&
      secrets.store
    ) {
      try {
        await workspace.authenticate(request);
      } catch (caughtError3) {
        journalCaught(caughtError3, "serve.route.authenticate", null);
        return Response.json({ error: "Workspace access could not be verified." }, { status: 503 });
      }
      const env = secrets.statusEnv ?? process.env;
      const slackOptions = {
        store: secrets.store,
        home: loadRuntime(env).env.home,
        env,
        origin: workspace.origin,
      };
      const slack =
        path === "/oauth/slack/link"
          ? await createSlackLinkPage(slackOptions)(request)
          : ((await createSlackConnect(slackOptions)(request)) ??
            (await createSlackLinks(slackOptions)(request)) ??
            (await createSlackChannelApproval(slackOptions)(request)));
      if (slack) return slack;
    }
    if (
      (path === SENTRY_CALLBACK_PATH ||
        path === SENTRY_WEBHOOK_PATH ||
        path === SENTRY_STATUS_PATH ||
        path.startsWith(`${SENTRY_STATUS_PATH}/`)) &&
      secrets.store
    ) {
      if (path !== SENTRY_WEBHOOK_PATH)
        try {
          await workspace.authenticate(request);
        } catch (caughtError4) {
          journalCaught(caughtError4, "serve.route.authenticate", null);
          return Response.json(
            { error: "Workspace access could not be verified." },
            { status: 503 },
          );
        }
      const env = secrets.statusEnv ?? process.env;
      const home = loadRuntime(env).env.home;
      const sentry = await sentryRoutes({
        db: secrets.store,
        connections: homeConnections(home, secrets.store),
        env,
        enabled: async () => (await readSlackAgentGate(home)).enabled,
        origin: workspace.origin,
      })(request);
      if (sentry) return sentry;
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
      const privileged =
        (path.startsWith("/api/settings/") &&
          !(
            (path === ISSUE_VM_MEMBERS_PATH ||
              path === ISSUE_VM_SPEND_PATH ||
              path === "/api/settings/agents" ||
              path === SPLIT_SETTINGS_PATH ||
              path === PLANNING_SETTINGS_PATH ||
              path === EXPERIMENTAL_SETTINGS_PATH ||
              path === ITEM_LIMIT_SETTINGS_PATH) &&
            request.method === "GET"
          ) &&
          path !== LINEAR_SESSION_SETTINGS_PATH) ||
        (path === "/api/linear/sessions" && request.method !== "GET");
      const unsafe =
        path !== RUNNER_PACKAGES_SETTINGS_PATH &&
        !["GET", "HEAD", "OPTIONS"].includes(request.method);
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
      if (path === WORKSPACE_WEBHOOKS_PATH || path.startsWith(WORKSPACE_WEBHOOKS_PATH + "/")) {
        const runtime = loadRuntime(secrets.statusEnv ?? process.env);
        return manageWorkspaceWebhooks(request, {
          store,
          principal: access.principal,
          secretsDir: pawsPaths(runtime.env.home).secretsDir,
        });
      }
      if (path === "/api/workspaces/github-integration" && secrets.db) {
        const env = secrets.statusEnv ?? process.env;
        const runtime = loadRuntime(env);
        const activation = createWorkspaceGitHubActivation(store, runtime.env.home, env);
        const check = createGitHubInstallationCheck({
          home: runtime.env.home,
          env,
          resolve: (repository) => activation.resolve(repository),
        });
        return (await handleWorkspaceGitHubIntegration(request, {
          store: secrets.db,
          principal: access.principal,
          session: access.session,
          origin: workspace.origin,
          now: Date.now,
          check: (repository, signal) => check(repository, "write", signal),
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
        const at = (secrets.dashboardNow?.() ?? new Date()).getTime();
        const setup = await store.run(function* (q): Steps<SetupResponse> {
          const facts = yield* viewerSetupFactsSteps(q, workspaceId, userId, admin);
          const issueVms = yield* canCreateIssueVmSteps(q, {
            workspaceId,
            memberUserId: userId,
            providers,
            at,
          });
          return { role: admin ? "admin" : "member", ...facts, issueVms };
        });
        return Response.json(setup, { headers: setupHeaders });
      }
      const clientId = await workspace.clientId();
      sessionIds = await store.run((q) =>
        workspaceSessionIdsSteps(q, workspaceId, userId, clientId),
      );
      if (path === "/api/execution-controls" && secrets.executionControls !== undefined) {
        const response = await secrets.executionControls(request, access.principal, sessionIds);
        if (response !== null) return response;
      }
      if (path === "/api/blocker-checks" && secrets.blockerChecks !== undefined) {
        const response = await secrets.blockerChecks(request, access.principal, sessionIds);
        if (response !== null) return response;
      }
      if (path === ISSUE_VMS_PATH)
        return handleIssueVmListRequest(request, store, access.principal, sessionIds);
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
      if (path === "/api/runners/models" && secrets.runnerModels !== undefined)
        return secrets.runnerModels(request, access.principal);
      if (path.startsWith("/api/runners") && secrets.runnerControl !== undefined) {
        const response = await secrets.runnerControl(request, access.principal, sessionIds);
        if (response !== null) return response;
      }
      if (path.startsWith("/api/retros/") && secrets.retros !== undefined) {
        const response = await secrets.retros(request, access.principal, sessionIds);
        if (response !== null) return response;
      }
      if (
        (path === "/api/improvements" || path.startsWith("/api/improvements/")) &&
        secrets.improvements !== undefined
      ) {
        const response = await secrets.improvements(request, access.principal, sessionIds);
        if (response !== null) return response;
      }
      if (path === "/api/notebooks" || path.startsWith("/api/notebooks/")) {
        const response = await createNotebookHttp({
          db: store,
          ...(secrets.notebookChannels ? { channelAccess: secrets.notebookChannels } : {}),
        })(request, access.principal);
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
      store: secrets.store,
      ...(principal ? { principal } : {}),
      ...(sessionIds ? { sessionIds } : {}),
      ...(secrets.findingGroups ? { services: secrets.findingGroups } : {}),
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
  if (ALERT_SETTINGS_PATHS.includes(path) && secrets.store) {
    const store = secrets.store;
    return (await handleAlertSettingsRequest(request, {
      store,
      csrfToken,
      ...(principal === undefined ? {} : { workspaceId: principal.workspaceId }),
      slackCall: async () => {
        const workspaceId = principal?.workspaceId ?? (await store.run(firstWorkspaceIdSteps));
        if (!workspaceId) return null;
        const env = secrets.statusEnv ?? process.env;
        const auth = createSlackAuth({
          home: loadRuntime(env).env.home,
          db: store,
          env,
          workspaceId,
        });
        return slackCaller(fetch, await auth.ensureFresh());
      },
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
    if (!workspaceId) return Response.json({ error: "Connect Linear first." }, { status: 404 });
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
  if (path === GITHUB_ACCESS_SETTINGS_PATH && secrets.agentSettings && secrets.store) {
    const store = secrets.store;
    return (await handleGitHubAccessSettingsRequest(request, {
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
  if (path === CLOSEOUT_SUMMARY_PATH && secrets.agentSettings && secrets.store) {
    const store = secrets.store;
    const workspaceId = principal?.workspaceId ?? (await store.run(firstWorkspaceIdSteps));
    if (!workspaceId) return Response.json({ error: "Connect Linear first." }, { status: 404 });
    return (await handleCloseoutSummaryRequest(request, {
      store,
      workspaceId,
      ...(principal === undefined ? {} : { role: principal.role }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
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
      secrets.costExportStorage,
    );
  if (path === MODEL_PRICES_PATH && secrets.store)
    return handleModelPricesRequest(
      request,
      secrets.store,
      principal,
      csrfToken,
      workspace?.origin,
    );
  if (path === RUNNER_PRICES_PATH && secrets.store)
    return handleRunnerPricesRequest(
      request,
      secrets.store,
      principal,
      csrfToken,
      workspace?.origin,
    );
  if (path.startsWith(STORAGE_CLEANUP_PATH) && secrets.storageCleanup) {
    const response = await handleStorageCleanupRequest(request, {
      cleanup: secrets.storageCleanup,
      csrfToken,
      ...(principal === undefined ? {} : { role: principal.role, actor: principal.userId }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    });
    if (response) return response;
  }
  if (path === "/api/settings/probes/collect" && secrets.probeCollection && secrets.store) {
    const workspaceId = principal?.workspaceId ?? (await secrets.store.run(firstWorkspaceIdSteps));
    if (!workspaceId) return Response.json({ error: "Connect Linear first." }, { status: 404 });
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
  if (isMcpSettingsPath(path) && secrets.agentSettings && secrets.store) {
    const store = secrets.store;
    const workspaceId = principal?.workspaceId ?? (await store.run(firstWorkspaceIdSteps));
    return (
      (await handleMcpOrDatadogSettingsRequest(request, {
        home: secrets.agentSettings.home,
        store,
        csrfToken,
        connections: homeConnections(secrets.agentSettings.home, store),
        ...(workspaceId ? { workspaceId } : {}),
        ...(principal === undefined ? {} : { role: principal.role, userId: principal.userId }),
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
    (path === CONNECTIONS_SETTINGS_PATH || path.startsWith(`${CONNECTIONS_SETTINGS_PATH}/`)) &&
    secrets.agentSettings &&
    secrets.store
  ) {
    const store = secrets.store;
    const workspaceId = principal?.workspaceId ?? (await store.run(firstWorkspaceIdSteps));
    if (!workspaceId) return Response.json({ error: "Connect Linear first." }, { status: 404 });
    return (
      (await handleConnectionsSettingsRequest(request, {
        connections: homeConnections(secrets.agentSettings.home, store),
        workspaceId,
        csrfToken,
        disconnected: (view) => {
          forgetAwsSession(store, view);
          forgetDatadogTokens(store, view);
        },
        ...(principal === undefined ? {} : { role: principal.role, userId: principal.userId }),
        ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
      })) ?? Response.json({ error: "Not found" }, { status: 404 })
    );
  }
  if (
    (path === AWS_SETTINGS_PATH || path.startsWith(`${AWS_SETTINGS_PATH}/`)) &&
    secrets.agentSettings &&
    secrets.store
  ) {
    const store = secrets.store;
    const home = secrets.agentSettings.home;
    const workspaceId = principal?.workspaceId ?? (await store.run(firstWorkspaceIdSteps));
    if (!workspaceId) return Response.json({ error: "Connect Linear first." }, { status: 404 });
    return (
      (await handleAwsSettingsRequest(request, {
        home,
        db: store,
        connections: homeConnections(home, store),
        sessions: homeAwsSessions(store),
        workspaceId,
        csrfToken,
        ...(principal === undefined ? {} : { role: principal.role, userId: principal.userId }),
        ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
      })) ?? Response.json({ error: "Not found" }, { status: 404 })
    );
  }
  if (
    (path === SLACK_MODEL_SETTINGS_PATH || path.startsWith(`${SLACK_MODEL_SETTINGS_PATH}/`)) &&
    secrets.agentSettings &&
    secrets.store
  ) {
    const store = secrets.store;
    const home = secrets.agentSettings.home;
    const workspaceId = principal?.workspaceId ?? (await store.run(firstWorkspaceIdSteps));
    if (!workspaceId) return Response.json({ error: "Connect Linear first." }, { status: 404 });
    return (
      (await handleSlackModelSettingsRequest(request, {
        home,
        settings: homeSlackModel(home, store),
        workspaceId,
        csrfToken,
        ...(principal === undefined ? {} : { role: principal.role, userId: principal.userId }),
        ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
      })) ?? Response.json({ error: "Not found" }, { status: 404 })
    );
  }
  if (path === "/api/costs" && secrets.costs) return secrets.costs(request, principal);
  if (path === ALERTS_PATH && secrets.store) {
    if (request.method !== "GET")
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    if (principal !== undefined && !isWorkspaceAdmin(principal.role))
      return Response.json({ error: "Workspace admin required." }, { status: 403 });
    const home = secrets.agentSettings?.home;
    const agents = home === undefined ? undefined : resolveAgentProfiles(loadSettings(home));
    return Response.json(
      await readAlerts(
        secrets.store,
        Date.now(),
        secrets.deployLag,
        agents,
        principal?.workspaceId,
      ),
    );
  }
  if (path === "/api/settings/doctor" && secrets.doctor) {
    if (request.method !== "GET")
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    if (principal !== undefined && !isWorkspaceAdmin(principal.role))
      return Response.json({ error: "Workspace admin required." }, { status: 403 });
    return Response.json({ checks: await secrets.doctor() });
  }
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
      csrfToken,
      ...(principal === undefined
        ? {}
        : { role: principal.role, workspaceId: principal.workspaceId }),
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
    path === RUNNER_PACKAGES_SETTINGS_PATH &&
    secrets.agentSettings?.readRepositoryVm &&
    secrets.store
  ) {
    const store = secrets.store;
    const workspaceId = principal?.workspaceId ?? (await store.run(firstWorkspaceIdSteps));
    if (!workspaceId) return Response.json({ error: "Connect Linear first." }, { status: 404 });
    return (await handleRunnerPackagesSettingsRequest(request, {
      store,
      workspaceId,
      readVm: secrets.agentSettings.readRepositoryVm,
      ...(principal === undefined ? {} : { role: principal.role }),
      ...(workspace === undefined ? {} : { trustedOrigin: workspace.origin }),
    }))!;
  }
  if (path === MEMBER_VM_SETTINGS_PATH && secrets.agentSettings && secrets.store) {
    return (await handleMemberVmSettingsRequest(request, {
      home: secrets.agentSettings.home,
      csrfToken,
      ...(principal === undefined ? {} : { role: principal.role }),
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
  if (path === PLANNING_SETTINGS_PATH && secrets.agentSettings && secrets.store) {
    const store = secrets.store;
    return (await handlePlanningSettingsRequest(request, {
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
  if (path === SPLIT_SETTINGS_PATH && secrets.agentSettings && secrets.store) {
    const store = secrets.store;
    return (await handleSplitSettingsRequest(request, {
      home: secrets.agentSettings.home,
      csrfToken,
      store,
      workspaceId: principal?.workspaceId ?? null,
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
    const { githubQueues, upToDateRules, riskGate, ...agentSettings } = secrets.agentSettings;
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
        ...(principal === undefined ? {} : { role: principal.role }),
      })) ??
      (await handleBriefSettingsRequest(request, {
        ...shared,
        readRunValues: shared.readRunValues
          ? (identifier) => shared.readRunValues!(identifier, principal?.workspaceId)
          : undefined,
        ...(path === BRIEF_SETTINGS_PATH && secrets.store
          ? {
              repos: [...(shared.repos ?? []), ...(await repositoryNames(secrets.store))],
            }
          : {}),
      })) ??
      (await handleMergeSettingsRequest(request, {
        ...shared,
        ...(principal === undefined ? {} : { role: principal.role }),
        ...(secrets.riskSettingsChanged ? { changed: secrets.riskSettingsChanged } : {}),
        ...(secrets.store
          ? {
              store: secrets.store,
              hotFiles: (rule) => secrets.store!.run((q) => hotFilesSteps(q, Date.now(), rule)),
              overlapHolds: () => secrets.store!.run((q) => overlapHoldsSteps(q)),
            }
          : {}),
        ...(githubQueues ? { githubQueues } : {}),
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
  const status = await handleStatusRequest(request, {
    csrfToken,
    resourceCache: dashboardResources,
    ...(secrets.dashboardNow ? { now: secrets.dashboardNow } : {}),
    ...(sessionIds === undefined ? {} : { sessionIds }),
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
              if (item?.sessionKey == null || !sessionIds.includes(item.sessionKey)) return null;
            }
            return secrets.readLinearArtifact!(id, signal);
          },
        }
      : {}),
    ...(secrets.startLinearSession ? { startLinearSession: secrets.startLinearSession } : {}),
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
  if (path === "/webhooks/slack") {
    const store = secrets.store;
    const home = loadRuntime(secrets.statusEnv ?? process.env).env.home;
    return handleSlackWebhook(
      request,
      typeof secrets.slackSigningSecret === "function"
        ? secrets.slackSigningSecret()
        : secrets.slackSigningSecret,
      Date.now(),
      store ? createSlackRevocation({ store, home }) : undefined,
      store
        ? (mention) => acceptSlackMention(store, home, mention, Date.now(), chat(store, home))
        : undefined,
      store
        ? (interaction) =>
            acceptSlackInteraction(store, home, interaction, Date.now(), chat(store, home))
        : undefined,
      store
        ? (stop) => acceptSlackSessionStop(store, home, stop, Date.now(), chat(store, home))
        : undefined,
      store ? (change) => acceptSlackMessageChange(store, home, change) : undefined,
    );
  }
  if (path === "/webhooks" || path.startsWith("/webhooks/")) {
    if (request.method === "POST" && path === "/webhooks/github") {
      const source = secrets.statusEnv ?? process.env;
      const env = loadEnv(source);
      const configured = secrets.githubWebhookSecret ?? env.githubWebhookSecret;
      const readStored = () => gitHubWebhookSecrets(env.home, source);
      let secret = configured ?? readStored();
      let refreshSecrets =
        configured === null
          ? async () => {
              await refreshWebhookSecrets();
              return readStored();
            }
          : undefined;
      if (
        !secret.length &&
        refreshSecrets &&
        hasGitHubSignatureFormat(request.headers.get("x-hub-signature-256"))
      ) {
        try {
          secret = await refreshSecrets();
        } catch (error) {
          journalCaught(error, "serve.route.refreshStoredSecrets", null);
          return Response.json({ ok: false, reason: "missing_secret" }, { status: 401 });
        }
        refreshSecrets = undefined;
      }
      if (!secrets.webhooks && !secret.length) return new Response("not found", { status: 404 });
      return handleGitHubWebhook(request, secret, secrets.githubWebhook, refreshSecrets);
    }
    if (!secrets.webhooks) return new Response("not found", { status: 404 });
    if (request.method === "POST" && path === "/webhooks/linear") {
      try {
        return await handleLinearWebhook(
          request,
          secrets.linearWebhookSecret,
          secrets.linearWebhook,
        );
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
      held: item?.linearIdentifier ?? hold.itemId,
      holder: hold.blockers[0]!,
      repository: `${binding.owner}/${binding.repo}`,
      files: hold.files ?? [],
    });
  }
  return holds;
}
