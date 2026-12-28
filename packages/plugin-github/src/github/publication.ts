import { z } from "zod";
import { BranchMovedError } from "../host-fault";
import { repoApiPath } from "./client";
import type { GitHubClient } from "./types";

const updateRefsMutation = `mutation UpdatePawsRef($input: UpdateRefsInput!) {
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

type BranchInput = {
  client: GitHubClient;
  owner: string;
  repo: string;
  branch: string;
  token: string;
  signal?: AbortSignal;
  fastForward?: boolean;
};

export async function moveBranchToCandidate(
  input: BranchInput & { sha: string; expected: string | null },
): Promise<void> {
  if (!isCommit(input.sha)) throw new Error("invalid candidate commit");
  await changeBranch(input);
}

export async function deletePublishedBranch(
  input: BranchInput & { expected: string },
): Promise<void> {
  if (!isCommit(input.expected) || !/^paws(?:-ci)?\//.test(input.branch)) return;
  await changeBranch({ ...input, sha: null, fastForward: true });
}

async function changeBranch(
  input: BranchInput & { sha: string | null; expected: string | null },
): Promise<void> {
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
  // Security: Matching a candidate alone cannot authorize future CI replacement or cleanup.
  const canReuse =
    input.sha === null || !input.branch.startsWith("paws-ci/") || input.expected === input.sha;
  if (tip === input.sha && canReuse) return;
  if (tip !== input.expected) {
    if (input.sha === null) return;
    throw new BranchMovedError(input.branch, tip);
  }

  const name = `refs/heads/${input.branch}`;
  if (tip === null) {
    const created = await call("POST", `${repo}/git/refs`, { ref: name, sha: input.sha });
    if (created.status === 201) return;
  } else {
    // Security: GitHub checks beforeOid atomically, protecting pushes made after our read.
    const afterOid = input.sha ?? "0".repeat(40);
    const repository = await call("GET", repo);
    const repositoryId = (repository.body as { node_id?: unknown } | null)?.node_id;
    if (repository.status !== 200 || typeof repositoryId !== "string" || !repositoryId)
      throw new Error("GitHub did not identify the repository");
    const updated = await call("POST", "/graphql", {
      query: updateRefsMutation,
      variables: {
        input: {
          repositoryId,
          clientMutationId: afterOid,
          refUpdates: [{ name, beforeOid: tip, afterOid, force: !input.fastForward }],
        },
      },
    });
    const result = updateResult.safeParse(updated.body);
    if (
      updated.status === 200 &&
      result.success &&
      result.data.data.updateRefs.clientMutationId === afterOid
    )
      return;
  }
  const current = await readTip();
  if (current === input.sha && canReuse) return;
  if (input.sha === null) {
    if (current !== tip) return;
    throw new Error(`Deleting branch ${input.branch} failed`);
  }
  if (current !== tip) throw new BranchMovedError(input.branch, current);
  throw new Error(`moving ${input.branch} to ${input.sha.slice(0, 7)} failed`);
}
