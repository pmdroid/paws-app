import { journalCaught } from "../journal";
import { acquireOperationToken } from "./auth/provider";
import type { GitHubTokenProvider } from "./auth/types";
import type { GitHubClient } from "./types";

export type RepositoryPermission = "write" | "read" | "unknown";

const PUSH_ROLES = new Set(["admin", "maintain", "write"]);
const BUILT_IN_ROLES = new Set([...PUSH_ROLES, "triage", "read", "none"]);
const PERMISSION_TIMEOUT_MS = 3_000;
const PERMISSION_CACHE_MS = 10 * 60_000;

export async function readCollaboratorPermission(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  login: string;
  tokenProvider?: GitHubTokenProvider;
  appId?: string;
  installationId?: string;
  privateKeyPem?: string;
}): Promise<RepositoryPermission> {
  const signal = AbortSignal.timeout(PERMISSION_TIMEOUT_MS);
  const deadline = new Promise<RepositoryPermission>((resolve) =>
    signal.addEventListener("abort", () => resolve("unknown"), { once: true }),
  );
  return Promise.race([deadline, readPermission(input, signal)]);
}

async function readPermission(
  input: Parameters<typeof readCollaboratorPermission>[0],
  signal: AbortSignal,
): Promise<RepositoryPermission> {
  try {
    const token = await acquireOperationToken(input, "merge");
    const response = await input.client.request({
      method: "GET",
      path: `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/collaborators/${encodeURIComponent(input.login)}/permission`,
      token,
      signal,
    });
    if (response.status === 404) return "read";
    if (response.status !== 200) return "unknown";
    const body = (response.body ?? {}) as { permission?: unknown; role_name?: unknown };
    const named = typeof body.role_name === "string" ? body.role_name.toLowerCase() : "";
    const role = BUILT_IN_ROLES.has(named) ? named : String(body.permission ?? "").toLowerCase();
    return PUSH_ROLES.has(role) ? "write" : "read";
  } catch (error) {
    journalCaught(error, "github.readCollaboratorPermission", null);
    return "unknown";
  }
}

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
