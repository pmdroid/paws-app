import { git, GitError } from "../acp";
import {
  createAppTokenProvider,
  GitCommandError,
  PullRequestWithheldError,
  readinessClient,
  type GitExec,
  type GitHubBinding,
  type GitHubClient,
  type TokenPurpose,
} from "../github";
import type { RepositoryBinding } from "../core";

export function guardGitHubPublication(input: {
  github: GitHubBinding;
  repository: RepositoryBinding;
  signal: AbortSignal;
  gitExec?: GitExec;
  onCleanupFailure(): void | Promise<void>;
  isCurrent(fresh?: boolean): Promise<boolean>;
  assert(purpose?: TokenPurpose, merging?: boolean, fresh?: boolean): Promise<void>;
  /** Around each push: `before` may refuse it, `after` hears that it worked. */
  push?: { before(): Promise<void>; after(): Promise<void> };
  publishable?: () => Promise<boolean>;
}): GitHubBinding & { gitExec: GitExec } {
  const current = async (fresh = false) => {
    input.signal.throwIfAborted();
    if (!(await input.isCurrent(fresh))) throw new Error("The Linear publication was superseded.");
  };
  const check = async (purpose?: TokenPurpose, merging = false, fresh = false) => {
    await current(fresh);
    await input.assert(purpose, merging, fresh);
    await current(fresh);
  };
  const guardedRequest = async (
    request: Parameters<GitHubClient["request"]>[0],
    mutation: boolean,
  ) => {
    if (request.method !== "GET") {
      const merging = mergesPullRequest(request);
      await check(merging ? "merge" : "pr", merging, mutation && !readsGraphQL(request));
    }
    await current();
    const pullText = writesPullText(request);
    if (pullText && input.publishable && !(await input.publishable().catch(() => false)))
      throw new PullRequestWithheldError(pullText.number);
    return input.github.client.request({
      ...request,
      signal: request.signal ? AbortSignal.any([input.signal, request.signal]) : input.signal,
    });
  };
  const client = readinessClient(input.github.client, (request) => guardedRequest(request, true));
  const provider =
    input.github.tokenProvider ??
    createAppTokenProvider({
      client: { request: (request) => guardedRequest(request, false) },
      appId: input.github.appId,
      installationId: input.github.installationId,
      privateKeyPem: input.github.privateKeyPem,
      owner: input.repository.owner,
      repo: input.repository.repo,
    });
  const ownedGitExec: GitExec =
    input.gitExec ??
    (async (args, options) => {
      try {
        return {
          stdout: await git(args, { ...options, onCleanupFailure: input.onCleanupFailure }),
          stderr: "",
        };
      } catch (error) {
        if (error instanceof GitError) throw new GitCommandError(args, error.stderr);
        throw error;
      }
    });
  return {
    ...input.github,
    client,
    async gitExec(args, options) {
      const pushing = args.includes("push");
      if (pushing) {
        await check("push", false, true);
        await input.push?.before();
      }
      await current();
      const result = await ownedGitExec(args, {
        ...options,
        signal: options.signal ? AbortSignal.any([input.signal, options.signal]) : input.signal,
      });
      if (pushing) await input.push?.after();
      return result;
    },
    tokenProvider: {
      mode: provider.mode,
      async tokenFor(purpose) {
        await check(purpose);
        await current();
        const token = await provider.tokenFor(purpose);
        await check(purpose, false, true);
        await current();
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
