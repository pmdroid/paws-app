import { journalCaught } from "../journal";
import { z } from "zod";
import { isAbsolute, join } from "node:path";
import { createRunnerInputStore } from "../runner-inputs";
import { createRunnerModels, type createRunnerModelCatalog } from "../runner-models";
import type { AgentProfiles } from "../config";
import { readSecretFile, removeSecret, saveSecret } from "../credentials";
import {
  createRunnerApi,
  createRunnerControl,
  createRunnerHttp,
  type RunnerApi,
  type RunnerRequestLabels,
} from "../runner-control";
import { startEnrollmentListener, type RunnerEnrollmentListener } from "./enrollment-listener";
import { createRunnerResults } from "../runner-results";
import { createRunnerHelpers } from "../runner-helpers";
import { takeRejectedFields, type RunnerCommandEnvelope } from "../runner-protocol";
import { createRunnerHealth } from "../runner-health";
import type { WorkspacePrincipal } from "../workspace";
import { createRunnerWork, createRunnerWorkHttp } from "../runner-work";
import { createGitProxyHttp, type FindRepositorySource } from "../git-proxy";
import {
  createAgentReadAccess,
  createAgentReadTokens,
  createRunnerRepositoryAccess,
} from "../runner-repository-access";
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
  agentReadToken?: CodeHost["agentReadToken"];
  revokeToken?: (token: string) => Promise<void>;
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
  defaultProfiles?: () => AgentProfiles | undefined;
  modelCatalog?: ReturnType<typeof createRunnerModelCatalog>;
  checkSignIn?: boolean;
  providerPilot?: Parameters<typeof createRunnerWork>[0]["providerPilot"];
  agents?: Parameters<typeof createRunnerWork>[0]["agents"];
};

export type RunnerHttpOptions = {
  root: string;
  now?: () => number;
  repositoryAccess?: RunnerRepositoryAccessOptions;
  skillsRoot?: string;
  skillObjects?: RunFileObjects;
  publicUrl?: string | null;
  enrollment?: { url: string; listener: RunnerEnrollmentListener } | null;
  serverCa?: string | null;
  storageReports?: RunnerRoute;
  issueVms?: RunnerRoute;
  observeRequest?: (labels: RunnerRequestLabels, elapsedMs: number) => void;
  hostWarnings?: (runnerId: string) => readonly string[];
  latestRunnerVersion?: () => Promise<string | null>;
};

export async function openRunnerServices(options: RunnerServiceOptions) {
  if (!isAbsolute(options.root)) throw new Error("The runner folder must be an absolute path.");
  const work = createRunnerWork({
    store: options.db,
    eventKey: options.eventKey,
    providerPilot: options.providerPilot,
    agents: options.agents,
    onFirstHeartbeat: (runnerId) => models.refresh(runnerId),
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
  const results = createRunnerResults({ store: options.db, work, now: options.now });
  const health = createRunnerHealth({ store: options.db, work, now: options.now });
  const models = createRunnerModels({
    store: options.db,
    work,
    now: options.now,
    defaultProfiles: options.defaultProfiles,
    secretsDir: options.secretsDir,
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
  const workHttp = createRunnerWorkHttp(work, {
    skillsRoot: options.skillsRoot,
    skillObjects: options.skillObjects,
  });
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
  const { agentReadToken, revokeToken } = options.repositoryAccess ?? {};
  const agentRead =
    agentReadToken && revokeToken
      ? createAgentReadTokens({
          tokenFor: agentReadToken,
          revoke: revokeToken,
          store: secretList(join(options.root, AGENT_READ_FILE)),
          now: options.now,
        })
      : undefined;
  void agentRead?.recover();
  const agentReadAccess = agentRead ? createAgentReadAccess({ work, agentRead }) : undefined;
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
        (await workHttp(request, runnerId, name)) ??
        (await results.fetch(request, runnerId)) ??
        (await helpers.fetch(request, runnerId)) ??
        (await health.fetch(request, runnerId)) ??
        (await repository?.(request, runnerId)) ??
        (await agentReadAccess?.(request, runnerId)) ??
        (await repositoryCommands(request, runnerId)) ??
        (await artifacts.fetch(request, runnerId)) ??
        (await inputs.fetch(request, runnerId)) ??
        (await transcriptsHttp?.(request, runnerId)) ??
        (await agentSessionsHttp?.(request, runnerId)) ??
        (await runBundlesHttp?.(request, runnerId)) ??
        retiredRetroCommands(request) ??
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
      throw error;
    }));
  return {
    control,
    agentRead,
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
    async stop() {
      await runnerApi.stop();
      await enrollment?.stop();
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

const AGENT_READ_FILE = "agent-read-tokens.json";

function secretList(path: string) {
  return {
    read: () => z.array(z.string()).parse(JSON.parse(readSecretFile(path) ?? "[]")),
    async write(tokens: readonly string[]) {
      if (tokens.length) await saveSecret(path, JSON.stringify(tokens));
      else await removeSecret(path);
    },
  };
}

/* Invariant: Retros are gone from Paws, but runners released before that still poll for retro commands. They get an empty list, and a retro they still hold is released and refused, so it ends. */
export function retiredRetroCommands(request: Request): Response | null {
  const path = new URL(request.url).pathname;
  const json = (value: unknown, status = 200) =>
    Response.json(value, { status, headers: { "cache-control": "no-store" } });
  if (path === "/v1/retro-commands" && request.method === "GET") return json({ commands: [] });
  const match = /^\/v1\/retro-commands\/[^/]+\/(ack|input|result|released)$/.exec(path);
  if (!match || request.method !== "POST") return null;
  if (match[1] === "released") return json({ ok: true });
  return json({ error: "Retro command is fenced.", code: "fenced" }, 409);
}
