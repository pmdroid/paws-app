import { trustedMainFile, upstreamMainFile } from "../closeout-spec";
import {
  invalidRepositoryVm,
  parseRepositoryVm,
  REPOSITORY_VM_PATH,
  type RepositoryVm,
} from "./parse";

export type RepositoryVmReader = (repo: string) => Promise<RepositoryVm>;

export const readRepositoryVm: RepositoryVmReader = async (repo) =>
  repositoryVmFrom(await upstreamMainFile(repo, REPOSITORY_VM_PATH));

const reads = new Map<Parameters<typeof trustedMainFile>[2], Map<string, Promise<RepositoryVm>>>();

export async function readMirrorRepositoryVm(
  mirror: string,
  remote?: Parameters<typeof trustedMainFile>[2],
): Promise<RepositoryVm> {
  let pending = reads.get(remote);
  if (!pending) reads.set(remote, (pending = new Map()));
  const existing = pending.get(mirror);
  if (existing) return existing;
  const read = trustedMainFile(mirror, REPOSITORY_VM_PATH, remote).then(repositoryVmFrom);
  pending.set(mirror, read);
  try {
    return await read;
  } finally {
    pending.delete(mirror);
    if (pending.size === 0) reads.delete(remote);
  }
}

function repositoryVmFrom(read: Awaited<ReturnType<typeof trustedMainFile>>): RepositoryVm {
  if (!read.ok)
    return { packages: [], error: `\`${REPOSITORY_VM_PATH}\` could not be read: ${read.message}` };
  if (read.bytes === null) return { packages: [] };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
  } catch {
    return invalidRepositoryVm("not UTF-8 text");
  }
  return parseRepositoryVm(text);
}
