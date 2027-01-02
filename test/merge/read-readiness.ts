import type { GitHubResponse } from "../../packages/plugin-github/src/host-fault";
import type { FakeCheckContext, GitHubClient } from "../../packages/plugin-github/src/github";
import { fakeMergeReadiness } from "../../packages/plugin-github/src/github";
import { gitHubRepository } from "../../packages/plugin-github/src/host";
import { readState, withLogs } from "../../src/merge/host";
import type { Readiness } from "../../src/merge/readiness";
import type { StateLane } from "../../src/merge/result";
import { pullAnswer } from "./pull-answers";

export const head = "a".repeat(40);
export const main = "b".repeat(40);

type Comment = { author: { login: string }; body: string; url?: string };

export type ReadinessInput = {
  client: GitHubClient;
  appId?: string;
  token?: () => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  createdAt?: string;
  main?: string;
} & Pick<Partial<StateLane>, "ownComment" | "publishedAt" | "isCancelled" | "now">;

export const openThread = (id: string, comments?: { totalCount: number; nodes: Comment[] }) => {
  const url = `https://github.com/owner/repo/pull/12#discussion_${id}`;
  const { totalCount, nodes } = comments ?? {
    totalCount: 1,
    nodes: [{ author: { login: "octocat" }, body: "Please fix." }],
  };
  return {
    id: `PRRT_${id}`,
    isResolved: false,
    comments: {
      totalCount,
      nodes: nodes.map((comment) => ({
        url,
        ...comment,
        author: { __typename: "User", ...comment.author },
      })),
      pageInfo: { hasNextPage: totalCount > nodes.length },
    },
  };
};

const clients = new WeakMap<ReadinessInput, GitHubClient>();

/* Why: Paws caches what it reads per client, so one test keeps one client. */
function pullClient(input: ReadinessInput): GitHubClient {
  const kept = clients.get(input);
  if (kept) return kept;
  const client: GitHubClient = {
    async request(request): Promise<GitHubResponse> {
      if (request.path !== "/graphql")
        return (
          pullAnswer(request.path, {
            owner: "owner",
            repo: "repo",
            number: 12,
            branch: "paws/ENG-1",
            head,
            main: input.main ?? main,
            ...(input.createdAt ? { createdAt: input.createdAt } : {}),
          }) ?? input.client.request(request)
        );
      const { variables } = request.body as { variables: { head?: string; number?: number } };
      if (variables.head !== undefined) return input.client.request(request);
      const pullRequest = variables.number === undefined ? null : { reviewDecision: null };
      return { status: 200, body: { data: { repository: { mergeQueue: null, pullRequest } } } };
    },
  };
  clients.set(input, client);
  return client;
}

/* Why: Reads CI and the threads as a merge does, through the GitHub host. */
export async function readMergeReadiness(input: ReadinessInput): Promise<Readiness> {
  const lane = stateLane(input);
  return withLogs(lane, await readState(lane, head));
}

export function stateLane(input: ReadinessInput): StateLane {
  const { token = async () => "synthetic-token", sleep = async () => {} } = input;
  const repository = { owner: "owner", repo: "repo", remoteUrl: "https://github.com/owner/repo" };
  return {
    host: gitHubRepository(
      {
        appId: input.appId ?? "",
        installationId: "",
        privateKeyPem: "",
        client: pullClient(input),
        tokenProvider: { mode: "token", tokenFor: token },
      },
      repository,
      sleep,
    ).host,
    change: { repository: "owner/repo", number: 12 },
    signal: new AbortController().signal,
    now: input.now ?? (() => Date.now()),
    sleep,
    isCancelled: input.isCancelled ?? (async () => false),
    ...(input.publishedAt ? { publishedAt: input.publishedAt } : {}),
    ...(input.ownComment ? { ownComment: input.ownComment } : {}),
  };
}

export function withChecks(checks: FakeCheckContext[], baseChecks: FakeCheckContext[] = []) {
  const body = fakeMergeReadiness(head);
  const { object, pullRequest } = body.data.repository;
  object.statusCheckRollup.contexts.nodes = checks;
  pullRequest.baseRef.target.oid = main;
  pullRequest.baseRef.target.statusCheckRollup.contexts.nodes = baseChecks;
  return { status: 200, body };
}
