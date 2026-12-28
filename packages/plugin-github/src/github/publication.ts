import { z } from "zod";
import { BranchMovedError } from "../host-fault";
import { repoApiPath } from "./client";
import type { GitHubClient } from "./types";

const updateRefsMutation = `mutation PublishCandidate($input: UpdateRefsInput!) {
  updateRefs(input: $input) { clientMutationId }
}`;

const updateResult = z.object({
  data: z.object({ updateRefs: z.object({ clientMutationId: z.string() }) }),
  errors: z.array(z.unknown()).max(0).optional(),
});

function isCommit(value: unknown): value is string {
  // Security: A zero afterOid asks GitHub to delete the ref.
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value) && value !== "0".repeat(40);
}

export async function moveBranchToCandidate(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  branch: string;
  sha: string;
  expected: string | null;
  token: string;
  signal?: AbortSignal;
  fastForward?: boolean;
}): Promise<void> {
  if (!isCommit(input.sha)) throw new Error("invalid candidate commit");
  const call = (method: "GET" | "POST", path: string, body?: unknown) =>
    input.client.request({
      method,
      path,
      token: input.token,
      signal: input.signal,
      ...(body === undefined ? {} : { body }),
    });
  const repo = repoApiPath(input.owner, input.repo, "");
  const readTip = async () => {
    const branch = input.branch.split("/").map(encodeURIComponent).join("/");
    const read = await call("GET", `${repo}/git/ref/heads/${branch}`);
    if (read.status === 404) return null;
    const tip = (read.body as { object?: { sha?: unknown } } | null)?.object?.sha;
    if (read.status !== 200 || !isCommit(tip))
      throw new Error(`reading ${input.branch} failed with status ${read.status}`);
    return tip.toLowerCase();
  };
  const tip = await readTip();
  if (tip === input.sha) return;
  if (tip !== input.expected) throw new BranchMovedError(input.branch, tip);

  const name = `refs/heads/${input.branch}`;
  if (tip === null) {
    const created = await call("POST", `${repo}/git/refs`, { ref: name, sha: input.sha });
    if (created.status === 201) return;
  } else {
    // Why: REST's force update can lose a push between the read and write. GitHub checks
    // beforeOid atomically even for a non-fast-forward update to a Paws-owned branch.
    const repository = await call("GET", repo);
    const repositoryId = (repository.body as { node_id?: unknown } | null)?.node_id;
    if (repository.status !== 200 || typeof repositoryId !== "string" || !repositoryId)
      throw new Error("GitHub did not identify the repository");
    const updated = await call("POST", "/graphql", {
      query: updateRefsMutation,
      variables: {
        input: {
          repositoryId,
          clientMutationId: input.sha,
          refUpdates: [{ name, beforeOid: tip, afterOid: input.sha, force: !input.fastForward }],
        },
      },
    });
    const result = updateResult.safeParse(updated.body);
    if (
      updated.status === 200 &&
      result.success &&
      result.data.data.updateRefs.clientMutationId === input.sha
    )
      return;
  }
  const current = await readTip();
  if (current === input.sha) return;
  if (current !== tip) throw new BranchMovedError(input.branch, current);
  throw new Error(`moving ${input.branch} to ${input.sha.slice(0, 7)} failed`);
}
