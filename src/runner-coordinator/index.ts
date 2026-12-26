import { journalCaught } from "../journal";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdirSync } from "node:fs";
import { z } from "zod";
import { isAbsolute, join } from "node:path";
import { createRunnerInputStore } from "../runner-inputs";
import { createRunnerModels, type createRunnerModelCatalog } from "../runner-models";
import type { AgentProfiles } from "../config";
import {
  readSecretFile,
  removeSecret,
  saveSecret,
  secretFileExists,
  uncopiedSecretFile,
} from "../credentials";
import { createRunnerControl, createRunnerHttp } from "../runner-control";
import { startEnrollmentListener, type RunnerEnrollmentListener } from "./enrollment-listener";
import {
  initializeRunnerAuthority,
  openRunnerAuthority,
  startRunnerListener,
  type RunnerListener,
  type RunnerRequestLabels,
} from "../runner-identity";
import { createRunnerResults } from "../runner-results";
import { createRunnerHelpers } from "../runner-helpers";
import { takeRejectedFields, type SignedRunnerCommand } from "../runner-protocol";
import { createRunnerHealth } from "../runner-health";
import type { WorkspacePrincipal } from "../workspace";
import { createRunnerWork, createRunnerWorkHttp, runnerFailureStatus } from "../runner-work";
import type { GitHubApp } from "../github";
import type { RepositoryAccess } from "../core";
import { createGitProxyHttp } from "../git-proxy";
import {
  createAgentReadAccess,
  createAgentReadTokens,
  createRepositoryCommandAccess,
  createRunnerRepositoryAccess,
} from "../runner-repository-access";
import { createRepositoryCommandsHttp } from "../runner-repository-commands";
import { createRunnerArtifactStore } from "../runner-artifacts";
import {
  createRunnerTranscripts,
  createRunnerTranscriptsHttp,
  type RunnerTranscriptObjects,
} from "../runner-transcripts";
import { createSealedRunnerFiles, type RunFileObjects } from "../run-files";
import { createRunBundles, createRunBundlesHttp, type RunBundleObjects } from "../runner-bundles";
import { runnerCommandRuns, type Db } from "../db";
import {
  createAgentSessions,
  createAgentSessionsHttp,
  type AgentSessionObjects,
} from "../agent-sessions";

export type RunnerRepositoryAccessOptions = {
  github: GitHubApp;
  installationForRepository(repository: string): Promise<string | null>;
  checkpointBot?: (repository: string) => Promise<{ appId: string; login: string; id: number }>;
  revokeToken?: (token: string) => Promise<void>;
  granted?: (runId: string, repository: string) => Promise<{ commit: string } | null>;
  listed?: (runId: string, repository: string) => Promise<string | null>;
  host?: Pick<RepositoryAccess, "gitAccess">;
};

const SIGNING_FILE = "runner-command-key.pem";
const AUTHORITY_FILE = "runner-authority.json";

export async function initializeRunnerCoordinator(root: string) {
  const ensured = await ensureRunnerCoordinator(root);
  if (!ensured.created) throw new Error("Runner authority already exists");
  return ensured.signingKeys;
}

export async function ensureRunnerCoordinator(
  root: string,
  createCommandKey: () => string = newCommandKey,
) {
  if (!isAbsolute(root)) throw new Error("Runner identity path must be absolute.");
  const authorityPath = join(root, AUTHORITY_FILE);
  const keyPath = rootKey(root);
  const hasAuthority = secretFileExists(authorityPath);
  const hasKey = secretFileExists(keyPath);
  if (hasAuthority && hasKey)
    return { created: false, signingKeys: signingIdentity(root).signingKeys };
  if (uncopiedSecretFile(authorityPath) || uncopiedSecretFile(keyPath))
    throw new Error(
      "Runner identity files are not in the database secret table. Paws will not replace them with a new authority.",
    );
  if (hasAuthority || hasKey)
    throw new Error(
      `Runner identity is incomplete: ${hasAuthority ? SIGNING_FILE : AUTHORITY_FILE} is missing. Restore it from backup.`,
    );
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const written: string[] = [];
  try {
    await initializeRunnerAuthority(root);
    written.push(authorityPath);
    await saveSecret(keyPath, createCommandKey(), true);
    written.push(keyPath);
    return { created: true, signingKeys: signingIdentity(root).signingKeys };
  } catch (error) {
    for (const path of written.reverse()) await removeSecret(path);
    throw error;
  }
}

function newCommandKey() {
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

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
  defaultProfiles?: () => AgentProfiles;
  modelCatalog?: ReturnType<typeof createRunnerModelCatalog>;
  checkSignIn?: boolean;
  providerPilot?: Parameters<typeof createRunnerWork>[0]["providerPilot"];
};

export type RunnerHttpOptions = {
  root: string;
  tls: { key: string; cert: string };
  hostname?: string;
  port: number;
  now?: () => number;
  repositoryAccess?: RunnerRepositoryAccessOptions;
  skillsRoot?: string;
  skillObjects?: RunFileObjects;
  publicUrl?: string | null;
  runnerUrl?: string | null;
  enrollment?: { url: string; listener: RunnerEnrollmentListener } | null;
  serverCa?: string | null;
  storageReports?: RunnerRoute;
  issueVms?: RunnerRoute;
  observeRequest?: (labels: RunnerRequestLabels, elapsedMs: number) => void;
  hostWarnings?: (runnerId: string) => readonly string[];
  latestRunnerVersion?: () => Promise<string | null>;
};

export async function openRunnerServices(options: RunnerServiceOptions) {
  if (!isAbsolute(options.root)) throw new Error("Runner identity path must be absolute.");
  const signing = signingIdentity(options.root);
  const work = createRunnerWork({
    store: options.db,
    keyId: signing.signingKeys[0].keyId,
    privateKey: signing.privateKey,
    eventKey: options.eventKey,
    providerPilot: options.providerPilot,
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
  });
  const helpers = createRunnerHelpers({
    store: options.db,
    credentials: (runnerId, envelopes) => work.attachCredentials(runnerId, envelopes),
    keyId: signing.signingKeys[0].keyId,
    privateKey: signing.privateKey,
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
    signingKeys: signing.signingKeys,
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
    attachCredentials: (runnerId: string, envelopes: SignedRunnerCommand[]) =>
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
  if (!isAbsolute(options.root)) throw new Error("Runner identity path must be absolute.");
  const authority = openRunnerAuthority(options.root);
  const { work, results, helpers, health, artifacts, inputs, signingKeys } = services;
  const db = services.db;
  let listener: RunnerListener | undefined;
  const control = createRunnerControl({
    store: db,
    authority,
    disconnect: (fingerprint) => listener?.revoke(fingerprint),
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
      if (!enrollmentUrl || !listener) return null;
      const runnerApi = new URL(options.runnerUrl ?? enrollmentUrl);
      if (!options.runnerUrl) runnerApi.port = String(listener.port);
      return {
        controlPlaneUrl: new URL(enrollmentUrl).origin,
        runnerApiUrl: runnerApi.origin,
        ...(options.serverCa ? { serverCa: options.serverCa } : {}),
      };
    },
  });
  const repository = options.repositoryAccess
    ? createRunnerRepositoryAccess({ ...options.repositoryAccess, work, now: options.now })
    : undefined;
  const host = options.repositoryAccess?.host;
  const gitProxy =
    host &&
    createGitProxyHttp({
      store: db,
      work,
      helpers,
      host,
      listed: options.repositoryAccess?.listed,
      now: options.now,
    });
  const revokeToken = options.repositoryAccess?.revokeToken;
  const agentRead =
    options.repositoryAccess && revokeToken
      ? createAgentReadTokens({
          ...options.repositoryAccess,
          revoke: revokeToken,
          store: secretList(join(options.root, AGENT_READ_FILE)),
          now: options.now,
        })
      : undefined;
  void agentRead?.recover();
  const agentReadAccess = agentRead ? createAgentReadAccess({ work, agentRead }) : undefined;
  const repositoryCommands = createRepositoryCommandsHttp({ store: db, now: options.now });
  const repositoryCommandAccess = options.repositoryAccess
    ? createRepositoryCommandAccess({ ...options.repositoryAccess, store: db, now: options.now })
    : undefined;
  const transcriptsHttp = services.transcripts
    ? createRunnerTranscriptsHttp(services.transcripts)
    : undefined;
  const agentSessionsHttp = services.agentSessions
    ? createAgentSessionsHttp(services.agentSessions)
    : undefined;
  const runBundlesHttp = services.runBundles && createRunBundlesHttp(services.runBundles);
  listener = await startRunnerListener({
    tls: { ...options.tls, ca: authority.certificate },
    hostname: options.hostname,
    port: options.port,
    now: options.now,
    takeLogDetail: takeRejectedFields,
    ...(options.observeRequest ? { observe: options.observeRequest } : {}),
    async authorize(peer) {
      try {
        return await control.authenticate(peer);
      } catch (caughtError1) {
        journalCaught(caughtError1, "runner-coordinator.authorize.authenticate", null);
        if (runnerFailureStatus(caughtError1) === 503) throw caughtError1;
        return false;
      }
    },
    revoked: (peer) => control.revoked(peer),
    async fetch(request, peer, { id: runnerId, name }) {
      const renewal = await http.runner(request, peer);
      if (renewal) return withSigningKeys(renewal, signingKeys);
      return (
        (await gitProxy?.(request, runnerId)) ??
        (await workHttp(request, runnerId, name)) ??
        (await results.fetch(request, runnerId)) ??
        (await helpers.fetch(request, runnerId)) ??
        (await health.fetch(request, runnerId)) ??
        (await repository?.(request, runnerId)) ??
        (await agentReadAccess?.(request, runnerId)) ??
        (await repositoryCommands(request, runnerId)) ??
        (await repositoryCommandAccess?.(request, runnerId)) ??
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
  const hostEnrollment = async (request: Request) =>
    withSigningKeys(await http.hostEnrollment(request), signingKeys);
  const enrollment =
    options.enrollment &&
    (await startEnrollmentListener(options.enrollment.listener, hostEnrollment).catch(
      async (error: unknown) => {
        await listener?.stop();
        throw error;
      },
    ));
  const timer = setInterval(() => {
    control.expireConnections().catch((error: unknown) => {
      journalCaught(error, "runner-coordinator.startRunnerHttp.expireConnections", null);
    });
  }, 1000);
  timer.unref();
  return {
    port: listener.port,
    control,
    agentRead,
    async reloadTls(tls: { key: string; cert: string }) {
      await listener.reload({ ...tls, ca: authority.certificate });
      await enrollment?.reload(tls);
    },
    async browser(request: Request, principal: WorkspacePrincipal, sessionIds: readonly string[]) {
      return (
        (await http.browser(request, principal, sessionIds)) ?? health.browser(request, principal)
      );
    },
    enrollmentPort: enrollment?.port ?? null,
    hostEnrollment,
    async stop() {
      clearInterval(timer);
      await enrollment?.stop();
      await listener?.stop();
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
    port: http.port,
    enrollmentPort: http.enrollmentPort,
    control: http.control,
    agentRead: http.agentRead,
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

function rootKey(root: string) {
  return join(root, SIGNING_FILE);
}

function signingIdentity(root: string) {
  const pem = readSecretFile(rootKey(root));
  if (!pem) throw new Error("Runner command signing key is missing.");
  const privateKey = createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== "ed25519")
    throw new Error("Runner command signing requires Ed25519.");
  const publicKeyPem = createPublicKey(privateKey)
    .export({ type: "spki", format: "pem" })
    .toString();
  const keyId = createHash("sha256").update(publicKeyPem).digest("hex");
  return { privateKey, signingKeys: [{ keyId, publicKeyPem }] as const };
}

async function withSigningKeys(
  response: Response,
  signingKeys: readonly { keyId: string; publicKeyPem: string }[],
) {
  if (!response.ok) return response;
  const body: unknown = await response.json();
  if (body === null || typeof body !== "object")
    throw new Error("Invalid runner identity response.");
  return Response.json("certificate" in body ? { ...body, signingKeys } : body, {
    status: response.status,
    headers: response.headers,
  });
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
