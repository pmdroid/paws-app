import type { RunAgentOptions } from "../acp";
import {
  getLinearSessionSteps,
  getLinearTaskDelegationSteps,
  getTaskModeSteps,
  workspaceForOrganizationSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceUserIdForLinearUserSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import type { AgentIssue, TrackerAdapter } from "../linear";

export type HostTools = NonNullable<RunAgentOptions["hostTools"]>;
type Args = Record<string, unknown>;
type Linear = Required<
  Pick<
    TrackerAdapter,
    | "searchAgentIssues"
    | "readAgentIssue"
    | "listAgentTeams"
    | "listAgentProjects"
    | "listAgentLabels"
    | "listAgentStates"
  >
>;

const ANSWER_BYTES = 16_384;
const FOLLOW_UP_NOTE =
  'List follow-up work under "Left for later" in your result. Use the remaining field of open_pull_request so Paws keeps those parts as follow-ups after merge.';

export const LINEAR_TOOLS_NOTE = [
  "Paws gives you read-only Linear tools. Use search_issues, get_issue, list_teams, list_projects, list_labels and list_states to read the teams of the person who delegated this issue.",
  FOLLOW_UP_NOTE,
].join("\n");

export function unavailableHostTool(name: string) {
  const retired = ["create_issue", "update_issue", "assign_issue"].includes(name);
  return {
    text: retired
      ? `${name} is no longer available. Edit issues in Linear. ${FOLLOW_UP_NOTE}`
      : `Unknown tool ${name}.`,
    isError: true,
  };
}

const string = (description: string) => ({ type: "string", description });
const schema = (properties: Args, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const list = (name: string, what: string, description?: string) => ({
  name,
  description: description ?? `List the ${what} of the delegating person's Linear teams.`,
  inputSchema: schema({}),
});
const DEFINITIONS = [
  {
    name: "search_issues",
    description:
      "Search Linear issues by text or issue identifier within the delegating person's teams.",
    inputSchema: schema(
      {
        query: string("Search text or a Linear issue identifier, such as ENG-123."),
        limit: {
          type: "integer",
          description: "Maximum number of results: 10 by default, at most 25.",
        },
      },
      ["query"],
    ),
  },
  {
    name: "get_issue",
    description: "Read a Linear issue, including its relations and recent comments.",
    inputSchema: schema(
      { id: string("The issue's identifier, such as ENG-123, or its Linear id.") },
      ["id"],
    ),
  },
  list("list_teams", "teams", "List the Linear teams the delegating person belongs to."),
  list("list_projects", "projects"),
  list("list_labels", "labels"),
  list("list_states", "workflow states"),
];

export type LinearToolsInput = {
  store: Db;
  tracker: TrackerAdapter | null;
  item: WorkItemRecord;
};

export async function linearToolScope(
  store: Db,
  tracker: TrackerAdapter | null,
  item: WorkItemRecord,
) {
  const issueId = item.linearIssueId;
  if (!usable(tracker) || issueId === null) return null;
  const found = await store.run(function* (q) {
    const mode = yield* getTaskModeSteps(q, item.id);
    if (mode !== null && mode !== "code") return null;
    return yield* getLinearTaskDelegationSteps(q, item.id, issueId);
  });
  if (!found || !(await delegatorTeams(store, item))) return null;
  return tracker;
}

export async function linearToolsFor(input: LinearToolsInput): Promise<HostTools | undefined> {
  const { store, item } = input;
  const linear = await linearToolScope(store, input.tracker, item);
  if (!linear) return undefined;
  const teams = async () => {
    const teamIds = await delegatorTeams(store, item);
    if (!teamIds) throw new Error("The person who delegated this issue is no longer a member.");
    return { teamIds };
  };
  const calls: Record<string, (args: Args) => Promise<unknown>> = {
    search_issues: async (args) =>
      linear.searchAgentIssues({
        ...(await teams()),
        query: text(args["query"]),
        ...(typeof args["limit"] === "number" ? { limit: args["limit"] } : {}),
      }),
    get_issue: async (args) =>
      (await linear.readAgentIssue({ ...(await teams()), id: text(args["id"]) })) ??
      `No issue ${text(args["id"])} in your teams.`,
    list_teams: async () => linear.listAgentTeams(await teams()),
    list_projects: async () => linear.listAgentProjects(await teams()),
    list_labels: async () => linear.listAgentLabels(await teams()),
    list_states: async () => linear.listAgentStates(await teams()),
  };
  return {
    definitions: DEFINITIONS,
    async call(name, args) {
      const run = Object.hasOwn(calls, name) && calls[name];
      if (!run) return unavailableHostTool(name);
      try {
        const result = await run(args);
        return { text: typeof result === "string" ? result : fit(result) };
      } catch (error) {
        return { text: error instanceof Error ? error.message : String(error), isError: true };
      }
    },
  };
}

export function* delegatorSteps(
  q: Q,
  item: WorkItemRecord,
): Steps<{ workspaceId: string; userId: string; teamIds: string[] } | null> {
  if (!item.sessionKey) return null;
  const session = yield* getLinearSessionSteps(q, item.sessionKey);
  if (!session?.organizationId || !session.creatorId) return null;
  const workspace = yield* workspaceForOrganizationSteps(q, session.organizationId);
  const userId = yield* workspaceUserIdForLinearUserSteps(q, session.creatorId);
  if (!workspace || !userId) return null;
  const member = yield* workspaceMemberSteps(q, workspace.id, userId);
  return workspaceMemberUsable(member)
    ? { workspaceId: workspace.id, userId, teamIds: [...member.teamIds] }
    : null;
}

async function delegatorTeams(store: Db, item: WorkItemRecord): Promise<string[] | null> {
  return (await store.run((q) => delegatorSteps(q, item)))?.teamIds ?? null;
}

function usable(tracker: TrackerAdapter | null): tracker is TrackerAdapter & Linear {
  return !!tracker && LINEAR_METHODS.every((key) => typeof tracker[key] === "function");
}

const LINEAR_METHODS = [
  "searchAgentIssues",
  "readAgentIssue",
  "listAgentTeams",
  "listAgentProjects",
  "listAgentLabels",
  "listAgentStates",
] as const satisfies readonly (keyof Linear)[];

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function fit(value: unknown): string {
  const limit = ANSWER_BYTES;
  if (bytes(value) <= limit) return JSON.stringify(value);
  if (Array.isArray(value)) {
    const rows = [...value];
    while (rows.length && bytes(rows) > limit) rows.pop();
    return JSON.stringify(rows);
  }
  const issue = { ...(value as AgentIssue) };
  while (issue.comments.length && bytes(issue) > limit)
    issue.comments = issue.comments.slice(0, -1);
  while (issue.description && bytes(issue) > limit)
    issue.description = issue.description.slice(0, Math.floor(issue.description.length * 0.9));
  return JSON.stringify(issue);
}
