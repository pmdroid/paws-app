import type { LinearClient } from "./graphql";
import { isRecord, readString } from "./read";

export type LinearProjectScope = { organizationId: string; teamId: string; projectId: string };
export type HootIssueActor = { workspaceId: string; userId: string; linearUserId: string };

const LOOKUP = `query LinearProjectIssueStatus($filter: IssueFilter!) {
  viewer { id app organization { id } }
  issues(first: 1, filter: $filter) {
    nodes { id identifier url team { id } project { id } state { type } delegate { id } }
  }
}`;
const child = (value: unknown, key: string) => {
  const node = isRecord(value) ? value[key] : null;
  return isRecord(node) ? node : null;
};
const id = (value: unknown, key: string) => {
  const node = child(value, key);
  return node === null ? null : readString(node, "id");
};
const nodes = (value: unknown, key: string) => {
  const result = child(value, key)?.["nodes"];
  if (!Array.isArray(result)) throw new Error("Incomplete connected app response.");
  return result.filter(isRecord);
};
const viewer = (data: unknown, scope: LinearProjectScope) => {
  const actor = child(data, "viewer");
  const actorId = actor && readString(actor, "id");
  if (actor?.["app"] !== true || !actorId || id(actor, "organization") !== scope.organizationId)
    throw new Error("Wrong Linear account or installation.");
  return { actorId };
};

export function createLinearProjectIssues(client: LinearClient) {
  async function lookUp(scope: LinearProjectScope, identifier: string, signal: AbortSignal) {
    const [teamKey, number] = identifier.split("-");
    const filter = {
      team: { id: { eq: scope.teamId }, key: { eq: teamKey } },
      project: { id: { eq: scope.projectId } },
      number: { eq: Number(number) },
    };
    const data = await client.query(LOOKUP, { filter }, { signal });
    const { actorId } = viewer(data, scope);
    const node = nodes(data, "issues")[0];
    if (!node || id(node, "team") !== scope.teamId || id(node, "project") !== scope.projectId)
      return null;
    const issueId = readString(node, "id");
    const state = child(node, "state");
    const type = state && readString(state, "type");
    if (!issueId || !type || node.identifier !== identifier) return null;
    return {
      id: issueId,
      identifier,
      url: readString(node, "url"),
      state: type,
      delegated: id(node, "delegate") === actorId,
    };
  }
  return { status: lookUp };
}
