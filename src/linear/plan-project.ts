import {
  validateSubIssueDrafts,
  type PlanProject,
  type PlanProjectFiled,
  type SubIssueDraft,
} from "../core";
import type { TrackerRequestOptions } from "./adapter";
import { delegateIssueOnce } from "./agent-issues";
import type { LinearClient } from "./graphql";
import { isRecord, readString } from "./read";
import { stableUuid, subIssueDescription } from "./sub-issues";

export type PlanProjectRequest = {
  key: string;
  placeholderIssueId: string;
  project: PlanProject;
  drafts: readonly SubIssueDraft[];
  repository?: string | null;
  filed?: PlanProjectFiled | null;
  saved?: (filed: PlanProjectFiled) => Promise<void>;
};

const PLACEHOLDER = `query PlanProjectPlaceholder($id: String!) {
  issue(id: $id) {
    id
    team { id states(filter: { type: { eq: "completed" } }) { nodes { id position } } }
  }
}`;

const EXISTING = `query PlanProjectFiled($projectId: ID!, $ids: [ID!]!) {
  projects(filter: { id: { eq: $projectId } }) { nodes { id url } }
  issues(first: 50, filter: { id: { in: $ids } }) {
    nodes { id identifier url relations(first: 50) { nodes { type relatedIssue { id } } } }
  }
}`;

const CREATE_PROJECT = `mutation PlanProjectCreate($input: ProjectCreateInput!) {
  projectCreate(input: $input) { success project { id url } }
}`;

const CREATE_ISSUE = `mutation PlanProjectIssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { id identifier url } }
}`;

const RELATE = `mutation PlanProjectBlocks($input: IssueRelationCreateInput!) {
  issueRelationCreate(input: $input) { success }
}`;

const COMPLETE = `mutation PlanProjectPlaceholderDone($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success }
}`;

export const planProjectId = (key: string) => stableUuid(`paws:plan-project:${key}`);
export const planProjectIssueId = (key: string, index: number) =>
  stableUuid(`paws:plan-project-issue:${key}:${index}`);

export function planProjectContent(project: PlanProject): string {
  return [
    project.description,
    ...project.mocks.map((url, index) => `![Mock ${index + 1}](${url})`),
  ].join("\n\n");
}

export function validatePlanProjectRequest(request: PlanProjectRequest): SubIssueDraft[] {
  if (!request.key.trim() || !request.placeholderIssueId.trim() || !request.project.name.trim())
    throw new Error("A planned project needs an approval key, a placeholder issue and a name");
  return validateSubIssueDrafts(request.drafts);
}

export function createLinearPlanProjectMethods(
  client: LinearClient,
  addRepositoryLabel?: (
    input: { issueId: string; repository: string },
    options?: TrackerRequestOptions,
  ) => Promise<void>,
) {
  return {
    delegatePlanIssue: (issueId: string, options?: TrackerRequestOptions) =>
      delegateIssueOnce(client, issueId, options),
    async createPlanProject(
      request: PlanProjectRequest,
      options?: TrackerRequestOptions,
    ): Promise<PlanProjectFiled> {
      const drafts = validatePlanProjectRequest(request);
      if (request.repository && !addRepositoryLabel)
        throw new Error("Linear repository labels are unavailable");
      const placeholder = dig(
        await client.query(PLACEHOLDER, { id: request.placeholderIssueId }, options),
        "issue",
      );
      const team = dig(placeholder, "team");
      const teamId = isRecord(team) ? readString(team, "id") : null;
      const done = nodes(dig(team, "states"))
        .filter(isRecord)
        .sort((left, right) => Number(left["position"]) - Number(right["position"]))[0];
      const stateId = done ? readString(done, "id") : null;
      if (!teamId || !stateId)
        throw new Error("Linear returned no team or completed state for the placeholder issue");
      const projectId = request.filed?.id ?? planProjectId(request.key);
      const ids = drafts.map((_, index) => planProjectIssueId(request.key, index));
      const existing = await client.query(EXISTING, { projectId, ids }, options);
      const found = new Map<string, Record<string, unknown>>();
      for (const node of nodes(dig(existing, "issues")).filter(isRecord)) {
        const id = readString(node, "id");
        if (id && ids.includes(id)) found.set(id, node);
      }
      let project = nodes(dig(existing, "projects")).filter(isRecord)[0];
      if (!project) {
        const created = dig(
          await client.query(
            CREATE_PROJECT,
            {
              input: {
                id: projectId,
                name: request.project.name,
                teamIds: [teamId],
                description: request.project.description.split("\n")[0]!.slice(0, 255),
                content: planProjectContent(request.project),
              },
            },
            options,
          ),
          "projectCreate",
        );
        const value = dig(created, "project");
        if (!isRecord(created) || created["success"] !== true || !isRecord(value))
          throw new Error("Linear did not create the project");
        project = value;
      }
      const filed: PlanProjectFiled = {
        id: projectId,
        url: readString(project, "url"),
        issues: [],
      };
      await request.saved?.(structuredClone(filed));
      for (const [index, draft] of drafts.entries()) {
        options?.signal?.throwIfAborted();
        const id = ids[index]!;
        let issue = found.get(id);
        if (!issue) {
          const created = dig(
            await client.query(
              CREATE_ISSUE,
              {
                input: {
                  id,
                  teamId,
                  projectId,
                  title: draft.title,
                  description: subIssueDescription(draft),
                },
              },
              options,
            ),
            "issueCreate",
          );
          const value = dig(created, "issue");
          if (!isRecord(created) || created["success"] !== true || !isRecord(value))
            throw new Error(`Linear did not create issue ${index + 1} of the project`);
          issue = value;
        }
        const identifier = readString(issue, "identifier");
        if (readString(issue, "id") !== id || !identifier)
          throw new Error(`Linear returned an unexpected issue ${index + 1} of the project`);
        if (request.repository)
          await addRepositoryLabel!({ issueId: id, repository: request.repository }, options);
        filed.issues.push({ id, identifier, url: readString(issue, "url") });
        await request.saved?.(structuredClone(filed));
      }
      for (let index = 1; index < ids.length; index++) {
        options?.signal?.throwIfAborted();
        const blocker = ids[index - 1]!;
        const blocked = ids[index]!;
        const related = nodes(dig(found.get(blocker), "relations"))
          .filter(isRecord)
          .some(
            (relation) =>
              relation["type"] === "blocks" &&
              isRecord(relation["relatedIssue"]) &&
              relation["relatedIssue"]["id"] === blocked,
          );
        if (related) continue;
        const created = dig(
          await client.query(
            RELATE,
            {
              input: {
                id: stableUuid(`paws:plan-project-blocks:${request.key}:${index}`),
                type: "blocks",
                issueId: blocker,
                relatedIssueId: blocked,
              },
            },
            options,
          ),
          "issueRelationCreate",
        );
        if (!isRecord(created) || created["success"] !== true)
          throw new Error(`Linear did not record that issue ${index} blocks ${index + 1}`);
      }
      const updated = dig(
        await client.query(
          COMPLETE,
          { id: request.placeholderIssueId, input: { projectId, stateId } },
          options,
        ),
        "issueUpdate",
      );
      if (!isRecord(updated) || updated["success"] !== true)
        throw new Error("Linear did not move the placeholder issue into the project");
      return filed;
    },
  };
}

function dig(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function nodes(value: unknown): unknown[] {
  const list = dig(value, "nodes");
  return Array.isArray(list) ? list : [];
}
