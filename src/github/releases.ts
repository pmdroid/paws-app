import { acquireOperationToken } from "./auth/provider";
import { githubCaller } from "./call-metrics";
import { repositoryGet } from "./compare";
import type { GitHubGitRepository } from "./git-reader";

export type RunnerReleaseLookup = (
  repository: string,
  mergeSha: string,
  signal?: AbortSignal,
) => Promise<string | null>;

type Release = { tag_name?: unknown; draft?: unknown };

function order(tag: string): number {
  const [major = 0, minor = 0, patch = 0] = (tag.match(/\d+/g) ?? []).map(Number);
  return (major * 1e6 + minor) * 1e6 + patch;
}

export function createRunnerReleaseLookup(
  locate: (repository: string) => GitHubGitRepository | null,
): RunnerReleaseLookup {
  const contains = new Map<string, boolean>();
  return (name, mergeSha, signal) => githubCaller("release", () => lookup(name, mergeSha, signal));
  async function lookup(name: string, mergeSha: string, signal?: AbortSignal) {
    const repository = locate(name);
    if (!repository) return null;
    const get = repositoryGet({
      ...repository,
      token: await acquireOperationToken(repository, "pr"),
      ...(signal ? { signal } : {}),
    });
    const releases: Release[] = [];
    for (let page = 1; ; page++) {
      const batch = (await get(`/releases?per_page=100&page=${page}`)) as unknown as Release[];
      if (!Array.isArray(batch)) throw new Error("GitHub returned no release list");
      releases.push(...batch);
      if (batch.length < 100) break;
    }
    let found: string | null = null;
    for (const release of releases) {
      if (release.draft === true || typeof release.tag_name !== "string") continue;
      const tag = release.tag_name;
      const key = JSON.stringify([name, tag, mergeSha]);
      let inside = contains.get(key);
      if (inside === undefined) {
        const status = (await get(`/compare/${mergeSha}...${encodeURIComponent(tag)}?per_page=1`))
          .status;
        inside = status === "ahead" || status === "identical";
        contains.set(key, inside);
      }
      if (inside && (found === null || order(tag) < order(found))) found = tag;
    }
    return found;
  }
}

export function createFakeRunnerReleases() {
  const calls: { repository: string; mergeSha: string }[] = [];
  const releases = new Map<string, string>();
  const lookup: RunnerReleaseLookup = async (repository, mergeSha) => {
    calls.push({ repository, mergeSha });
    return releases.get(mergeSha) ?? null;
  };
  return { calls, releases, lookup };
}
