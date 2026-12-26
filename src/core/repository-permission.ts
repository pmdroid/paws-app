export type RepositoryPermission = "write" | "read" | "unknown";

const PERMISSION_CACHE_MS = 10 * 60_000;

export function cachedRepositoryPermission(
  now: () => number = Date.now,
): (
  repository: string,
  login: string,
  read: () => Promise<RepositoryPermission>,
) => Promise<RepositoryPermission> {
  const cache = new Map<string, { at: number; answer: Promise<RepositoryPermission> }>();
  return (repository, login, read) => {
    const key = `${repository}\n${login}`.toLowerCase();
    const hit = cache.get(key);
    if (hit && now() - hit.at < PERMISSION_CACHE_MS) return hit.answer;
    const answer = read().catch((): RepositoryPermission => "unknown");
    cache.set(key, { at: now(), answer });
    return answer;
  };
}
