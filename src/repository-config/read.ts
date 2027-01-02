import { untilAborted } from "../core";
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
  type RepositoryVmRead,
} from "./parse";

// Invariant: Reads the file at the newest `main` unless a commit is given.
export type RepositoryConfigReader = (
  repo: string,
  commit?: string,
  signal?: AbortSignal,
) => Promise<RepositoryConfig>;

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

const probeChecks = new WeakMap<RepositoryConfig, () => ReturnType<typeof readMainPolicy>>();
// Invariant: Only the Closeout policy reader judges probes, because it also reads the files they name.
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
  signal = AbortSignal.timeout(60_000),
): Promise<RepositoryConfig> {
  signal.throwIfAborted();
  const key = commit === undefined ? mirror : `${mirror} ${commit}`;
  let pending = reads.get(remote);
  if (!pending) reads.set(remote, (pending = new Map()));
  const existing = pending.get(key);
  if (existing) return untilAborted(signal, () => existing);
  const read = untilAborted(signal, () =>
    trustedMainFile(mirror, REPOSITORY_CONFIG_PATH, remote, commit),
  ).then((file) => {
    let values: Record<string, unknown> | undefined;
    const config = repositoryConfigFrom(file, (plugins) => {
      values = plugins;
    });
    if (file.ok) {
      config.mainCommit = file.commit;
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

const unreadable = `\`${REPOSITORY_CONFIG_PATH}\` could not be read`;

export function createRepositoryVmReader(
  remote: Parameters<typeof trustedMainFile>[2],
  onError: (error: unknown) => void,
  timeoutMs = 30_000,
  onRead?: () => unknown,
) {
  type Need = { cpus: number; memoryGb: number };
  const cache = new Map<
    string,
    { file: RepositoryVmRead; need?: Need; expires: number } | Promise<void>
  >();
  const load = async (mirror: string) => {
    const timer = new AbortController();
    let need: Need | undefined;
    let file: RepositoryVmRead = { packages: [], error: unreadable };
    try {
      const fallback: RepositoryConfig = { vm: { packages: [] }, error: `${unreadable} in time` };
      const timeout = setTimeout(timeoutMs, fallback, { signal: timer.signal });
      const read = trustedMainFile(mirror, REPOSITORY_CONFIG_PATH, remote);
      const result = await Promise.race([read, timeout]);
      const config = "ok" in result ? repositoryConfigFrom(result) : result;
      if (config.error) onError(new Error(config.error));
      file = config.missing
        ? { ...config.vm, missing: true }
        : config.error
          ? { ...config.vm, error: config.error }
          : config.vm;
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
      onRead?.();
    }
  };

  const read = (mirror: string): RepositoryVmRead | undefined => {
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
): RepositoryConfig {
  if (!read.ok) {
    const answered = "kind" in read ? read.kind : undefined;
    const unread = read.message === `could not read ${REPOSITORY_CONFIG_PATH}`;
    const unusable = read.message.startsWith(`${REPOSITORY_CONFIG_PATH} is `);
    return {
      vm: { packages: [] },
      ...(unusable
        ? {}
        : {
            kind: "unavailable",
            retryAfterMs: "retryAfterMs" in read ? read.retryAfterMs : undefined,
          }),
      ...(unusable || unread || answered === "unavailable" ? {} : { mainRefused: true }),
      error:
        answered === "unavailable"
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
  return parseRepositoryConfig(text, "all", receivePlugins);
}
