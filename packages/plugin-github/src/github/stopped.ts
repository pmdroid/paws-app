import { acquireOperationToken } from "./auth/provider";
import type { GitHubTokenProvider } from "./auth/types";
import { deletePublishedBranch } from "./publication";
import type { GitHubClient } from "./types";

export async function deleteRemoteBranch(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  branch: string;
  expected: string;
  tokenProvider?: GitHubTokenProvider;
  appId?: string;
  installationId?: string;
  privateKeyPem?: string;
  signal?: AbortSignal;
}): Promise<void> {
  input.signal?.throwIfAborted();
  await deletePublishedBranch({
    client: input.client,
    owner: input.owner,
    repo: input.repo,
    branch: input.branch,
    expected: input.expected,
    token: await acquireOperationToken(input, "push"),
    signal: input.signal,
  });
}
