import { journalCaught } from "../../../../src/plugins/bundled-host";
import { z } from "zod";
import { acquireOperationToken } from "./auth/provider";
import type { GitHubTokenProvider } from "./auth/types";
import type { GitHubClient } from "./types";

export type MergeQueueEntryState =
  | "QUEUED"
  | "AWAITING_CHECKS"
  | "MERGEABLE"
  | "UNMERGEABLE"
  | "LOCKED";

export type MergeQueueRemovalCause = "failed" | "conflict" | "person";

export type MergeQueueRemoval = {
  cause: MergeQueueRemovalCause;
  reason: string;
  actor: string | null;
};

export type MergeQueueEntryRead =
  | { kind: "merged"; sha: string | null }
  | { kind: "closed" }
  | {
      kind: "queued";
      pullRequestId: string;
      head: string;
      position: number | null;
      state: MergeQueueEntryState;
    }
  | {
      kind: "not_queued";
      pullRequestId: string;
      head: string;
      baseBranch: string;
      lastRemoval: MergeQueueRemoval | null;
    };

type GraphQLInput = {
  client: GitHubClient;
  token: string;
  owner: string;
  repo: string;
  signal?: AbortSignal;
};

const existsQuery = `query MergeQueueExists($owner: String!, $repo: String!, $branch: String) {
  repository(owner: $owner, name: $repo) { mergeQueue(branch: $branch) { id } }
}`;

const entryQuery = `query MergeQueueEntry($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id
      state
      headRefOid
      baseRefName
      mergeCommit { oid }
      mergeQueueEntry { position state }
      timelineItems(last: 1, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes {
          kind: __typename
          ... on RemovedFromMergeQueueEvent { reason actor { login } }
        }
      }
    }
  }
}`;

const enqueueMutation = `mutation EnqueuePullRequest($id: ID!, $head: GitObjectID) {
  enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) {
    mergeQueueEntry { position state }
  }
}`;

const dequeueMutation = `mutation DequeuePullRequest($id: ID!) {
  dequeuePullRequest(input: { id: $id }) { clientMutationId }
}`;

const entryStateSchema = z.enum([
  "QUEUED",
  "AWAITING_CHECKS",
  "MERGEABLE",
  "UNMERGEABLE",
  "LOCKED",
]);
const entrySchema = z
  .object({ position: z.number().int().nullable().optional(), state: entryStateSchema })
  .nullable()
  .optional();

const existsSchema = z.object({
  errors: z.array(z.unknown()).optional(),
  data: z.object({
    repository: z.object({ mergeQueue: z.object({ id: z.string() }).nullable() }).nullable(),
  }),
});

const forbiddenSchema = z.object({
  errors: z.array(z.object({ type: z.literal("FORBIDDEN") })).min(1),
});

const entryResponseSchema = z.object({
  errors: z.array(z.unknown()).optional(),
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        id: z.string(),
        state: z.enum(["OPEN", "CLOSED", "MERGED"]),
        headRefOid: z.string(),
        baseRefName: z.string(),
        mergeCommit: z.object({ oid: z.string() }).nullable().optional(),
        mergeQueueEntry: entrySchema,
        timelineItems: z
          .object({
            nodes: z.array(
              z
                .object({
                  kind: z.string(),
                  reason: z.string().nullable().optional(),
                  actor: z.object({ login: z.string() }).nullable().optional(),
                })
                .nullable(),
            ),
          })
          .optional(),
      }),
    }),
  }),
});

const enqueueSchema = z.object({
  errors: z.array(z.object({ message: z.string().optional() }).passthrough()).optional(),
  data: z
    .object({
      enqueuePullRequest: z.object({ mergeQueueEntry: entrySchema }).nullable(),
    })
    .nullable()
    .optional(),
});

async function graphql(
  input: GraphQLInput,
  query: string,
  variables: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  input.signal?.throwIfAborted();
  return input.client.request({
    method: "POST",
    path: "/graphql",
    token: input.token,
    body: { query, variables },
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export async function hasMergeQueue(
  input: GraphQLInput & { branch: string },
): Promise<boolean | null> {
  try {
    const response = await graphql(input, existsQuery, {
      owner: input.owner,
      repo: input.repo,
      branch: input.branch,
    });
    const parsed = existsSchema.safeParse(response.body);
    // Why: An app without the permission for merge queues still merges. Where a queue is required, GitHub refuses the merge and says so.
    if (response.status === 200 && forbiddenSchema.safeParse(response.body).success) return false;
    if (response.status !== 200 || !parsed.success || parsed.data.errors?.length) return null;
    return parsed.data.data.repository?.mergeQueue != null;
  } catch (error) {
    journalCaught(error, "merge-queue.hasMergeQueue.graphql", null);
    input.signal?.throwIfAborted();

    return null;
  }
}

export async function readMergeQueueEntry(
  input: GraphQLInput & { prNumber: number },
): Promise<MergeQueueEntryRead | null> {
  try {
    const response = await graphql(input, entryQuery, {
      owner: input.owner,
      repo: input.repo,
      number: input.prNumber,
    });
    const parsed = entryResponseSchema.safeParse(response.body);
    if (response.status !== 200 || !parsed.success || parsed.data.errors?.length) {
      console.error(`GitHub merge queue entry read failed: status ${response.status}`);
      return null;
    }
    const pull = parsed.data.data.repository.pullRequest;
    if (pull.state === "MERGED") return { kind: "merged", sha: pull.mergeCommit?.oid ?? null };
    if (pull.state === "CLOSED") return { kind: "closed" };
    if (pull.mergeQueueEntry)
      return {
        kind: "queued",
        pullRequestId: pull.id,
        head: pull.headRefOid,
        position: pull.mergeQueueEntry.position ?? null,
        state: pull.mergeQueueEntry.state,
      };
    const last = pull.timelineItems?.nodes.at(-1) ?? null;
    return {
      kind: "not_queued",
      pullRequestId: pull.id,
      head: pull.headRefOid,
      baseBranch: pull.baseRefName,
      lastRemoval:
        last?.kind === "RemovedFromMergeQueueEvent"
          ? classifyRemoval(last.reason ?? "", last.actor ?? null)
          : null,
    };
  } catch (error) {
    journalCaught(error, "merge-queue.readMergeQueueEntry.graphql", null);
    input.signal?.throwIfAborted();

    return null;
  }
}

export function classifyRemoval(
  reason: string,
  actor: { login: string } | null,
): MergeQueueRemoval {
  const text = reason.toLowerCase().replaceAll("_", " ");
  const cause: MergeQueueRemovalCause = /conflict/.test(text)
    ? "conflict"
    : /(fail|check|status|\bci\b|timed? ?out|error)/.test(text)
      ? "failed"
      : "person";
  return { cause, reason: reason.trim(), actor: actor?.login ?? null };
}

export type EnqueueResult =
  | { ok: true; position: number | null; state: MergeQueueEntryState }
  | { ok: false; retry: boolean; message: string };

export async function enqueuePullRequest(
  input: GraphQLInput & { pullRequestId: string; head: string },
): Promise<EnqueueResult> {
  try {
    const response = await graphql(input, enqueueMutation, {
      id: input.pullRequestId,
      head: input.head,
    });
    const parsed = enqueueSchema.safeParse(response.body);
    if (response.status !== 200 || !parsed.success)
      return {
        ok: false,
        retry: true,
        message: `GitHub did not accept the merge queue request (status ${response.status}).`,
      };
    if (parsed.data.errors?.length) {
      const message = parsed.data.errors
        .map((error) => error.message)
        .filter(Boolean)
        .join("; ");
      return {
        ok: false,
        retry: false,
        message: `GitHub refused to add the pull request to the merge queue: ${message || "unknown error"}`,
      };
    }
    const entry = parsed.data.data?.enqueuePullRequest?.mergeQueueEntry;
    return { ok: true, position: entry?.position ?? null, state: entry?.state ?? "QUEUED" };
  } catch (error) {
    journalCaught(error, "merge-queue.enqueuePullRequest.graphql", null);
    input.signal?.throwIfAborted();
    return { ok: false, retry: true, message: `merge queue request failed: ${safeMessage(error)}` };
  }
}

export type LeaveMergeQueueResult = "left" | "not_queued" | "merged" | "closed";

/* Why: Take the pull request out of GitHub's merge queue, so GitHub does not merge a head whose
 * review asked for changes. Throws when GitHub cannot be read or refuses, so the caller retries.
 */
export async function leaveGitHubMergeQueue(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  prNumber: number;
  tokenProvider?: GitHubTokenProvider;
  appId?: string;
  installationId?: string;
  privateKeyPem?: string;
  signal?: AbortSignal;
}): Promise<LeaveMergeQueueResult> {
  const token = await acquireOperationToken(input, "merge");
  const graph = { client: input.client, token, owner: input.owner, repo: input.repo };
  const entry = await readMergeQueueEntry({
    ...graph,
    prNumber: input.prNumber,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (entry === null) throw new Error("could not read the pull request's merge queue entry");
  if (entry.kind !== "queued") return entry.kind;
  const response = await graphql(
    { ...graph, ...(input.signal ? { signal: input.signal } : {}) },
    dequeueMutation,
    { id: entry.pullRequestId },
  );
  const parsed = z
    .object({
      errors: z.array(z.object({ message: z.string().optional() }).passthrough()).optional(),
    })
    .safeParse(response.body);
  if (response.status !== 200 || !parsed.success || parsed.data.errors?.length)
    throw new Error(
      `GitHub did not take the pull request out of the merge queue (status ${response.status})`,
    );
  return "left";
}

function safeMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, "[redacted]")
    .slice(0, 300);
}
