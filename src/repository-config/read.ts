import { setImmediate, setTimeout } from "node:timers/promises";
import {
  mainTestChecks,
  PolicyReadUnavailable,
  readMainPolicy,
  trustedMainFile,
  upstreamMainFile,
  type GitReader,
} from "../closeout-spec";
import {
  invalidRepositoryConfig,
  parseRepositoryConfig,
  REPOSITORY_CONFIG_PATH,
  type RepositoryConfig,
  type RepositoryVm,
} from "./parse";

// Invariant: Reads the file at the newest `main` unless a commit is given.
export type RepositoryConfigReader = (repo: string, commit?: string) => Promise<RepositoryConfig>;

export async function readRepositoryConfig(
  repo: string,
  requiredOriginMain?: { git?: GitReader },
): Promise<RepositoryConfig> {
  if (!requiredOriginMain)
    return repositoryConfigFrom(await upstreamMainFile(repo, REPOSITORY_CONFIG_PATH));
  const file = await trustedMainFile(repo, REPOSITORY_CONFIG_PATH, requiredOriginMain.git);
  if (file.ok && file.bytes === null)
    return {
      vm: { packages: [] },
      error: `\`${REPOSITORY_CONFIG_PATH}\` is missing on origin/main`,
    };
  return repositoryConfigFrom(file);
}

// Security: Unvalidated repository settings never enter serialized profiles or diagnostics.
const overrides = new WeakMap<
  RepositoryConfig,
  { commit: string; values: Record<string, unknown> }
>();
export function trustedPluginOverrides(file: RepositoryConfig) {
  return overrides.get(file);
}

const pipelines = new WeakMap<RepositoryConfig, { commit: string; entries: unknown }>();
export function trustedPipeline(file: RepositoryConfig) {
  return pipelines.get(file);
}

const probeChecks = new WeakMap<RepositoryConfig, () => ReturnType<typeof readMainPolicy>>();
/** What is wrong with the file's probes. The Closeout policy reader finds that, with the files they name. */
export async function probesError(file: RepositoryConfig): Promise<string | undefined> {
  const policy = await probeChecks.get(file)?.();
  if (!policy || !("ok" in policy)) return undefined;
  if (policy.kind === "unavailable")
    throw new PolicyReadUnavailable(policy.message, policy.retryAfterMs, REPOSITORY_CONFIG_PATH);
  return policy.probes ? policy.message : undefined;
}

const reads = new Map<
  Parameters<typeof trustedMainFile>[2],
  Map<string, Promise<RepositoryConfig>>
>();

export async function readMirrorRepositoryConfig(
  mirror: string,
  remote?: Parameters<typeof trustedMainFile>[2],
  commit?: string,
): Promise<RepositoryConfig> {
  const key = commit === undefined ? mirror : `${mirror} ${commit}`;
  let pending = reads.get(remote);
  if (!pending) reads.set(remote, (pending = new Map()));
  const existing = pending.get(key);
  if (existing) return existing;
  const read = trustedMainFile(mirror, REPOSITORY_CONFIG_PATH, remote, commit).then((file) => {
    let values: Record<string, unknown> | undefined;
    let entries: unknown;
    const config = repositoryConfigFrom(
      file,
      (plugins) => {
        values = plugins;
      },
      (value) => {
        entries = value;
      },
    );
    if (file.ok) {
      config.mainCommit = file.commit;
      if (entries !== undefined && !config.error)
        pipelines.set(config, { commit: file.commit, entries });
      if (config.probes?.length)
        probeChecks.set(config, () => readMainPolicy(mirror, file.commit, remote));
      if (values && !config.error) overrides.set(config, { commit: file.commit, values });
    }
    return config;
  });
  pending.set(key, read);
  try {
    return await read;
  } finally {
    pending.delete(key);
    if (pending.size === 0) reads.delete(remote);
  }
}

export function createRepositoryVmReader(
  remote: Parameters<typeof trustedMainFile>[2],
  onError: (error: unknown) => void,
  timeoutMs = 30_000,
) {
  type Need = { cpus: number; memoryGb: number };
  const cache = new Map<
    string,
    { file: RepositoryVm; need?: Need; expires: number } | Promise<void>
  >();
  const load = async (mirror: string) => {
    const timer = new AbortController();
    let need: Need | undefined;
    let file: RepositoryVm = { packages: [] };
    try {
      const fallback = { vm: file, error: "repository VM requirements read timed out" };
      const timeout = setTimeout(timeoutMs, fallback, { signal: timer.signal });
      const read = trustedMainFile(mirror, REPOSITORY_CONFIG_PATH, remote);
      const result = await Promise.race([read, timeout]);
      const config = "ok" in result ? repositoryConfigFrom(result) : result;
      if (config.error) onError(new Error(config.error));
      file = config.vm;
      if ("ok" in result && result.ok) {
        const checks = await Promise.race([
          mainTestChecks(mirror, undefined, result.commit, remote),
          timeout.then(() => null),
        ]);
        if (checks?.length)
          need = {
            cpus: Math.max(...checks.map((check) => check.resources.cpus)),
            memoryGb: Math.max(...checks.map((check) => check.resources.memory_gb)),
          };
      }
    } catch (error) {
      onError(error);
    } finally {
      timer.abort();
      cache.set(mirror, { file, need, expires: Date.now() + 60_000 });
    }
  };

  const read = (mirror: string): RepositoryVm | undefined => {
    const cached = cache.get(mirror);
    if (cached instanceof Promise) return undefined;
    if (cached && Date.now() < cached.expires) return cached.file;
    cache.set(mirror, setImmediate(mirror).then(load));
    return undefined;
  };
  return Object.assign(read, {
    testNeed(mirror: string) {
      const entry = cache.get(mirror);
      return entry instanceof Promise ? undefined : entry?.need;
    },
  });
}

function repositoryConfigFrom(
  read: Awaited<ReturnType<typeof trustedMainFile>> | Awaited<ReturnType<typeof upstreamMainFile>>,
  receivePlugins?: (value: Record<string, unknown>) => void,
  receivePipeline?: (value: unknown) => void,
): RepositoryConfig {
  if (!read.ok) {
    const kind = "kind" in read ? read.kind : undefined;
    return {
      vm: { packages: [] },
      ...(kind
        ? { kind, retryAfterMs: "retryAfterMs" in read ? read.retryAfterMs : undefined }
        : {}),
      error:
        kind === "unavailable"
          ? read.message
          : `\`${REPOSITORY_CONFIG_PATH}\` could not be read: ${read.message}`,
    };
  }
  if (read.bytes === null)
    return {
      vm: { packages: [] },
      missing: true,
      error: `\`${REPOSITORY_CONFIG_PATH}\` is missing on main`,
    };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
  } catch {
    return invalidRepositoryConfig("not UTF-8 text");
  }
  return parseRepositoryConfig(text, "all", receivePlugins, receivePipeline);
}
