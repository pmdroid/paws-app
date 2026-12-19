import { agentIssueId, createLinearAgentIssueMethods, type AgentIssueCreate } from "./agent-issues";
import type { LinearClient } from "./graphql";
import { isRecord, readString } from "./read";

export type HootIssueScope = { organizationId: string; teamId: string; projectId: string };

export const hootIssueKey = (scope: HootIssueScope, requestId: string) =>
  `hoot:${scope.organizationId}:${scope.teamId}:${scope.projectId}:${requestId}`;

const DESTINATION = `query HootIssueDestination($filter: ProjectFilter!) {
  viewer { app organization { id } }
  projects(first: 1, filter: $filter) { nodes { id } }
}`;
const LOOKUP = `query HootIssueStatus($filter: IssueFilter!) {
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
  if (!Array.isArray(result)) throw new Error("Incomplete Hoot integration response.");
  return result.filter(isRecord);
};

function viewer(data: unknown, scope: HootIssueScope) {
  const actor = child(data, "viewer");
  if (actor?.["app"] !== true || id(actor, "organization") !== scope.organizationId)
    throw new Error("The Hoot integration belongs to another Linear installation.");
  return actor;
}

export function createHootIssueTracker(client: LinearClient) {
  const { createAgentIssue } = createLinearAgentIssueMethods(client);
  async function destination(scope: HootIssueScope, signal: AbortSignal) {
    const filter = {
      id: { eq: scope.projectId },
      accessibleTeams: { some: { id: { eq: scope.teamId } } },
    };
    const value = await client.query(DESTINATION, { filter }, { signal });
    viewer(value, scope);
    return nodes(value, "projects").some((project) => project["id"] === scope.projectId);
  }
  async function lookUp(
    scope: HootIssueScope,
    selector: { id: string } | { identifier: string },
    signal: AbortSignal,
  ) {
    const parts = "identifier" in selector ? selector.identifier.split("-") : null;
    const filter = {
      team: { id: { eq: scope.teamId }, ...(parts ? { key: { eq: parts[0] } } : {}) },
      project: { id: { eq: scope.projectId } },
      ...("id" in selector ? { id: { eq: selector.id } } : { number: { eq: Number(parts?.[1]) } }),
    };
    const data = await client.query(LOOKUP, { filter }, { signal });
    const actor = viewer(data, scope);
    const node = nodes(data, "issues")[0];
    if (!node || id(node, "team") !== scope.teamId || id(node, "project") !== scope.projectId)
      return null;
    const issueId = readString(node, "id");
    const identifier = readString(node, "identifier");
    const state = child(node, "state");
    const type = state && readString(state, "type");
    const actorId = readString(actor, "id");
    if (!issueId || !identifier || !type || !actorId)
      throw new Error("Linear returned an incomplete Hoot issue.");
    if ("id" in selector ? issueId !== selector.id : identifier !== selector.identifier)
      return null;
    return {
      id: issueId,
      identifier,
      url: readString(node, "url"),
      state: type,
      delegated: id(node, "delegate") === actorId,
    };
  }
  return {
    destination,
    issueId: (scope: HootIssueScope, requestId: string) =>
      agentIssueId(hootIssueKey(scope, requestId)),
    status: (scope: HootIssueScope, identifier: string, signal: AbortSignal) =>
      lookUp(scope, { identifier }, signal),
    async create(
      scope: HootIssueScope,
      input: Pick<AgentIssueCreate, "title" | "description"> & { requestId: string },
      signal: AbortSignal,
    ) {
      if (!(await destination(scope, signal)))
        throw new Error("Hoot issue destination unavailable.");
      const key = hootIssueKey(scope, input.requestId);
      const selector = { id: agentIssueId(key) };
      try {
        await createAgentIssue(
          {
            key,
            teamId: scope.teamId,
            projectId: scope.projectId,
            title: input.title,
            description: input.description,
            delegate: true,
          },
          { signal },
        );
      } catch (error) {
        // A simultaneous request or lost response can leave the stable UUID in
        // Linear. Read that ID in the original scope; do not rerun the mutation.
        const existing = await lookUp(scope, selector, signal);
        if (existing) return existing;
        throw error;
      }
      const issue = await lookUp(scope, selector, signal);
      if (!issue) throw new Error("The Hoot issue is not visible in its approved destination.");
      return issue;
    },
  };
}
