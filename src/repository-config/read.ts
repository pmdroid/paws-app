import { setImmediate, setTimeout } from "node:timers/promises";
import { trustedMainFile, upstreamMainFile } from "../closeout-spec";
import {
  invalidRepositoryConfig,
  parseRepositoryConfig,
  REPOSITORY_CONFIG_PATH,
  type RepositoryConfig,
  type RepositoryVm,
} from "./parse";

export type RepositoryConfigReader = (repo: string) => Promise<RepositoryConfig>;

export const readRepositoryConfig: RepositoryConfigReader = async (repo) =>
  repositoryConfigFrom(await upstreamMainFile(repo, REPOSITORY_CONFIG_PATH));

const reads = new Map<
  Parameters<typeof trustedMainFile>[2],
  Map<string, Promise<RepositoryConfig>>
>();

export async function readMirrorRepositoryConfig(
  mirror: string,
  remote?: Parameters<typeof trustedMainFile>[2],
): Promise<RepositoryConfig> {
  let pending = reads.get(remote);
  if (!pending) reads.set(remote, (pending = new Map()));
  const existing = pending.get(mirror);
  if (existing) return existing;
  const read = readMirror(mirror, remote);
  pending.set(mirror, read);
  try {
    return await read;
  } finally {
    pending.delete(mirror);
    if (pending.size === 0) reads.delete(remote);
  }
}

function readMirror(mirror: string, remote: Parameters<typeof trustedMainFile>[2]) {
  return trustedMainFile(mirror, REPOSITORY_CONFIG_PATH, remote).then((file) => ({
    ...repositoryConfigFrom(file),
    ...(file.ok ? { mainCommit: file.commit } : {}),
  }));
}

export function createRepositoryVmReader(
  remote: Parameters<typeof trustedMainFile>[2],
  onError: (error: unknown) => void,
  timeoutMs = 30_000,
) {
  const cache = new Map<string, { file: RepositoryVm; expires: number }>();
  const pending = new Map<string, Promise<void>>();
  const load = async (mirror: string) => {
    const timer = new AbortController();
    let file: RepositoryVm = { packages: [] };
    try {
      const fallback = { vm: file, error: "repository VM requirements read timed out" };
      const timeout = setTimeout(timeoutMs, fallback, { signal: timer.signal });
      const config = await Promise.race([readMirror(mirror, remote), timeout]);
      if (config.error) onError(new Error(config.error));
      file = config.vm;
    } catch (error) {
      onError(error);
    } finally {
      timer.abort();
      cache.set(mirror, { file, expires: Date.now() + 60_000 });
      pending.delete(mirror);
    }
  };

  return (mirror: string): RepositoryVm | undefined => {
    const cached = cache.get(mirror);
    if (cached && Date.now() < cached.expires) return cached.file;
    if (!pending.has(mirror)) pending.set(mirror, setImmediate(mirror).then(load));
    return undefined;
  };
}

function repositoryConfigFrom(
  read: Awaited<ReturnType<typeof upstreamMainFile>>,
): RepositoryConfig {
  if (!read.ok)
    return {
      vm: { packages: [] },
      error: `\`${REPOSITORY_CONFIG_PATH}\` could not be read: ${read.message}`,
    };
  if (read.bytes === null) return { vm: { packages: [] } };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
  } catch {
    return invalidRepositoryConfig("not UTF-8 text");
  }
  return parseRepositoryConfig(text);
}
