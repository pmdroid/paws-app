import { acquireOperationToken } from "./auth/provider";
import type { GitHubCredentialInput } from "./auth/types";
import { publishedPullRequestBody, branchForIssue, githubHttpsUrl } from "../helpers";
import {
  defaultGitExec,
  git,
  gitFailureReason,
  isGitCommandError,
  pushOutageCause,
  type GitExec,
} from "../git";
import { BranchMovedError } from "../host-fault";
import { ciBranchForIssue } from "./branch";
import { repoApiPath } from "./client";
import { moveBranchToCandidate } from "./publication";
import { pushDenial, pushWithLease } from "./push";
import type { GitHubClient, OpenedPull } from "./types";

export async function pushBranch(
  input: {
    worktree: string;
    ref?: string;
    candidate?: string;
    expected: string | null;
    client?: GitHubClient;
    issue: string;
    branchKey?: string;
    branch?: string;
    ci?: boolean;
    owner: string;
    repo: string;
    remoteUrl?: string;
    gitExec?: GitExec;
  } & GitHubCredentialInput,
): Promise<{ branch: string; head: string }> {
  const branch =
    (!input.ci && input.branch) ||
    (input.ci ? ciBranchForIssue : branchForIssue)(input.branchKey ?? input.issue);
  const url = input.remoteUrl ?? githubHttpsUrl(input.owner, input.repo);
  const gitExec = input.gitExec ?? defaultGitExec();
  const token = await acquireOperationToken(input, "push");
  if (input.candidate !== undefined) {
    if (!input.client) throw new Error("push failed: publishing a stored candidate needs GitHub");
    await moveBranchToCandidate({
      client: input.client,
      owner: input.owner,
      repo: input.repo,
      branch,
      sha: input.candidate,
      expected: input.expected,
      token,
      ...(!input.ci && input.branch ? { fastForward: true } : {}),
    }).catch((error: unknown) => {
      if (error instanceof BranchMovedError) throw error;
      throw new Error(`push failed: ${gitFailureReason(token, error)}`, { cause: error });
    });
    return { branch, head: input.candidate };
  }
  const ref = input.ref ?? "HEAD";
  const head = await git(input.worktree, ["rev-parse", ref], gitExec);
  try {
    await pushWithLease({
      worktree: input.worktree,
      ...(input.ref ? { ref: input.ref } : {}),
      url,
      branch,
      token,
      gitExec,
      head,
      expected: input.expected,
    });
  } catch (error) {
    if (error instanceof BranchMovedError) throw error;
    const denial =
      isGitCommandError(error) || pushOutageCause(error)
        ? pushDenial(gitFailureReason(token, error), {
            owner: input.owner,
            repo: input.repo,
            ...(input.installationId ? { installationId: input.installationId } : {}),
          })
        : null;
    throw new Error(`push failed: ${denial ?? gitFailureReason(token, error)}`, { cause: error });
  }
  return { branch, head };
}

export async function openPullRequest(
  input: {
    issue: string;
    closes?: boolean | string;
    branchKey?: string;
    owner: string;
    repo: string;
    title?: string;
    description?: string;
    evidence: string;
    client: GitHubClient;
  } & GitHubCredentialInput,
): Promise<OpenedPull> {
  const branch = branchForIssue(input.branchKey ?? input.issue);
  const token = await acquireOperationToken(input, "pr");
  const text = { title: input.title ?? input.issue, body: publishedPullRequestBody(input) };
  const created = await input.client.request({
    method: "POST",
    path: repoApiPath(input.owner, input.repo, "/pulls"),
    token,
    body: { ...text, head: branch, base: "main" },
  });
  if (created.status === 201) return pullFrom(created.body, text.body);
  const refusal = created.status === 422 ? validationMessage(created.body) : "";
  if (created.status !== 422)
    throw new Error(`opening the pull request failed with status ${created.status}`);
  if (!/pull request already exists/i.test(refusal))
    throw new Error(`opening the pull request failed: ${refusal || "GitHub answered 422"}`);
  const existing = await findOpenPull(input, token, branch);
  if (existing === null) throw new Error("pull request already exists but could not be read");
  const patched = await input.client.request({
    method: "PATCH",
    path: repoApiPath(input.owner, input.repo, `/pulls/${existing}`),
    token,
    body: text,
  });
  if (patched.status !== 200)
    throw new Error(`pull request update failed with status ${patched.status}`);
  return pullFrom(patched.body, text.body);
}

async function findOpenPull(
  input: { owner: string; repo: string; client: GitHubClient },
  token: string,
  branch: string,
): Promise<number | null> {
  const listed = await input.client.request({
    method: "GET",
    path: `${repoApiPath(input.owner, input.repo, "/pulls")}?head=${encodeURIComponent(`${input.owner}:${branch}`)}&state=open`,
    token,
  });
  if (listed.status !== 200 || !Array.isArray(listed.body)) return null;
  const first: unknown = listed.body[0];
  return isRecord(first) && typeof first.number === "number" ? first.number : null;
}

function pullFrom(body: unknown, fallbackBody: string): OpenedPull {
  if (
    !isRecord(body) ||
    typeof body.number !== "number" ||
    !Number.isInteger(body.number) ||
    body.number < 1
  ) {
    throw new Error("pull request response has no number");
  }
  return {
    number: body.number,
    url: typeof body.html_url === "string" ? body.html_url : null,
    body: typeof body.body === "string" ? body.body : fallbackBody,
  };
}

function validationMessage(body: unknown): string {
  if (!isRecord(body)) return "";
  const errors = Array.isArray(body.errors) ? body.errors : [];
  const details = errors.flatMap((entry) =>
    isRecord(entry) && typeof entry.message === "string" ? [entry.message] : [],
  );
  if (details.length > 0) return details.join("; ");
  return typeof body.message === "string" ? body.message : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
