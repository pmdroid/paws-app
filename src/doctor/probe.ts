import { journalCaught } from "../journal";
import { readSecretFile } from "../credentials";
import { existsSync } from "node:fs";
import { mirrorPath, resolveAdapter } from "../acp";
import type { GitReader } from "../closeout-spec";
import {
  gitHubWebhookSecret,
  loadGitHubAppCredentials,
  loadRuntime,
  signInModeOf,
  tailscaleAuthKeyStatus,
  vmProviderTokenStatus,
  pawsPaths,
  type AgentProfiles,
  type EnvSource,
  type ExeDevTokenStatus,
  type MemberVmProviderName,
  type RuntimeConfig,
  type TailscaleAuthKeyStatus,
} from "../config";
import {
  distinctWorkspaceRepositoriesSteps,
  latestGitHubDeliverySteps,
  linearWebhookWarningSteps,
  memberVmProvidersSteps,
  oldestWorkspaceNameSteps,
  type Db,
  type LinearWebhookWarning,
} from "../db";
import { createFetchGitHubClient, mintInstallationToken, signAppJwt } from "../github";
import { createLinearClient, readStoredToken } from "../linear";
import { resolveLinearClient, type LinearClientResolution } from "../onboarding";
import { readRepositoryConfig, REPOSITORY_CONFIG_PATH } from "../repository-config";
import { doctorAgentProfiles } from "./agents";

/** Core REST calls left for the App installation. Below this, doctor reports no headroom. */
export const GITHUB_RATE_HEADROOM = 100;

/** Webhook events Paws acts on. A missing one silently drops reviews, comments or CI results. */
export const GITHUB_APP_EVENTS = [
  "check_run",
  "check_suite",
  "status",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "issue_comment",
  "merge_group",
  "push",
  "release",
] as const;

/** GitHub App checks against the first chosen repository. */
export type GitHubDoctorFacts = {
  /** GitHub App id from the environment or the App saved in Settings. */
  appId: string | null;
  /** Configured installation id. Doctor also finds it from the repository. */
  installationId: string | null;
  privateKeyPath: string | null;
  privateKeyReadable?: boolean;
  installation: { ok: boolean; detail: string };
  push: { ok: boolean; detail: string };
  rate: { ok: boolean; detail: string };
  /** The App's webhook event subscriptions against `GITHUB_APP_EVENTS`. */
  events: { ok: boolean; detail: string };
};

export type ProbeFacts = {
  configError: string | null;
  secrets?: {
    where: string;
    count: number;
    failed: string[];
    stored: string[] | null;
    files?: { kept: number; retired: string[] };
  };
  agentProfiles?: AgentProfiles[];
  githubDoctor: GitHubDoctorFacts;
  webhooks: boolean;
  linearWebhook?: LinearWebhookWarning | null;
  workspace?: string | null;
  githubDelivery?: { event: string; receivedAt: number } | null;
  exeDevToken?: ExeDevTokenStatus;
  boatToken?: ExeDevTokenStatus;
  tailscaleAuthKey?: TailscaleAuthKeyStatus;
  publicUrl: string | null;
  /** `owner/repo` names the workspace chose, plus `PAWS_GITHUB_REPOS`. */
  repos: string[];
  team: string | null;
  teamId: string | null;
  claudeAdapter: { ok: boolean; detail: string };
  codexAdapter: { ok: boolean; detail: string };
  closeout: {
    ok: boolean;
    detail: string;
    /** One next step when the policy did not load. */
    fix: string | null;
  };
  pawsConfig: { ok: boolean; detail: string };
  githubWebhookSecret?: boolean;
  linearClient?: Pick<LinearClientResolution, "client" | "webhook" | "error"> | null;
  /**
   * Linear is connected or meant to be. False only when people sign in with GitHub and no Linear
   * credential is set, so Doctor leaves out its Linear rows. Missing means connected.
   */
  linearConnected?: boolean;
  linear: {
    attempted: boolean;
    reachable: boolean;
    viewerId: string | null;
    viewerMatches: boolean;
    teamFound: boolean;
    error: string | null;
  };
};

/** Paws holds a Linear credential: an access token from the environment or a stored token. */
export function linearConnected(facts: ProbeFacts): boolean {
  return facts.linear.attempted;
}

export async function realProbeFacts(
  env: EnvSource,
  store: Db,
  git?: GitReader,
): Promise<ProbeFacts> {
  const runtime = loadRuntime(env);
  const repos = await chosenRepositories(runtime, store);
  const repo = splitRepo(repos[0] ?? null);
  const agentProfiles = doctorAgentProfiles(runtime.file);
  const agents = new Set(
    agentProfiles.flatMap((profile) => [profile.implementer.agent, profile.reviewer.agent]),
  );
  const unused = { ok: true, detail: "not required by configured agent profiles" };
  const [linear, githubDoctor, pawsConfig] = await Promise.all([
    linearFact(runtime, store),
    githubDoctorFact(runtime, repo, env),
    pawsConfigFact(runtime.env.home, repos, git),
  ]);
  const linearClient = await readPawsDb(store, async (db) => {
    const { client, webhook, error } = await resolveLinearClient(
      db,
      pawsPaths(runtime.env.home).secretsDir,
      env,
    );
    return { client, webhook, error };
  });
  return {
    configError: runtime.configError,
    linearConnected:
      signInModeOf(env) !== "github" ||
      linear.attempted ||
      runtime.linearClientId !== null ||
      (linearClient?.client ?? "unset") !== "unset",
    agentProfiles,
    githubDoctor,
    webhooks: runtime.webhooks,
    githubWebhookSecret: gitHubWebhookSecret(runtime.env.home, env) !== null,
    linearWebhook: await readPawsDb(store, (db) =>
      db.run((q) => linearWebhookWarningSteps(q, Date.now())),
    ),
    githubDelivery: await readPawsDb(store, (db) => db.run(latestGitHubDeliverySteps)),
    workspace: await readPawsDb(store, (db) => db.run(oldestWorkspaceNameSteps)),
    publicUrl: runtime.publicUrl,
    repos,
    team: runtime.linearTeam,
    teamId: runtime.linearTeamId,
    claudeAdapter: agents.has("claude") ? adapterFact("implementer") : unused,
    codexAdapter: agents.has("codex") ? adapterFact("reviewer") : unused,
    closeout: CLOSEOUT_POLICY_FACT,
    pawsConfig,
    linear,
    linearClient,
    ...(await vmProviderKeyFacts(runtime.env.home, store)),
    tailscaleAuthKey: tailscaleAuthKeyStatus(runtime.env.home),
  };
}

export async function vmProviderKeyFacts(
  home: string,
  store: Db | null,
): Promise<Pick<ProbeFacts, "exeDevToken" | "boatToken">> {
  const used = new Set<MemberVmProviderName>([
    "exe-dev",
    ...((await readPawsDb(store, (db) => db.run(memberVmProvidersSteps))) ?? []),
  ]);
  const status = (provider: MemberVmProviderName) =>
    used.has(provider) ? { status: vmProviderTokenStatus(home, provider) } : null;
  const exeDev = status("exe-dev");
  const boat = status("boat");
  return {
    ...(exeDev && { exeDevToken: exeDev.status }),
    ...(boat && { boatToken: boat.status }),
  };
}

async function storedLinearToken(
  runtime: ReturnType<typeof loadRuntime>,
  store: Db | null,
): Promise<string | null> {
  const secretsDir = pawsPaths(runtime.env.home).secretsDir;
  const stored = await readPawsDb(store, (db) => readStoredToken(db, secretsDir));
  if (stored) return stored.accessToken;
  try {
    const file: unknown = JSON.parse(readSecretFile(runtime.linearTokenFile, false) ?? "null");
    const token = (file as { accessToken?: unknown } | null)?.accessToken;
    return typeof token === "string" && token.length > 0 ? token : null;
  } catch (error) {
    journalCaught(error, "probe.storedLinearToken.parse", null);
    return null;
  }
}

async function readPawsDb<T>(store: Db | null, read: (db: Db) => Promise<T>): Promise<T | null> {
  if (store === null) return null;
  try {
    return await read(store);
  } catch (error) {
    journalCaught(error, "probe.readPawsDb.read", null);
    return null;
  }
}

function adapterFact(role: "implementer" | "reviewer"): { ok: boolean; detail: string } {
  const bin = role === "implementer" ? "claude-agent-acp" : "codex-acp";
  try {
    const command = resolveAdapter(role).command;
    if (!existsSync(command)) {
      return { ok: false, detail: `${bin} is not installed at ${command}` };
    }
    return { ok: true, detail: `${bin} at ${command}` };
  } catch (error) {
    journalCaught(error, "probe.adapterFact.resolveAdapter", null);
    const message = error instanceof Error ? error.message : `${bin} is not installed`;
    return { ok: false, detail: message };
  }
}

const CLOSEOUT_POLICY_FACT: ProbeFacts["closeout"] = {
  ok: true,
  detail: "policy loads from each repository's origin/main on the runner",
  fix: null,
};

async function pawsConfigFact(
  home: string,
  repos: string[],
  git?: GitReader,
): Promise<ProbeFacts["pawsConfig"]> {
  if (repos.length === 0) return { ok: false, detail: "no repository is chosen" };
  const results = await Promise.all(
    repos.map(async (name) => {
      const repo = splitRepo(name);
      if (!repo) return `${name}: repository must be owner/name`;
      try {
        const path = mirrorPath(home, repo.owner, repo.repo);
        const { error } = await readRepositoryConfig(path, { git });
        return error === undefined ? null : `${name}: ${error}`;
      } catch (error) {
        journalCaught(error, "probe.pawsConfigFact.read", null);
        const detail = error instanceof Error ? error.message : String(error);
        return `${name}: ${detail}`;
      }
    }),
  );
  const failures = results.filter((result) => result !== null);
  return failures.length > 0
    ? { ok: false, detail: failures.join("\n") }
    : { ok: true, detail: `${REPOSITORY_CONFIG_PATH} loads from each repository's origin/main` };
}

/** Workspace repository choices from the Paws database, then `PAWS_GITHUB_REPOS`. */
async function chosenRepositories(runtime: RuntimeConfig, store: Db | null): Promise<string[]> {
  const chosen =
    (await readPawsDb(store, (db) => db.run(distinctWorkspaceRepositoriesSteps))) ?? [];
  return [...new Set([...chosen, ...runtime.repos])];
}

async function linearFact(
  runtime: ReturnType<typeof loadRuntime>,
  store: Db | null,
): Promise<ProbeFacts["linear"]> {
  const empty = {
    attempted: false,
    reachable: false,
    viewerId: null,
    viewerMatches: false,
    teamFound: false,
    error: null,
  };
  const credential = runtime.linearAccessToken ?? (await storedLinearToken(runtime, store));
  if (credential === null) return empty;
  const token = async () => credential;
  try {
    const client = createLinearClient({
      auth: { hasToken: async () => true, ensureFresh: token, forceRefresh: token },
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(8_000) }),
    });
    const teamId = runtime.linearTeamId;
    const data =
      teamId === null
        ? await client.query("query Viewer { viewer { id } }")
        : await client.query(
            `query ViewerTeam($id: String!) {
              viewer { id }
              team(id: $id) { id key }
            }`,
            { id: teamId },
          );
    const root = isRecord(data) ? data : {};
    const viewer = isRecord(root["viewer"]) ? readString(root["viewer"], "id") : null;
    const team = isRecord(root["team"]) ? root["team"] : null;
    const viewerMatches =
      viewer !== null && (runtime.linearViewerId === null || runtime.linearViewerId === viewer);
    return {
      attempted: true,
      reachable: viewer !== null,
      viewerId: viewer,
      viewerMatches,
      teamFound: teamId !== null && team !== null,
      error: viewer === null ? "Linear viewer id was missing" : null,
    };
  } catch (error) {
    journalCaught(error, "probe.linearFact.createLinearClient", null);
    const message = error instanceof Error ? error.message : "Linear could not be reached";
    return { ...empty, attempted: true, error: message };
  }
}

function splitRepo(value: string | null): { owner: string; repo: string } | null {
  if (value === null) return null;
  const slash = value.indexOf("/");
  if (slash <= 0 || slash !== value.lastIndexOf("/")) return null;
  const owner = value.slice(0, slash);
  const repo = value.slice(slash + 1);
  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) return null;
  return { owner, repo };
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function githubDoctorFact(
  runtime: RuntimeConfig,
  repo: { owner: string; repo: string } | null,
  source: EnvSource,
): Promise<GitHubDoctorFacts> {
  const env = runtime.env;
  const saved = loadGitHubAppCredentials(env.home, source);
  const name = repo === null ? null : `${repo.owner}/${repo.repo}`;
  const facts: GitHubDoctorFacts = {
    appId: env.githubAppId,
    installationId: env.githubAppInstallationId,
    privateKeyPath: env.githubAppPrivateKeyPath,
    privateKeyReadable: Boolean(saved?.privateKeyPem),
    installation: { ok: false, detail: "GitHub App credentials are missing" },
    push: { ok: false, detail: "GitHub App installation was not checked" },
    rate: { ok: false, detail: "rate limit was not read" },
    events: { ok: false, detail: "GitHub App events were not read" },
  };
  const appId = env.githubAppId;
  if (appId === null || saved === null) return facts;
  if (repo === null || name === null) {
    facts.installation = { ok: false, detail: "no repository is chosen" };
    return facts;
  }
  const privateKeyPem = saved.privateKeyPem;
  if (!privateKeyPem) {
    facts.installation = { ok: false, detail: "GitHub App private key could not be read" };
    return facts;
  }
  try {
    const client = createFetchGitHubClient((input, init) =>
      fetch(input, { ...init, signal: AbortSignal.timeout(8_000) }),
    );
    const jwt = signAppJwt(appId, privateKeyPem);
    const app = await client.request({ method: "GET", path: "/app", token: jwt });
    facts.events = appEventsFact(app.status, app.body);
    const installed = await client.request({
      method: "GET",
      path: `/repos/${repo.owner}/${repo.repo}/installation`,
      token: jwt,
    });
    const body = isRecord(installed.body) ? installed.body : {};
    if (installed.status !== 200 || typeof body["id"] !== "number") {
      facts.installation = { ok: false, detail: `the GitHub App is not installed on ${name}` };
      return facts;
    }
    const installationId = String(body["id"]);
    if (body["suspended_at"] != null) {
      facts.installation = { ok: false, detail: `installation ${installationId} is suspended` };
      return facts;
    }
    if (env.githubAppInstallationId !== null && env.githubAppInstallationId !== installationId) {
      facts.installation = {
        ok: false,
        detail: `GITHUB_APP_INSTALLATION_ID ${env.githubAppInstallationId} does not match installation ${installationId} on ${name}`,
      };
      return facts;
    }
    facts.installation = { ok: true, detail: `installation ${installationId} on ${name}` };
    facts.push = { ok: false, detail: `no push access to ${name}` };
    const minted = await mintInstallationToken({
      client,
      appId,
      installationId,
      privateKeyPem,
      owner: repo.owner,
      repo: repo.repo,
      access: "write",
    });
    facts.push = { ok: true, detail: `push access to ${name}` };
    const rate = await githubGet(minted.token, "/rate_limit");
    const remaining = coreRemaining(rate.body);
    if (!rate.ok || remaining === null) {
      facts.rate = { ok: false, detail: "rate limit was not read" };
    } else if (remaining < GITHUB_RATE_HEADROOM) {
      facts.rate = { ok: false, detail: `${remaining} remaining` };
    } else {
      facts.rate = { ok: true, detail: `${remaining} remaining` };
    }
  } catch (error) {
    journalCaught(error, "probe.githubDoctorFact.createFetchGitHubClient", null);
    const message = error instanceof Error ? error.message : "GitHub could not be reached";
    if (!facts.installation.ok) facts.installation = { ok: false, detail: message };
    else if (!facts.push.ok) facts.push = { ok: false, detail: `${facts.push.detail}: ${message}` };
  }
  return facts;
}

/** Which of `GITHUB_APP_EVENTS` the App's `GET /app` body does not subscribe to. */
export function appEventsFact(status: number, body: unknown): { ok: boolean; detail: string } {
  const events = isRecord(body) && Array.isArray(body["events"]) ? body["events"] : null;
  if (status !== 200 || events === null)
    return { ok: false, detail: "GitHub App events could not be read" };
  const missing = GITHUB_APP_EVENTS.filter((event) => !events.includes(event));
  return missing.length === 0
    ? { ok: true, detail: `subscribed to ${GITHUB_APP_EVENTS.length} events Paws uses` }
    : { ok: false, detail: `not subscribed to ${missing.join(", ")}` };
}

type GitHubGet = {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
  header(name: string): string | null;
};

async function githubGet(token: string, path: string): Promise<GitHubGet> {
  const response = await fetch(`https://api.github.com${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "paws",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    signal: AbortSignal.timeout(8_000),
  });
  const text = await response.text();
  let parsed: unknown = {};
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch (caughtError3) {
      journalCaught(caughtError3, "probe.githubGet.parse", null);
      parsed = {};
    }
  }
  const body = isRecord(parsed) ? parsed : {};
  return {
    ok: response.ok,
    status: response.status,
    body,
    header(name: string) {
      return response.headers.get(name);
    },
  };
}

function coreRemaining(body: Record<string, unknown>): number | null {
  const resources = isRecord(body["resources"]) ? body["resources"] : null;
  const core = resources !== null && isRecord(resources["core"]) ? resources["core"] : null;
  if (core === null) return null;
  const remaining = core["remaining"];
  return typeof remaining === "number" && Number.isFinite(remaining) ? remaining : null;
}
