import { mapLimited } from "../core";

export type GitHubStatus = { status: string; installationUrl: string; repositoryCount: number };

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

export function everyLimited<T>(
  items: readonly T[],
  limit: number,
  test: (item: T) => Promise<boolean>,
) {
  let stopped = false;
  return new Promise<boolean>((resolve, reject) => {
    const stop = (settle: () => void) => {
      stopped = true;
      settle();
    };
    const check = async (item: T) => (await test(item)) || stop(() => resolve(false));
    mapLimited(items, limit, check, () => stopped).then(
      () => resolve(true),
      (caught: unknown) => stop(() => reject(caught)),
    );
  });
}
