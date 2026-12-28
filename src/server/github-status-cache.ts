import type { RepositoryWithoutAccess } from "../plugins";

export type GitHubStatus = {
  status: string;
  installationUrl: string;
  repositoryCount: number;
  withoutAccess: readonly RepositoryWithoutAccess[];
};

export type GitHubStatusCache = ReturnType<typeof createGitHubStatusCache>;

export function createGitHubStatusCache(ttl = 60000) {
  const entries = new Map<string, { key: string; at: number; value: GitHubStatus }>();
  return {
    get(workspaceId: string, key: string, now: number) {
      const entry = entries.get(workspaceId);
      return entry && entry.key === key && now - entry.at < ttl ? entry.value : null;
    },
    set(workspaceId: string, key: string, now: number, value: GitHubStatus) {
      entries.set(workspaceId, { key, at: now, value });
      return value;
    },
    clear(workspaceId: string) {
      entries.delete(workspaceId);
    },
  };
}
