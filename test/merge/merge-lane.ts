import type { GitHubResponse } from "../../packages/plugin-github/src/host-fault";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FakeClock } from "../../src/core";
import {
  type GitHubBinding,
  type GitHubClient,
  type SerialMergeInput,
} from "../../packages/plugin-github/src/github";
import { gitHubRepository } from "../../packages/plugin-github/src/host";
import { mergePublication, mergePull } from "../../src/loop/merge-host";
import { mergeOnHost, readLaneFacts, type MergeCalls } from "../../src/merge/host";
import type { MergeLane } from "../../src/merge/result";
import { pullAnswer } from "./pull-answers";

const exec = promisify(execFile);

export type LaneInput = Omit<SerialMergeInput, "remoteUrl"> & {
  remoteUrl: string;
} & Partial<MergeCalls> &
  Pick<MergeLane, "overlap"> & {
    fromGitHub?: boolean;
    closes?: boolean;
    commitMessage?: string;
    pullState?: "open" | "closed";
    pullHead?: string;
  };

async function git(...args: string[]): Promise<string> {
  return (await exec("git", args)).stdout.trim();
}

/* Why: Answers what the GitHub host reads about a pull request, from the test's own Git repositories. */
function pullClient(input: LaneInput): GitHubClient {
  const { client, owner, repo, worktree, remoteUrl, prNumber, issue } = input;
  const main = () => git("--git-dir", remoteUrl, "rev-parse", "refs/heads/main");
  const shown = async (path: string): Promise<GitHubResponse | null> =>
    pullAnswer(path, {
      owner,
      repo,
      number: prNumber,
      branch: `paws/${issue}`,
      head: input.pullHead ?? (await git("-C", worktree, "rev-parse", "HEAD")),
      main: await main(),
      title: issue,
      state: input.pullState ?? "open",
    });
  return {
    async request(req) {
      const { variables } = (req.body ?? {}) as { variables?: { number?: number } };
      if (req.path === "/graphql" && variables && variables.number === undefined)
        return { status: 200, body: { data: { repository: { mergeQueue: null } } } };
      const answer = await client.request(req);
      if (answer.status === 404 && req.method === "GET") return (await shown(req.path)) ?? answer;
      const target = (
        answer.body as {
          data?: { repository?: { pullRequest?: { baseRef?: { target: { oid: string } } } } };
        } | null
      )?.data?.repository?.pullRequest?.baseRef?.target;
      if (target) target.oid = await main();
      return answer;
    },
  };
}

function open(input: LaneInput, head: string, summary: string) {
  const { owner, repo, remoteUrl, prNumber, issue, branch, gitExec, tokenProvider } = input;
  const binding: GitHubBinding = {
    appId: input.appId ?? "",
    installationId: input.installationId ?? "",
    privateKeyPem: input.privateKeyPem ?? "",
    client: pullClient(input),
    ...(tokenProvider ? { tokenProvider } : {}),
  };
  const repository = { owner, repo, remoteUrl };
  const url = `https://github.com/${owner}/${repo}/pull/${prNumber}`;
  const { signal } = new AbortController();
  const sleep = input.sleep ?? (async () => {});
  const github = gitHubRepository(
    { ...binding, ...(gitExec ? { gitExec } : {}) },
    repository,
    sleep,
  );
  const publication = mergePublication(
    mergePull({ repository, pull: { number: prNumber, url }, head, signal }, github),
    github,
    {
      worktree: input.worktree,
      issue,
      branchKey: issue,
      ...(branch ? { branch } : {}),
      summary,
      closes: input.closes ?? true,
      commit: {
        title: issue,
        ...(input.commitMessage === undefined ? {} : { message: input.commitMessage }),
      },
      fromGitHub: input.fromGitHub ?? false,
    },
  );
  const clock = new FakeClock(Date.now());
  const isCancelled = async () => (await input.isCancelled?.()) ?? false;
  const lane: MergeLane = {
    ...publication,
    git: publication.git({ isCancelled, sleep }),
    ...(input.overlap ? { overlap: input.overlap } : {}),
    isCancelled,
    sleep,
    now: () => clock.now(),
  };
  return { lane, commit: { ...publication.commit, summary } };
}

export const readPullFacts = (input: LaneInput) => readLaneFacts(open(input, "", "").lane);

export function squashPull(
  input: LaneInput,
  expected: { head: string; base: string },
  summary: string,
) {
  const { lane, commit } = open(input, expected.head, summary);
  const { beforeMergeCall = async () => new AbortController().signal, beforeSquash } = input;
  return mergeOnHost(lane, expected, commit, {
    beforeMergeCall,
    ...(beforeSquash ? { beforeSquash } : {}),
  });
}
