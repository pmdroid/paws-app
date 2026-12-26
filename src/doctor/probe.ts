import { journalCaught } from "../journal";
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
  vmProviders,
  type RuntimeConfig,
  type TailscaleAuthKeyStatus,
} from "../config";
import {
  distinctWorkspaceRepositoriesSteps,
  issueSourceInstallsSteps,
  latestGitHubDeliverySteps,
  oldestWorkspaceNameSteps,
  storedWorkspaceModeSteps,
  type Db,
} from "../db";
import { createFetchGitHubClient, mintInstallationToken, signAppJwt } from "../github";
import { resolveLinearClient, type LinearClientResolution } from "../onboarding";
import { readRepositoryConfig, REPOSITORY_CONFIG_PATH } from "../repository-config";
import { doctorAgentProfiles } from "./agents";

export const GITHUB_RATE_HEADROOM = 100;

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

export type GitHubDoctorFacts = {
  appId: string | null;
  installationId: string | null;
  privateKeyPath: string | null;
  privateKeyReadable?: boolean;
  installation: { ok: boolean; detail: string };
  push: { ok: boolean; detail: string };
  rate: { ok: boolean; detail: string };
  events: { ok: boolean; detail: string };
  issues?: { ok: boolean; detail: string };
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
  workspace?: string | null;
  githubDelivery?: { event: string; receivedAt: number } | null;
  vmKeys?: { id: string; label: string; status: ExeDevTokenStatus }[];
  tailscaleAuthKey?: TailscaleAuthKeyStatus;
  publicUrl: string | null;
  repos: string[];
  claudeAdapter: { ok: boolean; detail: string };
  codexAdapter: { ok: boolean; detail: string };
  closeout: {
    ok: boolean;
    detail: string;
    fix: string | null;
  };
  pawsConfig: { ok: boolean; detail: string };
  githubWebhookSecret?: boolean;
  linearClient?: Pick<LinearClientResolution, "client" | "webhook" | "error"> | null;
  /* Security: Linear is connected or meant to be. False only when people sign in with GitHub and no Linear OAuth client is set, so Doctor leaves out its Linear rows. Missing means connected. */
  linearConnected?: boolean;
  /* Invariant: A workspace has a connected Linear install. Its plugin reports the connection itself. */
  linearInstalled?: boolean;
  /* Invariant: The stored mode is local. A mode that can't be read leaves this unset, so every row stays required. */
  local?: boolean;
};

/* Why: The Linear plugin's own health rows report the connection, the viewer, the team and the webhook, so Doctor only decides whether its Linear setup rows apply. */
export function linearConnected(facts: ProbeFacts): boolean {
  return facts.linearInstalled === true;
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
  const [githubDoctor, pawsConfig] = await Promise.all([
    githubDoctorFact(runtime, repo, env),
    pawsConfigFact(runtime.env.home, repos, git),
  ]);
  const linearInstalled =
    (await readPawsDb(store, (db) =>
      db.run(function* (q) {
        const installs = yield* issueSourceInstallsSteps(q, null, "linear");
        return installs.some((row) => row.state === "connected" && row.revokedAt === null);
      }),
    )) ?? false;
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
      linearInstalled ||
      runtime.linearClientId !== null ||
      (linearClient?.client ?? "unset") !== "unset",
    agentProfiles,
    githubDoctor,
    webhooks: runtime.webhooks,
    githubWebhookSecret: gitHubWebhookSecret(runtime.env.home, env) !== null,
    githubDelivery: await readPawsDb(store, (db) => db.run(latestGitHubDeliverySteps)),
    workspace: await readPawsDb(store, (db) => db.run(oldestWorkspaceNameSteps)),
    publicUrl: runtime.publicUrl,
    repos,
    claudeAdapter: agents.has("claude") ? adapterFact("implementer") : unused,
    codexAdapter: agents.has("codex") ? adapterFact("reviewer") : unused,
    closeout: CLOSEOUT_POLICY_FACT,
    pawsConfig,
    linearClient,
    linearInstalled,
    local: (await readPawsDb(store, (db) => db.run(storedWorkspaceModeSteps))) === "local",
    ...vmProviderKeyFacts(runtime.env.home),
    tailscaleAuthKey: tailscaleAuthKeyStatus(runtime.env.home),
  };
}

export function vmProviderKeyFacts(home: string): Pick<ProbeFacts, "vmKeys"> {
  const providers = vmProviders();
  const defaultProvider = providers.find((p) => "member" in p && p.member);
  return {
    vmKeys: providers.flatMap((provider) => {
      const { id, label } = provider;
      const status = vmProviderTokenStatus(home, id);
      return provider === defaultProvider || status !== "absent" ? [{ id, label, status }] : [];
    }),
  };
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

async function chosenRepositories(runtime: RuntimeConfig, store: Db | null): Promise<string[]> {
  const chosen =
    (await readPawsDb(store, (db) => db.run(distinctWorkspaceRepositoriesSteps))) ?? [];
  return [...new Set([...chosen, ...runtime.repos])];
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
    const permissions = body["permissions"];
    const issuesWrite = isRecord(permissions) && permissions["issues"] === "write";
    const issuesEvent = Array.isArray(body["events"]) && body["events"].includes("issues");
    const missing = [
      ...(!issuesWrite ? ["Issues read and write access"] : []),
      ...(!issuesEvent ? ["Issues events"] : []),
    ];
    facts.issues = {
      ok: !missing.length,
      detail: missing.length
        ? "GitHub Issues intake needs " + missing.join(" and ")
        : "Issues write access and events available",
    };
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
