import type { RepositoryBinding } from "../core";
import type { GitExec } from "../git";
import {
  createAppTokenProvider,
  readinessClient,
  type GitHubBinding,
  type GitHubClient,
} from "../github";
import type { PublicationGuard } from "./publication";

export function guardGitHubPublication(
  guard: PublicationGuard,
  github: GitHubBinding,
  repository: RepositoryBinding,
): GitHubBinding & { gitExec: GitExec } {
  const guardedRequest = async (
    request: Parameters<GitHubClient["request"]>[0],
    mutation: boolean,
  ) => {
    if (request.method !== "GET") {
      const merging = mergesPullRequest(request);
      await guard.check(merging ? "merge" : "pr", merging, mutation && !readsGraphQL(request));
    }
    await guard.current();
    const pullText = writesPullText(request);
    if (pullText) await guard.assertPublishable(pullText.number);
    return github.client.request({ ...request, signal: guard.within(request.signal) });
  };
  const client = readinessClient(github.client, (request) => guardedRequest(request, true));
  const provider =
    github.tokenProvider ??
    createAppTokenProvider({
      client: { request: (request) => guardedRequest(request, false) },
      appId: github.appId,
      installationId: github.installationId,
      privateKeyPem: github.privateKeyPem,
      owner: repository.owner,
      repo: repository.repo,
    });
  return {
    ...github,
    client,
    gitExec: guard.gitExec,
    tokenProvider: {
      mode: provider.mode,
      async tokenFor(purpose) {
        await guard.check(purpose);
        await guard.current();
        const token = await provider.tokenFor(purpose);
        await guard.check(purpose, false, true);
        await guard.current();
        return token;
      },
    },
  };
}

function readsGraphQL(request: Parameters<GitHubClient["request"]>[0]): boolean {
  const query = (request.body as { query?: unknown } | undefined)?.query;
  return request.path === "/graphql" && typeof query === "string" && /^\s*query\b/.test(query);
}

function mergesPullRequest(request: Parameters<GitHubClient["request"]>[0]): boolean {
  if (request.method === "PUT") return request.path.endsWith("/merge");
  const query = (request.body as { query?: unknown } | undefined)?.query;
  return (
    request.path === "/graphql" &&
    typeof query === "string" &&
    query.trimStart().startsWith("mutation EnqueuePullRequest")
  );
}

function writesPullText(request: {
  method: string;
  path: string;
}): { number: number | null } | null {
  const path = request.path.split("?")[0] ?? "";
  if (request.method === "POST" && /\/pulls$/.test(path)) return { number: null };
  const edit = /\/pulls\/(\d+)$/.exec(path);
  if (request.method === "PATCH" && edit) return { number: Number(edit[1]) };
  const comment = /\/issues\/(\d+)\/comments$/.exec(path);
  if (request.method === "POST" && comment) return { number: Number(comment[1]) };
  const artifact = /\/pulls\/(\d+)\/artifacts\/[^/]+$/.exec(path);
  if (request.method === "PUT" && artifact) return { number: Number(artifact[1]) };
  if (request.method === "PATCH" && /\/issues\/comments\/\d+$/.test(path)) return { number: null };
  return null;
}
