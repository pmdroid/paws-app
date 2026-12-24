import { acquireOperationToken } from "./auth/provider";
import type { GitHubCredentialInput } from "./auth/types";
import { journalCaught } from "../journal";
import { branchForIssue, ciBranchForIssue, githubHttpsUrl, pullRequestBody } from "./branch";
import { repoApiPath } from "./client";
import { memberOwnsChangedPath } from "./codeowners";
import { defaultGitExec, git, gitFailureReason, redact } from "./git";
import { moveBranchToCandidate } from "./publication";
import { readPullComments } from "./pull-comments";
import { pushDenial, pushWithLease } from "./push";
import { commentOnPullRequest } from "./review-replies";
import {
  BranchMovedError,
  GitCommandError,
  GitHubHttpError,
  NothingToPublishError,
  ClosedPullAtHeadError,
  ForeignPullError,
  MergedPullAtHeadError,
  type GitExec,
  type GitHubClient,
  type OpenedPull,
  type PublishResult,
  type PullRequestMember,
  assertPullRequestPublishable,
  PullRequestWithheldError,
} from "./types";

export async function pushBranch(
  input: {
    worktree: string;
    /** The ref that names the candidate in `worktree`; `HEAD` when unset. */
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
      error instanceof GitCommandError
        ? pushDenial(redact(token, error.stderr), {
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
    /** `false` for work that has no issue to close: the body has no closing line. */
    closes?: boolean | string;
    branchKey?: string;
    owner: string;
    repo: string;
    title?: string;
    description?: string;
    evidence: string;
    reviewer?: string;
    member?: PullRequestMember;
    head?: string;
    storedPull?: number;
    /**
     * The pull requests that are this item's own. When set, an open pull request already on the
     * branch is adopted only when it is one of them; any other throws ForeignPullError.
     */
    ownPulls?: readonly number[];
    client: GitHubClient;
    publishable?: () => Promise<boolean>;
  } & GitHubCredentialInput,
): Promise<OpenedPull> {
  const branch = branchForIssue(input.branchKey ?? input.issue);
  const token = await acquireOperationToken(input, "pr");
  const approval = input.member ? await memberApproval(input, input.member, token) : false;
  const member = approval ? undefined : input.member;
  const login = input.member?.login;
  const opened = (line: string | null) => {
    const evidence = withOpenedBy(input.evidence, line);
    return { evidence, body: publishedPullRequestBody({ ...input, evidence }) };
  };
  let text = opened(
    approval
      ? `Opened by the Paws GitHub App: @${login} owns a changed path in CODEOWNERS and must approve it.`
      : member
        ? `Opened by @${login}, who delegated it.`
        : null,
  );
  const send = (as: string, body: string) =>
    input.client.request({
      method: "POST",
      path: repoApiPath(input.owner, input.repo, "/pulls"),
      token: as,
      body: {
        title: input.title ?? input.issue,
        head: branch,
        base: "main",
        body,
      },
    });
  const dropped = input.head
    ? await closedPullAt(input, token, branch, input.head).catch((error: unknown) => {
        journalCaught(error, "github.openPullRequest.closedPull", input.issue, "opening it");
        return null;
      })
    : null;
  const read =
    input.head && input.storedPull !== undefined
      ? await input.client.request({
          method: "GET",
          path: repoApiPath(input.owner, input.repo, `/pulls/${input.storedPull}`),
          token,
        })
      : null;
  if (read && (read.status !== 200 || !isRecord(read.body))) throw new GitHubHttpError(read);
  const stored = read?.body as Record<string, unknown> | undefined;
  const ours = stored && onMain(input, stored) && isRecord(stored.head) ? stored.head : null;
  if (stored && mergedAtHead(input, stored, input.head)) throw mergedAt(stored);
  if (dropped && mergedAtHead(input, dropped, input.head)) throw mergedAt(dropped);
  if (stored?.state === "closed" && ours?.sha === input.head)
    throw new ClosedPullAtHeadError(branch, input.storedPull!);
  if (dropped) throw new ClosedPullAtHeadError(branch, dropped.number as number);
  const update = async (number: number) => {
    await assertPullRequestPublishable(input, number);
    const patched = await input.client.request({
      method: "PATCH",
      path: repoApiPath(input.owner, input.repo, `/pulls/${number}`),
      token,
      body: input.title ? { title: input.title, body: text.body } : { body: text.body },
    });
    if (patched.status !== 200)
      throw new Error(`pull request update failed with status ${patched.status}`);
    const shown = text.evidence === input.evidence ? {} : { evidence: text.evidence };
    return { ...pullFrom(patched.body, text.body), ...shown };
  };
  if (stored?.state === "open" && ours?.ref === branch) return update(input.storedPull!);
  const create = async (as: string, body: string) => {
    try {
      await assertPullRequestPublishable(input);
      return await send(as, body);
    } catch (error) {
      if (!(error instanceof PullRequestWithheldError) || error.pullNumber !== null) throw error;
      const open = await findOpenPull(input, token, branch).catch(() => null);
      throw new PullRequestWithheldError(open?.number ?? null);
    }
  };
  let created = await create(member?.token ?? token, text.body);
  let refused: OpenedPull["memberRefused"];
  if (member && [401, 403, 404].includes(created.status)) {
    refused = { login: member.login, status: created.status };
    text = opened(`Opened by the Paws GitHub App: GitHub refused @${member.login}'s token.`);
    created = await create(token, text.body);
  }
  const body = text.body;
  const shown = text.evidence === input.evidence ? {} : { evidence: text.evidence };
  if (created.status === 201) {
    const pull = {
      ...pullFrom(created.body, body),
      ...shown,
      ...(refused ? { memberRefused: refused } : {}),
    };
    const author = member && !refused ? member.login : null;
    // The pull request exists now, so a failed review request must not lose it: a retry would
    // find this pull with no record of it and refuse it as someone else's.
    if (input.reviewer && input.reviewer.toLowerCase() !== author?.toLowerCase())
      await input.client
        .request({
          method: "POST",
          path: repoApiPath(input.owner, input.repo, `/pulls/${pull.number}/requested_reviewers`),
          token,
          body: { reviewers: [input.reviewer] },
        })
        .catch(() => null);
    return pull;
  }
  const refusal = created.status === 422 ? validationMessage(created.body) : "";
  if (/no commits between/i.test(refusal)) throw new NothingToPublishError(branch, refusal);
  if (created.status === 422 && !/pull request already exists/i.test(refusal))
    throw new Error(`opening the pull request failed: ${refusal || "GitHub answered 422"}`);
  if (created.status === 422) {
    const existing = await findOpenPull(input, token, branch);
    if (!existing) throw new Error("pull request already exists but could not be read");
    if (input.ownPulls && !input.ownPulls.includes(existing.number))
      throw new ForeignPullError(branch, existing.number, existing.url);
    return update(existing.number);
  }
  throw new Error(`opening the pull request failed with status ${created.status}`);
}

async function memberApproval(
  input: {
    issue: string;
    owner: string;
    repo: string;
    head?: string;
    client: GitHubClient;
  },
  member: PullRequestMember,
  token: string,
): Promise<boolean> {
  if (!input.head) return false;
  return memberOwnsChangedPath({
    ...input,
    head: input.head,
    token,
    login: member.login,
  }).catch((error: unknown) => {
    journalCaught(error, "github.openPullRequest.codeowners", input.issue, "opening as the member");
    return false;
  });
}

function withOpenedBy(evidence: string, line: string | null): string {
  if (!line) return evidence;
  const paragraphs = evidence.split("\n\n");
  const credit = paragraphs.findIndex((paragraph) => paragraph.startsWith("Credit:"));
  if (credit < 0) return [evidence, line].filter(Boolean).join("\n\n");
  paragraphs[credit] = `${paragraphs[credit]}\n${line}`;
  return paragraphs.join("\n\n");
}

export function publishedPullRequestBody(input: {
  issue: string;
  /** `false` for work that has no issue to close: the body has no closing line. */
  closes?: boolean | string;
  description?: string;
  evidence: string;
}): string {
  return pullRequestBody(
    input.issue,
    input.description ? `${input.description.trim()}\n\n${input.evidence}` : input.evidence,
    input.closes ?? true,
  );
}

export async function updatePullRequestText(
  input: {
    owner: string;
    repo: string;
    number: number;
    title: string;
    body: string;
    client: GitHubClient;
    signal?: AbortSignal;
    publishable?: () => Promise<boolean>;
  } & GitHubCredentialInput,
): Promise<void> {
  const token = await acquireOperationToken(input, "pr");
  input.signal?.throwIfAborted();
  await assertPullRequestPublishable(input, input.number);
  const patched = await input.client.request({
    method: "PATCH",
    path: repoApiPath(input.owner, input.repo, `/pulls/${input.number}`),
    token,
    body: { title: input.title, body: input.body },
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (patched.status === 200) return;
  const message =
    isRecord(patched.body) && typeof patched.body.message === "string" ? patched.body.message : "";
  throw new Error(`GitHub answered ${patched.status}${message ? `: ${message}` : ""}`);
}

export async function readPullRequestText(
  input: {
    owner: string;
    repo: string;
    number: number;
    client: GitHubClient;
    signal?: AbortSignal;
  } & GitHubCredentialInput,
): Promise<{ title: string; body: string; open: boolean }> {
  const token = await acquireOperationToken(input, "pr");
  input.signal?.throwIfAborted();
  const read = await input.client.request({
    method: "GET",
    path: repoApiPath(input.owner, input.repo, `/pulls/${input.number}`),
    token,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (read.status !== 200 || !isRecord(read.body) || typeof read.body.title !== "string")
    throw new Error(`GitHub answered ${read.status} reading pull request #${input.number}`);
  return {
    title: read.body.title,
    body: typeof read.body.body === "string" ? read.body.body.replaceAll("\r\n", "\n") : "",
    open: read.body.state === "open",
  };
}

async function closedPullAt(
  input: { owner: string; repo: string; client: GitHubClient },
  token: string,
  branch: string,
  head: string,
): Promise<Record<string, unknown> | null> {
  const listed = await input.client.request({
    method: "GET",
    path: `${repoApiPath(input.owner, input.repo, "/pulls")}?head=${encodeURIComponent(`${input.owner}:${branch}`)}&state=closed&base=main&per_page=100`,
    token,
  });
  if (listed.status !== 200 || !Array.isArray(listed.body)) return null;
  const atHead = listed.body.filter(
    (pull): pull is Record<string, unknown> =>
      isRecord(pull) &&
      typeof pull.number === "number" &&
      isRecord(pull.head) &&
      pull.head.sha === head,
  );
  const merged = atHead.find((pull) => mergedAtHead(input, pull, head));
  return merged ?? atHead.find((pull) => pull.merged_at == null) ?? null;
}

function mergedAtHead(
  target: { owner: string; repo: string },
  pull: Record<string, unknown>,
  head: string | undefined,
): boolean {
  return (
    (pull.merged === true || typeof pull.merged_at === "string") &&
    onMain(target, pull) &&
    isRecord(pull.head) &&
    head !== undefined &&
    pull.head.sha === head
  );
}

function onMain(target: { owner: string; repo: string }, pull: Record<string, unknown>): boolean {
  const base = isRecord(pull.base) ? pull.base : {};
  const name = isRecord(base.repo) ? String(base.repo.full_name).toLowerCase() : null;
  return base.ref === "main" && name === `${target.owner}/${target.repo}`.toLowerCase();
}

function mergedAt(pull: Record<string, unknown>): MergedPullAtHeadError {
  return new MergedPullAtHeadError(
    pull.number as number,
    typeof pull.merge_commit_sha === "string" ? pull.merge_commit_sha : null,
    typeof pull.html_url === "string" ? pull.html_url : null,
  );
}

async function findOpenPull(
  input: { owner: string; repo: string; client: GitHubClient },
  token: string,
  branch: string,
): Promise<{ number: number; url: string | null } | null> {
  const listed = await input.client.request({
    method: "GET",
    path: `${repoApiPath(input.owner, input.repo, "/pulls")}?head=${encodeURIComponent(`${input.owner}:${branch}`)}&state=open`,
    token,
  });
  if (listed.status !== 200 || !Array.isArray(listed.body)) return null;
  const first = listed.body[0];
  if (!isRecord(first) || typeof first.number !== "number") return null;
  return { number: first.number, url: typeof first.html_url === "string" ? first.html_url : null };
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

/** Push `paws/<issue>` and open the PR only after Closeout has accepted. */
export async function publishAccepted(
  input: {
    accepted: boolean;
    evidence: string;
    worktree: string;
    ref?: string;
    candidate?: string;
    head?: string;
    expected: string | null;
    issue: string;
    /** `false` for work that has no issue to close: the body has no closing line. */
    closes?: boolean | string;
    branchKey?: string;
    branch?: string;
    linkedPull?: number;
    ownPulls?: readonly number[];
    owner: string;
    repo: string;
    title?: string;
    description?: string;
    reviewer?: string;
    member?: PullRequestMember;
    remoteUrl?: string;
    gitExec?: GitExec;
    client: GitHubClient;
    publishable?: () => Promise<boolean>;
  } & GitHubCredentialInput,
): Promise<PublishResult> {
  if (!input.accepted) {
    return { published: false, reason: "closeout did not accept" };
  }
  const linked = input.linkedPull;
  if (linked !== undefined) await openLinkedPull({ ...input, number: linked });
  const pushed = await pushBranch(input);
  const pull =
    linked === undefined
      ? await openPullRequest({ ...input, head: pushed.head })
      : await commentOnLinkedPull({ ...input, number: linked, head: pushed.head });
  return { published: true, branch: pushed.branch, head: pushed.head, pull };
}

async function openLinkedPull(
  input: {
    owner: string;
    repo: string;
    number: number;
    branch?: string;
    head?: string;
    client: GitHubClient;
  } & GitHubCredentialInput,
): Promise<Record<string, unknown>> {
  const token = await acquireOperationToken(input, "pr");
  const read = await input.client.request({
    method: "GET",
    path: repoApiPath(input.owner, input.repo, `/pulls/${input.number}`),
    token,
  });
  if (read.status !== 200 || !isRecord(read.body))
    throw new Error(`reading pull request #${input.number} failed with status ${read.status}`);
  if (read.body.state !== "open" && mergedAtHead(input, read.body, input.head))
    throw mergedAt({ ...read.body, number: input.number });
  if (read.body.state !== "open")
    throw new ClosedPullAtHeadError(input.branch ?? `#${input.number}`, input.number);
  return read.body;
}

async function commentOnLinkedPull(
  input: {
    owner: string;
    repo: string;
    number: number;
    branch?: string;
    head: string;
    issue: string;
    closes?: boolean | string;
    description?: string;
    evidence: string;
    client: GitHubClient;
    publishable?: () => Promise<boolean>;
  } & GitHubCredentialInput,
): Promise<OpenedPull> {
  const pull = await openLinkedPull(input);
  const marker = `<!-- paws:published:${input.head} -->`;
  const comments = await readPullComments(input);
  if (!comments.some((comment) => comment.body.includes(marker))) {
    await assertPullRequestPublishable(input, input.number);
    await commentOnPullRequest({
      ...input,
      prNumber: input.number,
      body: `${publishedPullRequestBody(input).trim()}\n\n${marker}`,
    });
  }
  return {
    number: input.number,
    url: typeof pull.html_url === "string" ? pull.html_url : null,
    body: typeof pull.body === "string" ? pull.body : "",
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
