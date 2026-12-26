import { type GitHubResponse } from "../../../../src/plugins/bundled-host";
import { acquireOperationToken } from "./auth/provider";
import type { GitHubCredentialInput } from "./auth/types";
import { repoApiPath } from "./client";
import type { GitHubClient } from "./types";

export type PublishPullRequestArtifactInput = {
  owner: string;
  repo: string;
  number: number;
  name: string;
  body: string;
  commitOid: string;
  client: GitHubClient;
  signal?: AbortSignal;
} & GitHubCredentialInput;

export async function publishPullRequestArtifact(
  input: PublishPullRequestArtifactInput,
): Promise<{ number: number; url: string }> {
  input.signal?.throwIfAborted();
  const token = await acquireOperationToken(input, "pr");
  input.signal?.throwIfAborted();
  const response = await input.client.request({
    method: "PUT",
    path: repoApiPath(
      input.owner,
      input.repo,
      `/pulls/${input.number}/artifacts/${encodeURIComponent(input.name)}`,
    ),
    token,
    body: { type: "generic", body: input.body, commit_oid: input.commitOid },
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const body = isRecord(response.body) ? response.body : {};
  if (response.status !== 200 && response.status !== 201) {
    const message = typeof body.message === "string" ? body.message : "";
    throw new Error(
      `GitHub answered ${response.status} publishing pull request artifact "${input.name}"${message ? `: ${message}` : ""}`,
    );
  }
  if (typeof body.number !== "number")
    throw new Error(`GitHub answered ${response.status} without a pull request artifact number`);
  return {
    number: body.number,
    url: `https://github.com/${input.owner}/${input.repo}/pull/${input.number}/artifacts/${body.number}`,
  };
}

export type FakePullRequestArtifact = {
  owner: string;
  repo: string;
  number: number;
  name: string;
  type: string;
  body: string;
  commitOid: string;
};

export type FakePullRequestArtifacts = {
  requests: { method: string; path: string; body: unknown }[];
  artifacts: FakePullRequestArtifact[];
  answer: { status: number; message?: string } | null;
  respond(request: { method: string; path: string; body?: unknown }): GitHubResponse | null;
};

export function createFakePullRequestArtifacts(): FakePullRequestArtifacts {
  const fake: FakePullRequestArtifacts = {
    requests: [],
    artifacts: [],
    answer: null,
    respond(request) {
      const match = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/artifacts\/([^/?]+)$/.exec(
        request.path,
      );
      if (request.method !== "PUT" || !match) return null;
      fake.requests.push({ method: request.method, path: request.path, body: request.body });
      if (fake.answer)
        return {
          status: fake.answer.status,
          body: fake.answer.message === undefined ? {} : { message: fake.answer.message },
        };
      const sent = (request.body ?? {}) as { type?: string; body?: string; commit_oid?: string };
      const owner = decodeURIComponent(match[1]!);
      const repo = decodeURIComponent(match[2]!);
      const number = Number(match[3]);
      const name = decodeURIComponent(match[4]!);
      const artifact: FakePullRequestArtifact = {
        owner,
        repo,
        number,
        name,
        type: sent.type ?? "",
        body: sent.body ?? "",
        commitOid: sent.commit_oid ?? "",
      };
      const index = fake.artifacts.findIndex(
        (existing) =>
          existing.owner === owner &&
          existing.repo === repo &&
          existing.number === number &&
          existing.name === name,
      );
      if (index >= 0) fake.artifacts[index] = artifact;
      else fake.artifacts.push(artifact);
      return {
        status: index >= 0 ? 200 : 201,
        body: {
          id: (index >= 0 ? index : fake.artifacts.length - 1) + 1,
          number:
            fake.artifacts
              .filter(
                (each) => each.owner === owner && each.repo === repo && each.number === number,
              )
              .indexOf(artifact) + 1,
          name,
          type: artifact.type,
          commit_oid: artifact.commitOid,
        },
      };
    },
  };
  return fake;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
