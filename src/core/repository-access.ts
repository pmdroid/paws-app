// Invariant: `owner/repo` as stored today, or `local:<ulid>` for a folder on this computer.
export type RepositoryId = string;

export const repositoryIdOf = (binding: { owner: string; repo: string }): RepositoryId =>
  binding.repo === "" ? binding.owner : `${binding.owner}/${binding.repo}`;

/* Invariant: `refused` means the host said no, so don't retry. `unavailable` means it gave no
 * answer, so retry later.
 */
export type HostAnswer<T> =
  | Readonly<{ state: "ready"; value: T }>
  | Readonly<{ state: "refused"; message: string }>
  | Readonly<{ state: "unavailable"; message: string; retryAt?: number }>;

// Security: Stays inside Paws. It never goes into a runner command, a runner answer or a log.
export type GitAccess = Readonly<{
  url: string;
  signIn: Readonly<{ username: string; token: string; expiresAt: number }> | null;
}>;

export type CommitBot = Readonly<{ login: string; name: string; email: string }>;

export type GitAccessOptions = Readonly<{ signal?: AbortSignal }>;

export interface RepositoryAccess {
  gitAccess(
    repository: RepositoryId,
    mode: "read" | "write",
    options?: GitAccessOptions,
  ): Promise<HostAnswer<GitAccess>>;
  bot(repository: RepositoryId, options?: GitAccessOptions): Promise<HostAnswer<CommitBot>>;
}
