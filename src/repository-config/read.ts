import { trustedMainFile, upstreamMainFile } from "../closeout-spec";
import {
  invalidRepositoryConfig,
  parseRepositoryConfig,
  REPOSITORY_CONFIG_PATH,
  type RepositoryConfig,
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
  const read = trustedMainFile(mirror, REPOSITORY_CONFIG_PATH, remote).then((file) => ({
    ...repositoryConfigFrom(file),
    ...(file.ok ? { mainCommit: file.commit } : {}),
  }));
  pending.set(mirror, read);
  try {
    return await read;
  } finally {
    pending.delete(mirror);
    if (pending.size === 0) reads.delete(remote);
  }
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
