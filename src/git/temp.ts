import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sharedWithPlugins } from "../core";
import { hostOperationOwner } from "../host-operation";

const temp = sharedWithPlugins("git.temp", () => ({ root: null as string | null }));

export function useGitTempDirectory(root: string | null): void {
  temp.root = root;
}

/* Why: A folder named after an operation is removed with it, and other operations use this one. */
export function sharedGitTempDirectory(prefix: string): Promise<string> {
  return mkdtemp(path.join(temp.root ?? tmpdir(), prefix));
}

export function gitTempDirectory(prefix: string): Promise<string> {
  const owner = hostOperationOwner();
  const named = owner !== undefined && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(owner);
  return mkdtemp(path.join(temp.root ?? tmpdir(), named ? `${prefix}${owner}-` : prefix));
}
