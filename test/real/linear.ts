import { z } from "zod";
import type { Http } from "./vm-account";
import type { RealSettings } from "./settings";

const nodes = <T extends z.ZodType>(node: T) => z.object({ nodes: z.array(node) });
const id = z.object({ id: z.string() });
const workspace = z.object({
  viewer: z.object({ id: z.string(), organization: id }),
  teams: nodes(id),
});
const created = z.object({ issueCreate: z.object({ issue: z.object({ id: z.string() }) }) });
const issue = z.object({ issue: z.object({ state: z.object({ type: z.string() }) }) });
const sessions = z.object({
  agentSessions: nodes(z.object({ status: z.string(), issue: id.nullable() })),
});

/* Why: The run acts as a person in the test workspace and asks Linear itself how the work ended, so
 * this shares no code with the Linear plugin.
 */
export function linearAccount(
  settings: Pick<RealSettings["linear"], "PAWS_REAL_LINEAR_KEY" | "PAWS_REAL_LINEAR_TEAM">,
  http: Http = (url, init) => fetch(url, init),
) {
  async function ask<T>(answer: z.ZodType<T>, query: string, variables: object = {}): Promise<T> {
    const response = await http("https://api.linear.app/graphql", {
      method: "POST",
      headers: {
        authorization: settings.PAWS_REAL_LINEAR_KEY,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`Linear answered ${response.status}.`);
    const { data, errors } = (await response.json()) as { data?: unknown; errors?: unknown[] };
    if (errors?.length) throw new Error(`Linear refused a request: ${JSON.stringify(errors)}`);
    return answer.parse(data);
  }

  return {
    async workspace() {
      const team = settings.PAWS_REAL_LINEAR_TEAM;
      const { viewer, teams } = await ask(
        workspace,
        `query RealWorkspace($team: String!) {
          viewer { id organization { id } }
          teams(filter: { key: { eq: $team } }) { nodes { id } }
        }`,
        { team },
      );
      const [found] = teams.nodes;
      if (!found) throw new Error(`The Linear workspace has no team ${team}.`);
      return { userId: viewer.id, organizationId: viewer.organization.id, teamId: found.id };
    },
    async create(input: {
      teamId: string;
      delegateId: string;
      title: string;
      description: string;
    }): Promise<string> {
      const { issueCreate } = await ask(
        created,
        `mutation RealIssue($input: IssueCreateInput!) {
          issueCreate(input: $input) { issue { id } }
        }`,
        { input },
      );
      return issueCreate.issue.id;
    },
    async result(issueId: string) {
      const { state } = (
        await ask(
          issue,
          `query RealIssueState($id: String!) { issue(id: $id) { state { type } } }`,
          { id: issueId },
        )
      ).issue;
      const { agentSessions } = await ask(
        sessions,
        `query RealSessions { agentSessions(first: 50) { nodes { status issue { id } } } }`,
      );
      const own = agentSessions.nodes.filter((session) => session.issue?.id === issueId);
      return { state: state.type, sessions: own.map(({ status }) => status) };
    },
    async remove(issueId: string): Promise<void> {
      await ask(
        z.unknown(),
        `mutation RealIssueDelete($id: String!) { issueDelete(id: $id) { success } }`,
        { id: issueId },
      );
    },
  };
}

export type LinearAccount = ReturnType<typeof linearAccount>;
