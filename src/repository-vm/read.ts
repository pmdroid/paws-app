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

export async function readMirrorRepositoryVm(
  mirror: string,
  remote?: Parameters<typeof trustedMainFile>[2],
): Promise<RepositoryVm> {
  return repositoryVmFrom(await trustedMainFile(mirror, REPOSITORY_VM_PATH, remote));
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
