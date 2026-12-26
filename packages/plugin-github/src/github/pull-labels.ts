import { acquireOperationToken } from "./auth/provider";
import type { GitHubCredentialInput } from "./auth/types";
import type { GitHubClient } from "./types";

const labelsQuery = `query PullRequestLabels($owner: String!, $repo: String!, $number: Int!, $l0: String = "", $i0: Boolean = false, $l1: String = "", $i1: Boolean = false, $l2: String = "", $i2: Boolean = false, $l3: String = "", $i3: Boolean = false, $l4: String = "", $i4: Boolean = false, $l5: String = "", $i5: Boolean = false, $l6: String = "", $i6: Boolean = false, $l7: String = "", $i7: Boolean = false, $l8: String = "", $i8: Boolean = false, $l9: String = "", $i9: Boolean = false) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) { id }
    l0: label(name: $l0) @include(if: $i0) { id }
    l1: label(name: $l1) @include(if: $i1) { id }
    l2: label(name: $l2) @include(if: $i2) { id }
    l3: label(name: $l3) @include(if: $i3) { id }
    l4: label(name: $l4) @include(if: $i4) { id }
    l5: label(name: $l5) @include(if: $i5) { id }
    l6: label(name: $l6) @include(if: $i6) { id }
    l7: label(name: $l7) @include(if: $i7) { id }
    l8: label(name: $l8) @include(if: $i8) { id }
    l9: label(name: $l9) @include(if: $i9) { id }
  }
}`;

const addLabelsMutation = `mutation AddPullRequestLabels($id: ID!, $labels: [ID!]!) {
  addLabelsToLabelable(input: { labelableId: $id, labelIds: $labels }) { clientMutationId }
}`;

type GraphQLBody = {
  data?: { repository?: Record<string, { id?: string } | null> | null } | null;
  errors?: { message?: string }[];
};

const removeLabelsMutation = `mutation RemovePullRequestLabels($id: ID!, $labels: [ID!]!) {
  removeLabelsFromLabelable(input: { labelableId: $id, labelIds: $labels }) { clientMutationId }
}`;

type LabelInput = {
  owner: string;
  repo: string;
  number: number;
  labels: readonly string[];
  client: GitHubClient;
  signal?: AbortSignal;
} & GitHubCredentialInput;

async function changePullRequestLabels(
  input: LabelInput,
  mutation: string,
): Promise<{ changed: string[]; missing: string[] }> {
  const labels = input.labels.slice(0, 10);
  const token = await acquireOperationToken(input, "pr");
  const send = async (query: string, variables: Record<string, unknown>) => {
    input.signal?.throwIfAborted();
    const response = await input.client.request({
      method: "POST",
      path: "/graphql",
      token,
      body: { query, variables },
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const body = (response.body ?? {}) as GraphQLBody;
    if (response.status !== 200 || body.errors?.length)
      throw new Error(body.errors?.[0]?.message ?? `GitHub answered ${response.status}`);
    return body.data;
  };
  const variables: Record<string, unknown> = {
    owner: input.owner,
    repo: input.repo,
    number: input.number,
  };
  labels.forEach((name, index) => {
    variables[`l${index}`] = name;
    variables[`i${index}`] = true;
  });
  const repository = (await send(labelsQuery, variables))?.repository;
  const pull = repository?.pullRequest?.id;
  if (!pull) throw new Error(`pull request #${input.number} was not found`);
  const ids: string[] = [];
  const changed: string[] = [];
  const missing: string[] = [];
  labels.forEach((name, index) => {
    const id = repository[`l${index}`]?.id;
    if (id) {
      ids.push(id);
      changed.push(name);
    } else missing.push(name);
  });
  if (ids.length) await send(mutation, { id: pull, labels: ids });
  return { changed, missing };
}

export async function addPullRequestLabels(
  input: LabelInput,
): Promise<{ added: string[]; missing: string[] }> {
  const { changed, missing } = await changePullRequestLabels(input, addLabelsMutation);
  return { added: changed, missing };
}

export async function removePullRequestLabels(
  input: LabelInput,
): Promise<{ removed: string[]; missing: string[] }> {
  const { changed, missing } = await changePullRequestLabels(input, removeLabelsMutation);
  return { removed: changed, missing };
}
