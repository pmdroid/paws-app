import type { RepositoryId } from "../core";

// Invariant: Who asks, and for which repository. Each case is checked against the grant that exists today.
export type GitReadTarget =
  | Readonly<{ kind: "run"; runId: string; generation: number; repository: RepositoryId }>
  | Readonly<{ kind: "repository_command"; commandId: string }>
  | Readonly<{ kind: "helper"; commandId: string; repository: RepositoryId }>;

export const GIT_READ_BODY_LIMIT = 16 * 1024 * 1024;

export function isGitReadPath(path: string): boolean {
  return /^\/v1\/(?:runs|repository-commands|helper-commands)\/[^/]+\/git\//.test(path);
}
