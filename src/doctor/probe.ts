import { journalCaught } from "../journal";
import { mirrorPath } from "../acp";
import type { GitReader } from "../closeout-spec";
import {
  gitHubWebhookSecret,
  loadGitHubAppCredentials,
  loadRuntime,
  readTailscaleAuthKey,
  signInModeOf,
  tailscaleAuthKeyStatus,
  vmProviderTokenStatus,
  pawsPaths,
  type EnvSource,
  type VmProviderTokenStatus,
  type RuntimeConfig,
  type TailscaleAuthKeyStatus,
} from "../config";
import { KNOWN_VMS } from "../plugins";
import {
  distinctWorkspaceRepositoriesSteps,
  issueSourceInstallsSteps,
  latestGitHubDeliverySteps,
  oldestWorkspaceNameSteps,
  storedSignInSteps,
  storedWorkspaceModeSteps,
  vmProviderCheckSteps,
  type Db,
  type VmProviderCheckState,
} from "../db";
import { resolveLinearClient, type LinearClientResolution } from "../onboarding";
import { readRepositoryConfig, REPOSITORY_CONFIG_PATH } from "../repository-config";
import { tailscaleCredentialKind } from "../tailnet";
import type { DoctorCheck } from "./doctor";

export type GitHubDoctorFacts = {
  appId: string | null;
  privateKeyPath: string | null;
  privateKeyReadable?: boolean;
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
  githubDoctor: GitHubDoctorFacts;
  /* Invariant: The code host's own health rows. null when Paws has no code host. */
  codeHost: readonly DoctorCheck[] | null;
  webhooks: boolean;
  workspace?: string | null;
  githubDelivery?: { event: string; receivedAt: number } | null;
  vmKeys?: { id: string; label: string; status: VmProviderTokenStatus }[];
  tailscaleAuthKey?: TailscaleAuthKeyStatus;
  /* Why: With an OAuth client the doctor reports its setup check from Workspace › Runner VMs. */
  tailscaleSetup?: {
    kind: "oauth-client" | "auth-key" | null;
    check: { state: VmProviderCheckState; message: string } | null;
  };
  publicUrl: string | null;
  repos: string[];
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

/* Invariant: Gets the repositories that this Paws works on. */
export type CodeHostHealth = (
  repositories: readonly string[],
) => Promise<readonly DoctorCheck[] | null>;

export async function realProbeFacts(
  env: EnvSource,
  store: Db,
  git?: GitReader,
  codeHost: CodeHostHealth = async () => null,
): Promise<ProbeFacts> {
  const runtime = loadRuntime(env);
  const repos = await chosenRepositories(runtime, store);
  const [codeHostRows, pawsConfig] = await Promise.all([
    codeHost(repos),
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
  // Invariant: Without the public dashboard nobody signs in, so nothing says yet that this Paws runs without Linear.
  const signIn =
    signInModeOf(env) ??
    (await readPawsDb(store, (db) => db.run(storedSignInSteps))) ??
    (env.PAWS_PUBLIC_DASHBOARD === "1" ? "github" : null);
  return {
    configError: runtime.configError,
    linearConnected:
      signIn !== "github" ||
      linearInstalled ||
      runtime.linearClientId !== null ||
      (linearClient?.client ?? "unset") !== "unset",
    githubDoctor: {
      appId: runtime.env.githubAppId,
      privateKeyPath: runtime.env.githubAppPrivateKeyPath,
      privateKeyReadable: Boolean(loadGitHubAppCredentials(runtime.env.home, env)?.privateKeyPem),
    },
    codeHost: codeHostRows,
    webhooks: runtime.webhooks,
    githubWebhookSecret: gitHubWebhookSecret(runtime.env.home, env) !== null,
    githubDelivery: await readPawsDb(store, (db) => db.run(latestGitHubDeliverySteps)),
    workspace: await readPawsDb(store, (db) => db.run(oldestWorkspaceNameSteps)),
    publicUrl: runtime.publicUrl,
    repos,
    closeout: CLOSEOUT_POLICY_FACT,
    pawsConfig,
    linearClient,
    linearInstalled,
    local: (await readPawsDb(store, (db) => db.run(storedWorkspaceModeSteps))) === "local",
    ...vmProviderKeyFacts(runtime.env.home),
    tailscaleAuthKey: tailscaleAuthKeyStatus(runtime.env.home),
    tailscaleSetup: {
      kind: tailscaleKind(runtime.env.home),
      check: await readPawsDb(store, async (db) => {
        const row = await db.run((q) => vmProviderCheckSteps(q, "tailscale"));
        return row === null ? null : { state: row.state, message: row.message };
      }),
    },
  };
}

function tailscaleKind(home: string): "oauth-client" | "auth-key" | null {
  try {
    const kind = tailscaleCredentialKind(readTailscaleAuthKey(home, false));
    return kind === null ? null : kind === "oauth-client" ? kind : "auth-key";
  } catch (error) {
    journalCaught(error, "probe.tailscaleKind", null);
    return null;
  }
}

export function vmProviderKeyFacts(home: string): Pick<ProbeFacts, "vmKeys"> {
  return {
    vmKeys: KNOWN_VMS.flatMap(({ id, label }) => {
      const status = vmProviderTokenStatus(home, id);
      return status === "absent" ? [] : [{ id, label, status }];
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
