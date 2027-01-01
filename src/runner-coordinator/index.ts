import { journalCaught } from "../journal";
import { isAbsolute, join } from "node:path";
import { createRunnerInputStore } from "../runner-inputs";
import { createRunnerModels, type createRunnerModelCatalog } from "../runner-models";
import {
  createRunnerApi,
  createRunnerControl,
  createRunnerHttp,
  type RunnerApi,
  type RunnerRequestLabels,
} from "../runner-control";
import { startEnrollmentListener, type RunnerEnrollmentListener } from "./enrollment-listener";
import { createRunnerResults, type SettleTurnSteps } from "../runner-results";
import { createRunnerHelpers } from "../runner-helpers";
import { takeRejectedFields, type RunnerCommandEnvelope } from "../runner-protocol";
import { createRunnerHealth } from "../runner-health";
import type { WorkspacePrincipal } from "../workspace";
import { createRunnerWork, createRunnerWorkHttp } from "../runner-work";
import { createGitProxyHttp, type FindRepositorySource } from "../git-proxy";
import { createModelProxy, type ModelProxyOptions } from "../model-proxy";
import { createCodeHostReadHttp, createRunnerRepositoryAccess } from "../runner-repository-access";
import { createRepositoryCommandsHttp } from "../runner-repository-commands";
import type { CodeHost } from "../plugins";
import { createRunnerArtifactStore } from "../runner-artifacts";
import {
  createRunnerTranscripts,
  createRunnerTranscriptsHttp,
  type RunnerTranscriptObjects,
} from "../runner-transcripts";
import { createSealedRunnerFiles, type RunFileObjects } from "../run-files";
import { createRunBundles, createRunBundlesHttp, type RunBundleObjects } from "../runner-bundles";
import {
  connectableRunnersSteps,
  runnerCommandRuns,
  runnerForTokenSteps,
  type Db,
  type RunnerRecord,
} from "../db";
import {
  createAgentSessions,
  createAgentSessionsHttp,
  type AgentSessionObjects,
} from "../agent-sessions";

export type RunnerRepositoryAccessOptions = {
  /* Invariant: Absent when the code host has no command line tool for the agent. */
  agentRead?: CodeHost["agentRead"];
  granted?: (runId: string, repository: string) => Promise<{ commit: string } | null>;
  listed?: (runId: string, repository: string) => Promise<string | null>;
  source?: FindRepositorySource;
};

export type { RunnerEnrollmentListener } from "./enrollment-listener";

type RunnerRoute = (request: Request, runnerId: string) => Promise<Response | null>;

export type RunnerServiceOptions = {
  db: Db;
  root: string;
  now?: () => number;
  onError(error: unknown): void;
  repositoryAccess?: RunnerRepositoryAccessOptions;
  transcripts?: { objects: RunnerTranscriptObjects; key: Buffer };
  agentSessions?: { objects: AgentSessionObjects; key: Buffer };
  runnerFiles?: { objects: RunFileObjects; key: Buffer };
  runBundles?: { objects: RunBundleObjects; key: Buffer };
  eventKey: Buffer;
  secretsDir?: string;
  discoverModels?: boolean;
  modelCatalog?: ReturnType<typeof createRunnerModelCatalog>;
  checkSignIn?: boolean;
  providerPilot?: Parameters<typeof createRunnerWork>[0]["providerPilot"];
  agents?: Parameters<typeof createRunnerWork>[0]["agents"];
  renewSignIn?: Parameters<typeof createRunnerWork>[0]["renewSignIn"];
  settleTurnSteps?: SettleTurnSteps;
};

export type RunnerHttpOptions = {
  root: string;
  now?: () => number;
  repositoryAccess?: RunnerRepositoryAccessOptions;
  publicUrl?: string | null;
  enrollment?: { url: string; listener: RunnerEnrollmentListener } | null;
  serverCa?: string | null;
  storageReports?: RunnerRoute;
  issueVms?: RunnerRoute;
  observeRequest?: (labels: RunnerRequestLabels, elapsedMs: number) => void;
  hostWarnings?: (runnerId: string) => readonly string[];
  latestRunnerVersion?: () => Promise<string | null>;
  modelCalls?: Pick<
    ModelProxyOptions,
    "providers" | "secretsDir" | "serverId" | "fetch" | "limits"
  >;
};

export async function openRunnerServices(options: RunnerServiceOptions) {
  if (!isAbsolute(options.root)) throw new Error("The runner folder must be an absolute path.");
  const work = createRunnerWork({
    store: options.db,
    eventKey: options.eventKey,
    providerPilot: options.providerPilot,
    agents: options.agents,
    renewSignIn: options.renewSignIn,
    onFirstHeartbeat: (runnerId) => models.refresh(runnerId),
    onAgentsInstalled: (runnerId) => models.refresh(runnerId),
    ...(options.secretsDir ? { secretsDir: options.secretsDir } : {}),
    now: options.now,
  });
  const runnerFiles = options.runnerFiles
    ? createSealedRunnerFiles({
        store: options.db,
        now: options.now,
        ...options.runnerFiles,
      })
    : undefined;
  const inputs = createRunnerInputStore({
    root: join(options.root, "inputs"),
    work,
    remote: runnerFiles,
    secretsDir: options.secretsDir,
  });
  const helpers = createRunnerHelpers({
    store: options.db,
    credentials: (runnerId, envelopes) => work.attachCredentials(runnerId, envelopes),
    now: options.now,
  });
  const results = createRunnerResults({
    ...{ store: options.db, work, now: options.now, settleTurnSteps: options.settleTurnSteps },
  });
  const health = createRunnerHealth({
    store: options.db,
    work,
    now: options.now,
    onResult: (runnerId) => models.refresh(runnerId),
  });
  const models = createRunnerModels({
    store: options.db,
    work,
    now: options.now,
    catalog: options.modelCatalog,
  });
  const artifacts = createRunnerArtifactStore({
    root: join(options.root, "artifacts"),
    work,
    remote: runnerFiles && { files: runnerFiles },
  });
  if (runnerFiles) {
    try {
      const commands = await runnerCommandRuns(options.db);
      await inputs.migrateLocal(commands);
      await artifacts.migrateLocal(commands);
    } catch (error) {
      journalCaught(error, "runner-coordinator.openRunnerServices.migrateLocal", null);
    }
  }
  const transcripts = options.transcripts
    ? createRunnerTranscripts({ store: options.db, work, ...options.transcripts })
    : undefined;
  const agentSessions = options.agentSessions
    ? createAgentSessions({ db: options.db, work, now: options.now, ...options.agentSessions })
    : undefined;
  const runBundles = options.runBundles
    ? createRunBundles({ db: options.db, work, now: options.now, ...options.runBundles })
    : undefined;
  let modelPass: Promise<void> | undefined;
  const refreshModels = () => {
    modelPass ??= models
      .refresh()
      .catch((error: unknown) => {
        journalCaught(error, "runner-coordinator.openRunnerServices.refresh", null);
        options.onError(error);
      })
      .finally(() => {
        modelPass = undefined;
      });
  };
  const modelTimer = options.discoverModels ? setInterval(refreshModels, 15_000) : undefined;
  modelTimer?.unref();
  if (options.discoverModels) refreshModels();
  const checkSignIn = () => {
    health.refresh().catch((error: unknown) => {
      journalCaught(error, "runner-coordinator.openRunnerServices.refresh", null);
      options.onError(error);
    });
  };
  const signInTimer = options.checkSignIn ? setInterval(checkSignIn, 15_000) : undefined;
  signInTimer?.unref();
  if (options.checkSignIn) checkSignIn();
  const pruneAgentSessions = () =>
    void agentSessions
      ?.prune()
      .catch((error: unknown) =>
        journalCaught(error, "runner-coordinator.openRunnerServices.prune", null),
      );
  const pruneTimer = agentSessions ? setInterval(pruneAgentSessions, 60_000) : undefined;
  pruneTimer?.unref();
  pruneAgentSessions();
  const pruneRunnerFiles = () =>
    void runnerFiles
      ?.prune()
      .catch((error: unknown) =>
        journalCaught(error, "runner-coordinator.openRunnerServices.pruneRunnerFiles", null),
      );
  const runnerFilesTimer = runnerFiles ? setInterval(pruneRunnerFiles, 3_600_000) : undefined;
  runnerFilesTimer?.unref();
  pruneRunnerFiles();
  const pruneRunBundles = () =>
    void runBundles
      ?.prune()
      .catch((error: unknown) => journalCaught(error, "runner-coordinator.pruneRunBundles", null));
  const runBundlesTimer = runBundles ? setInterval(pruneRunBundles, 600_000) : undefined;
  runBundlesTimer?.unref();
  pruneRunBundles();
  return {
    db: options.db,
    work,
    results,
    health,
    models,
    helpers,
    artifacts,
    inputs,
    transcripts,
    agentSessions,
    runnerFiles,
    runBundles,
    attachCredentials: (runnerId: string, envelopes: RunnerCommandEnvelope[]) =>
      work.attachCredentials(runnerId, envelopes),
    async stop() {
      clearInterval(modelTimer);
      clearInterval(signInTimer);
      clearInterval(pruneTimer);
      clearInterval(runnerFilesTimer);
      clearInterval(runBundlesTimer);
    },
  };
}

export type RunnerServices = Awaited<ReturnType<typeof openRunnerServices>>;

export async function startRunnerHttp(services: RunnerServices, options: RunnerHttpOptions) {
  if (!isAbsolute(options.root)) throw new Error("The runner folder must be an absolute path.");
  const { work, results, helpers, health, artifacts, inputs } = services;
  const db = services.db;
  let api: RunnerApi | undefined;
  const control = createRunnerControl({
    store: db,
    disconnect: (runnerId) => api?.disconnect(runnerId),
    now: options.now,
  });
  const workHttp = createRunnerWorkHttp(work);
  const http = createRunnerHttp(control, {
    ...(options.hostWarnings ? { hostWarnings: options.hostWarnings } : {}),
    ...(options.latestRunnerVersion ? { latestRunnerVersion: options.latestRunnerVersion } : {}),
    hostConfig: async () => {
      const enrollmentUrl = options.enrollment?.url ?? options.publicUrl;
      if (!enrollmentUrl) return null;
      return {
        controlPlaneUrl: new URL(enrollmentUrl).origin,
        ...(options.serverCa ? { serverCa: options.serverCa } : {}),
      };
    },
  });
  const repository = options.repositoryAccess
    ? createRunnerRepositoryAccess({ ...options.repositoryAccess, work })
    : undefined;
  const source = options.repositoryAccess?.source;
  const gitProxy =
    source &&
    createGitProxyHttp({
      store: db,
      work,
      helpers,
      source,
      listed: options.repositoryAccess?.listed,
      now: options.now,
    });
  const modelProxy =
    options.modelCalls &&
    createModelProxy({ ...options.modelCalls, store: db, work, helpers, now: options.now });
  const codeHostRead = createCodeHostReadHttp({ work, read: options.repositoryAccess?.agentRead });
  const repositoryCommands = createRepositoryCommandsHttp({ store: db, now: options.now });
  const transcriptsHttp = services.transcripts
    ? createRunnerTranscriptsHttp(services.transcripts)
    : undefined;
  const agentSessionsHttp = services.agentSessions
    ? createAgentSessionsHttp(services.agentSessions)
    : undefined;
  const runBundlesHttp = services.runBundles && createRunBundlesHttp(services.runBundles);
  const runnerApi = createRunnerApi<RunnerRecord>({
    now: options.now,
    takeLogDetail: takeRejectedFields,
    ...(options.observeRequest ? { observe: options.observeRequest } : {}),
    authorize: (tokenHash) => db.run((q) => runnerForTokenSteps(q, tokenHash)),
    connectable: (runnerIds) => db.run((q) => connectableRunnersSteps(q, runnerIds)),
    async route(request, { id: runnerId, name }) {
      // Why: A runner asks this before it takes a new join code, to see whether its token still works.
      if (request.method === "GET" && new URL(request.url).pathname === "/v1/identity")
        return Response.json({ runnerId }, { headers: { "cache-control": "no-store" } });
      return (
        (await gitProxy?.(request, runnerId)) ??
        (await modelProxy?.fetch(request, runnerId)) ??
        (await codeHostRead(request, runnerId)) ??
        (await workHttp(request, runnerId, name)) ??
        (await results.fetch(request, runnerId)) ??
        (await helpers.fetch(request, runnerId)) ??
        (await health.fetch(request, runnerId)) ??
        (await repository?.(request, runnerId)) ??
        (await repositoryCommands(request, runnerId)) ??
        (await artifacts.fetch(request, runnerId)) ??
        (await inputs.fetch(request, runnerId)) ??
        (await transcriptsHttp?.(request, runnerId)) ??
        (await agentSessionsHttp?.(request, runnerId)) ??
        (await runBundlesHttp?.(request, runnerId)) ??
        (await options.storageReports?.(request, runnerId)) ??
        (await options.issueVms?.(request, runnerId)) ??
        new Response(null, { status: 404 })
      );
    },
  });
  api = runnerApi;
  const enrollment =
    options.enrollment &&
    (await startEnrollmentListener(options.enrollment.listener, {
      enroll: http.hostEnrollment,
      api: runnerApi.fetch,
    }).catch(async (error: unknown) => {
      await runnerApi.stop();
      await modelProxy?.stop();
      throw error;
    }));
  const networkListeners = new Set<Awaited<ReturnType<typeof startEnrollmentListener>>>();
  return {
    control,
    agentRead: options.repositoryAccess?.agentRead !== undefined,
    /* Security: The dashboard's own address hands every `/v1/` request to this before it looks at a session. */
    api: runnerApi.fetch,
    endRevokedRequests: runnerApi.endRevoked,
    async reloadTls(tls: { key: string; cert: string }) {
      await enrollment?.reload(tls);
    },
    async browser(request: Request, principal: WorkspacePrincipal, sessionIds: readonly string[]) {
      return (
        (await http.browser(request, principal, sessionIds)) ?? health.browser(request, principal)
      );
    },
    enrollmentPort: enrollment?.port ?? null,
    hostEnrollment: http.hostEnrollment,
    /* Security: Plain HTTP, so `hostname` must be this computer's address in a network that encrypts its own traffic. */
    async openNetworkListener(address: { hostname: string; port: number }) {
      const listener = await startEnrollmentListener(
        { ...address, tls: null },
        { enroll: http.hostEnrollment, api: runnerApi.fetch },
      );
      networkListeners.add(listener);
      return {
        port: listener.port,
        async stop() {
          networkListeners.delete(listener);
          await listener.stop();
        },
      };
    },
    async stop() {
      await runnerApi.stop();
      await modelProxy?.stop();
      await Promise.all([enrollment, ...networkListeners].map((listener) => listener?.stop()));
    },
  };
}

export type RunnerHttp = Awaited<ReturnType<typeof startRunnerHttp>>;

export async function openRunnerCoordinator(options: RunnerServiceOptions & RunnerHttpOptions) {
  const services = await openRunnerServices(options);
  const http = await startRunnerHttp(services, options).catch(async (error: unknown) => {
    await services.stop();
    throw error;
  });
  return {
    ...services,
    enrollmentPort: http.enrollmentPort,
    control: http.control,
    agentRead: http.agentRead,
    api: http.api,
    reloadTls: http.reloadTls,
    browser: http.browser,
    hostEnrollment: http.hostEnrollment,
    http,
    async stop() {
      await http.stop();
      await services.stop();
    },
  };
}
