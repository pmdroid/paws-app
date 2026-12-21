import { memberGitHubCommit, type MemberGitHubIdentity } from "../core";
import { acquireOperationToken } from "./auth/provider";
import type { GitHubTokenProvider } from "./auth/types";
import { repoApiPath } from "./client";
import { GitHubHttpError, type GitHubClient } from "./types";

type HeadRead = {
  client: GitHubClient;
  owner: string;
  repo: string;
  tokenProvider?: GitHubTokenProvider;
  appId?: string;
  installationId?: string;
  privateKeyPem?: string;
  signal?: AbortSignal;
};

/** The head of open pull request `number`, or null when it is not open in this repository. */
export async function readOpenPullHead(
  input: HeadRead & { number: number },
): Promise<string | null> {
  input.signal?.throwIfAborted();
  const token = await acquireOperationToken(input, "pr");
  const read = await input.client.request({
    method: "GET",
    path: repoApiPath(input.owner, input.repo, `/pulls/${input.number}`),
    token,
    signal: input.signal,
  });
  const pull: unknown = read.body;
  if (read.status !== 200 || typeof pull !== "object" || pull === null)
    throw new Error(`Could not read pull request #${input.number}`);
  const body = pull as {
    state?: unknown;
    head?: { sha?: unknown; repo?: { full_name?: unknown } };
  };
  if (body.state !== "open" || body.head?.repo?.full_name !== `${input.owner}/${input.repo}`)
    return null;
  return typeof body.head.sha === "string" ? body.head.sha : null;
}

export async function readLinkedPull(input: HeadRead & { number: number }) {
  input.signal?.throwIfAborted();
  const read = await input.client.request({
    method: "GET",
    path: repoApiPath(input.owner, input.repo, `/pulls/${input.number}`),
    token: await acquireOperationToken(input, "pr"),
    signal: input.signal,
  });
  if (read.status === 404) return null;
  const body = read.body as {
    state?: unknown;
    title?: unknown;
    head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null };
  } | null;
  const { ref, sha, repo } = body?.head ?? {};
  if (read.status !== 200 || typeof ref !== "string" || typeof sha !== "string")
    throw new Error(`Could not read pull request #${input.number}`);
  const head = typeof repo?.full_name === "string" ? repo.full_name.toLowerCase() : null;
  return {
    open: body!.state === "open",
    fork: head !== `${input.owner}/${input.repo}`.toLowerCase(),
    title: typeof body!.title === "string" ? body!.title : "",
    headBranch: ref,
    headSha: sha,
  };
}

export async function canPushToRepository(input: HeadRead): Promise<boolean> {
  input.signal?.throwIfAborted();
  await acquireOperationToken(input, "push");
  return true;
}

export async function hasOpenPullOnPrefix(input: HeadRead & { prefix: string }): Promise<boolean> {
  input.signal?.throwIfAborted();
  const token = await acquireOperationToken(input, "pr");
  const repository = `${input.owner}/${input.repo}`.toLowerCase();
  for (let page = 1; page <= 10; page++) {
    const listed = await input.client.request({
      method: "GET",
      path: repoApiPath(input.owner, input.repo, `/pulls?state=open&per_page=100&page=${page}`),
      token,
      signal: input.signal,
    });
    if (listed.status !== 200 || !Array.isArray(listed.body))
      throw new Error(`Could not list the open pull requests of ${repository}`);
    const pulls = listed.body as {
      state?: unknown;
      head?: { ref?: unknown; repo?: { full_name?: unknown } | null };
    }[];
    if (
      pulls.some(
        ({ state, head }) =>
          state === "open" &&
          String(head?.repo?.full_name).toLowerCase() === repository &&
          typeof head?.ref === "string" &&
          head.ref.startsWith(input.prefix),
      )
    )
      return true;
    if (pulls.length < 100) return false;
  }
  throw new Error(`${repository} has more open pull requests than Paws reads`);
}

/** The open pull request whose head is `branch` in this repository, or null when there is none. */
export async function readOpenPullOnBranch(
  input: HeadRead & { branch: string },
): Promise<{ number: number; head: string | null; url: string | null } | null> {
  input.signal?.throwIfAborted();
  const token = await acquireOperationToken(input, "pr");
  const query = new URLSearchParams({
    head: `${input.owner}:${input.branch}`,
    state: "open",
    per_page: "100",
  });
  const listed = await input.client.request({
    method: "GET",
    path: repoApiPath(input.owner, input.repo, `/pulls?${query}`),
    token,
    signal: input.signal,
  });
  if (listed.status !== 200 || !Array.isArray(listed.body))
    throw new GitHubHttpError(listed, `Could not list the open pull requests of ${input.branch}`);
  const repository = `${input.owner}/${input.repo}`.toLowerCase();
  const pull = (
    listed.body as {
      number?: unknown;
      state?: unknown;
      html_url?: unknown;
      head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null };
    }[]
  ).find(
    ({ number, state, head }) =>
      typeof number === "number" &&
      state !== "closed" &&
      (head?.ref === undefined || head.ref === input.branch) &&
      (head?.repo?.full_name === undefined ||
        String(head.repo.full_name).toLowerCase() === repository),
  );
  if (!pull) return null;
  return {
    number: pull.number as number,
    head: typeof pull.head?.sha === "string" ? pull.head.sha.toLowerCase() : null,
    url: typeof pull.html_url === "string" ? pull.html_url : null,
  };
}

/**
 * The tip of `branch` on GitHub and whether it is `sha` or descends from it. A missing branch or
 * commit reads as `{ head: null, contains: false }`.
 */
export async function branchContains(
  input: HeadRead & { branch: string; sha: string },
): Promise<{ head: string | null; contains: boolean; commits: BranchArrival[] }> {
  input.signal?.throwIfAborted();
  const token = await acquireOperationToken(input, "pr");
  const compared = await input.client.request({
    method: "GET",
    path: repoApiPath(
      input.owner,
      input.repo,
      `/compare/${encodeURIComponent(input.sha)}...${encodeURIComponent(input.branch)}`,
    ),
    token,
    signal: input.signal,
  });
  if (compared.status === 404) return { head: null, contains: false, commits: [] };
  const body: unknown = compared.body;
  if (compared.status !== 200 || typeof body !== "object" || body === null)
    throw new Error(`Could not compare ${input.branch} with ${input.sha}`);
  const { status, commits } = body as { status?: unknown; commits?: unknown };
  const last = Array.isArray(commits)
    ? (commits.at(-1) as { sha?: unknown } | undefined)
    : undefined;
  const head = status === "identical" ? input.sha : typeof last?.sha === "string" ? last.sha : null;
  const listed = (status === "behind" || !Array.isArray(commits) ? [] : commits) as {
    sha?: unknown;
    author?: { login?: unknown } | null;
    commit?: { message?: unknown };
  }[];
  return {
    head,
    contains: status === "identical" || status === "ahead",
    commits: listed.map((entry) => ({
      sha: String(entry.sha).toLowerCase(),
      author: String(entry.author?.login ?? "unknown"),
      subject: String(entry.commit?.message ?? "").split("\n")[0]!,
    })),
  };
}

/**
 * Whether `sha` is already on `branch` on GitHub and GitHub records it as a workspace member's
 * commit: authored by the member's account and committed by them, or signed by GitHub's web-flow.
 * The agent can't push to the branch, so a commit it made never passes.
 */
export async function remoteMemberCommit(
  input: HeadRead & { branch: string; sha: string },
  members: readonly MemberGitHubIdentity[],
): Promise<boolean> {
  if (members.length === 0 || !(await branchContains(input)).contains) return false;
  const token = await acquireOperationToken(input, "pr");
  const read = await input.client.request({
    method: "GET",
    path: repoApiPath(input.owner, input.repo, `/commits/${encodeURIComponent(input.sha)}`),
    token,
    signal: input.signal,
  });
  const body = read.body as {
    author?: { id?: unknown } | null;
    committer?: { id?: unknown; login?: unknown } | null;
    commit?: { verification?: { verified?: unknown } };
  } | null;
  if (read.status !== 200 || !body) return false;
  const verified = body.commit?.verification?.verified === true;
  return memberGitHubCommit(members, body.author, body.committer, verified);
}

export type BranchArrival = { sha: string; author: string; subject: string };

/**
 * What GitHub holds for `branch`: the state of its latest pull request into main and how many of
 * its commits main lacks. A missing branch has no commits.
 */
export async function readBranchWork(
  input: HeadRead & { branch: string },
): Promise<{ pull: "open" | "closed" | "merged" | null; commits: number }> {
  input.signal?.throwIfAborted();
  const token = await acquireOperationToken(input, "pr");
  const query = new URLSearchParams({
    state: "all",
    head: `${input.owner}:${input.branch}`,
    base: "main",
    sort: "created",
    direction: "desc",
    per_page: "1",
  });
  const listed = await input.client.request({
    method: "GET",
    path: repoApiPath(input.owner, input.repo, `/pulls?${query}`),
    token,
    signal: input.signal,
  });
  if (listed.status !== 200 || !Array.isArray(listed.body))
    throw new Error(`Could not list the pull requests of ${input.branch}`);
  const latest = listed.body[0] as { state?: unknown; merged_at?: unknown } | undefined;
  const pull =
    latest === undefined
      ? null
      : typeof latest.merged_at === "string"
        ? "merged"
        : latest.state === "open"
          ? "open"
          : "closed";
  const compared = await input.client.request({
    method: "GET",
    path: repoApiPath(
      input.owner,
      input.repo,
      `/compare/main...${encodeURIComponent(input.branch)}`,
    ),
    token,
    signal: input.signal,
  });
  if (compared.status === 404) return { pull, commits: 0 };
  const ahead = (compared.body as { ahead_by?: unknown } | null)?.ahead_by;
  if (compared.status !== 200 || typeof ahead !== "number")
    throw new Error(`Could not compare ${input.branch} with main`);
  return { pull, commits: ahead };
}

export async function readBranchTip(input: HeadRead & { branch: string }): Promise<string | null> {
  return readRef({ ...input, ref: `refs/heads/${input.branch}` });
}

/** Each segment encoded, so a `#` or `?` in a branch name stays part of the path. */
const refPath = (ref: string) =>
  ref.slice("refs/".length).split("/").map(encodeURIComponent).join("/");

export async function readRef(input: HeadRead & { ref: string }): Promise<string | null> {
  input.signal?.throwIfAborted();
  if (!input.ref.startsWith("refs/")) throw new Error(`${input.ref} is not a full ref name`);
  const token = await acquireOperationToken(input, "pr");
  const read = await input.client.request({
    method: "GET",
    path: repoApiPath(input.owner, input.repo, `/git/ref/${refPath(input.ref)}`),
    token,
    signal: input.signal,
  });
  if (read.status === 404) return null;
  const object = (read.body as { object?: { sha?: unknown; type?: unknown } } | null)?.object;
  if (read.status !== 200 || object?.type !== "commit" || typeof object.sha !== "string")
    throw new GitHubHttpError(read, `Could not read ${input.ref}`);
  return object.sha.toLowerCase();
}

export async function readCommit(
  input: HeadRead & { sha: string },
): Promise<{ subject: string; parents: string[] }> {
  input.signal?.throwIfAborted();
  const token = await acquireOperationToken(input, "pr");
  const read = await input.client.request({
    method: "GET",
    path: repoApiPath(input.owner, input.repo, `/git/commits/${encodeURIComponent(input.sha)}`),
    token,
    signal: input.signal,
  });
  const body = read.body as { message?: unknown; parents?: { sha?: unknown }[] } | null;
  if (read.status !== 200 || typeof body?.message !== "string" || !Array.isArray(body.parents))
    throw new Error(`Could not read commit ${input.sha.slice(0, 7)}`);
  return {
    subject: body.message.split("\n")[0]!.trim(),
    parents: body.parents.map((parent) => String(parent.sha).toLowerCase()),
  };
}

async function readDefaultBranch(input: HeadRead): Promise<string> {
  const token = await acquireOperationToken(input, "pr");
  const read = await input.client.request({
    method: "GET",
    path: repoApiPath(input.owner, input.repo, ""),
    token,
    signal: input.signal,
  });
  const branch = (read.body as { default_branch?: unknown } | null)?.default_branch;
  if (read.status !== 200 || typeof branch !== "string")
    throw new Error(`Could not read ${input.owner}/${input.repo}`);
  return branch;
}

async function readMissingCommits(
  input: HeadRead & { base: string; branch: string },
): Promise<{ count: number; committedAt: number[] } | null> {
  const token = await acquireOperationToken(input, "pr");
  const compared = await input.client.request({
    method: "GET",
    path: repoApiPath(
      input.owner,
      input.repo,
      `/compare/${encodeURIComponent(input.base)}...${encodeURIComponent(input.branch)}`,
    ),
    token,
    signal: input.signal,
  });
  if (compared.status === 404) return null;
  const body = compared.body as {
    ahead_by?: unknown;
    commits?: { commit?: { committer?: { date?: unknown } } }[];
  } | null;
  if (compared.status !== 200 || typeof body?.ahead_by !== "number")
    throw new Error(`Could not compare ${input.branch} with ${input.base}`);
  return {
    count: body.ahead_by,
    committedAt: (body.commits ?? [])
      .map((entry) => Date.parse(String(entry.commit?.committer?.date)))
      .filter(Number.isFinite),
  };
}

async function readLatestRelease(
  input: HeadRead,
): Promise<{ version: string; publishedAt: number } | null> {
  const token = await acquireOperationToken(input, "pr");
  const read = await input.client.request({
    method: "GET",
    path: repoApiPath(input.owner, input.repo, "/releases/latest"),
    token,
    signal: input.signal,
  });
  if (read.status === 404) return null;
  const body = read.body as { tag_name?: unknown; published_at?: unknown } | null;
  const publishedAt = Date.parse(String(body?.published_at));
  if (read.status !== 200 || typeof body?.tag_name !== "string" || !Number.isFinite(publishedAt))
    throw new Error(`Could not read the latest release of ${input.owner}/${input.repo}`);
  return { version: body.tag_name.replace(/^v/, ""), publishedAt };
}

export function githubSourceRepository(
  repository: { owner: string; repo: string },
  read: () => HeadRead,
) {
  return {
    name: `${repository.owner}/${repository.repo}`,
    defaultBranch: (signal: AbortSignal) => readDefaultBranch({ ...read(), signal }),
    missing: (base: string, branch: string, signal: AbortSignal) =>
      readMissingCommits({ ...read(), base, branch, signal }),
    contains: async (base: string, sha: string, signal: AbortSignal) =>
      (await branchContains({ ...read(), branch: base, sha, signal })).contains,
    latestRelease: (signal: AbortSignal) => readLatestRelease({ ...read(), signal }),
  };
}
