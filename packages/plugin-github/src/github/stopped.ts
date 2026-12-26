import { acquireOperationToken } from "./auth/provider";
import type { GitHubTokenProvider } from "./auth/types";
import { repoApiPath } from "./client";
import type { GitHubClient } from "./types";

export async function deleteRemoteBranch(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  branch: string;
  tokenProvider?: GitHubTokenProvider;
  appId?: string;
  installationId?: string;
  privateKeyPem?: string;
  signal?: AbortSignal;
}): Promise<void> {
  input.signal?.throwIfAborted();
  const deleted = await input.client.request({
    method: "DELETE",
    path: repoApiPath(
      input.owner,
      input.repo,
      `/git/refs/heads/${input.branch.split("/").map(encodeURIComponent).join("/")}`,
    ),
    token: await acquireOperationToken(input, "push"),
    signal: input.signal,
  });
  if (deleted.status !== 204 && deleted.status !== 404 && deleted.status !== 422)
    throw new Error(`Deleting branch ${input.branch} failed with HTTP ${deleted.status}`);
}
