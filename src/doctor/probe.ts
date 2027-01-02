import { networkCheck, networkFor } from "../network";
import { journalCaught } from "../journal";
import { mirrorPath } from "../acp";
import type { GitReader } from "../closeout-spec";
import {
  gitHubWebhookSecret,
  loadGitHubAppCredentials,
  loadRunnerControl,
  loadRuntime,
  signInModeOf,
  vmProviderTokenStatus,
  type EnvSource,
  type VmProviderTokenStatus,
  type RuntimeConfig,
} from "../config";
import { KNOWN_VMS, shippedPluginLabel, type CodeHostTexts } from "../plugins";
import {
  distinctWorkspaceRepositoriesSteps,
  latestGitHubDeliverySteps,
  oldestWorkspaceNameSteps,
  storedWorkspaceModeSteps,
  type Db,
} from "../db";
import { readRepositoryConfig, REPOSITORY_CONFIG_PATH } from "../repository-config";

import type { DoctorCheck } from "./doctor";

export type GitHubDoctorFacts = {
  appId: string | null;
  privateKeyReadable: boolean;
};

/* Invariant: The running code host. `app` is null for a host that Paws connects without its app form. */
export type CodeHostFacts = Readonly<{
  name: string;
  label: string;
  app: string | null;
  texts: CodeHostTexts["health"];
  rows: readonly DoctorCheck[];
}>;

export type ProbeFacts = {
  configError: string | null;
  secrets?: { count: number; failed: string[] };
  githubDoctor: GitHubDoctorFacts;
  /* Invariant: null when Paws has no code host. */
  codeHost: CodeHostFacts | null;
  webhooks: boolean;
  workspace?: string | null;
  githubDelivery?: { event: string; receivedAt: number } | null;
  vmKeys?: { id: string; label: string; status: VmProviderTokenStatus }[];
  network?: { ok: boolean; detail: string };
  /* Invariant: The runners' private address when it is plain HTTP, otherwise null. */
  runnerHttp?: string | null;
  publicUrl: string | null;
  repos: string[];
  closeout: {
    ok: boolean;
    detail: string;
    fix: string | null;
  };
  pawsConfig: { ok: boolean; detail: string };
  githubWebhookSecret?: boolean;
  /* Invariant: The stored mode is local. A mode that can't be read leaves this unset, so every row stays required. */
  local?: boolean;
};

/* Invariant: Gets the repositories that this Paws works on. */
export type CodeHostHealth = (repositories: readonly string[]) => Promise<CodeHostFacts | null>;

export async function realProbeFacts(
  env: EnvSource,
  store: Db,
  git?: GitReader,
  codeHost: CodeHostHealth = async () => null,
): Promise<ProbeFacts> {
  signInModeOf(env);
  const runtime = loadRuntime(env);
  const repos = await chosenRepositories(runtime, store);
  const [host, pawsConfig] = await Promise.all([
    codeHost(repos),
    pawsConfigFact(runtime.env.home, repos, git),
  ]);
  return {
    configError: runtime.configError,
    githubDoctor: {
      appId: runtime.env.githubAppId,
      privateKeyReadable: Boolean(loadGitHubAppCredentials(runtime.env.home)?.privateKeyPem),
    },
    codeHost: host,
    webhooks: runtime.webhooks,
    githubWebhookSecret: gitHubWebhookSecret(runtime.env.home) !== null,
    githubDelivery: await readPawsDb(store, (db) => db.run(latestGitHubDeliverySteps)),
    workspace: await readPawsDb(store, (db) => db.run(oldestWorkspaceNameSteps)),
    publicUrl: runtime.publicUrl,
    runnerHttp: plainRunnerAddress(env, runtime),
    repos,
    closeout: CLOSEOUT_POLICY_FACT,
    pawsConfig,
    local: (await readPawsDb(store, (db) => db.run(storedWorkspaceModeSteps))) === "local",
    ...vmProviderKeyFacts(runtime.env.home),
    network:
      (await readPawsDb(store, async (db) => {
        const active = networkFor(db);
        return active ? networkCheck(active) : undefined;
      })) ?? undefined,
  };
}
function plainRunnerAddress(env: EnvSource, runtime: RuntimeConfig): string | null {
  try {
    const url = loadRunnerControl(env, runtime.env)?.enrollment?.url ?? null;
    return url?.startsWith("http:") ? url : null;
  } catch (error) {
    journalCaught(error, "probe.plainRunnerAddress", null);
    return null;
  }
}

export function vmProviderKeyFacts(home: string): Pick<ProbeFacts, "vmKeys"> {
  return {
    vmKeys: KNOWN_VMS.flatMap(({ id }) => {
      const status = vmProviderTokenStatus(home, id);
      return status === "absent"
        ? []
        : [{ id, label: shippedPluginLabel("vm-provider", id), status }];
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
        const { error, vm } = await readRepositoryConfig(path, { git });
        if (error !== undefined) return `${name}: ${error}`;
        return vm.providers
          ? null
          : `${name}: ${REPOSITORY_CONFIG_PATH} has no vm.providers, so it gets no new VM`;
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
