import {
  isIssueSourceRateLimit,
  type IssueCreateRequest,
  type IssueCreateResult,
  type IssueScopeRef,
} from "../../../../src/plugins/api";
import type { TrackerRequestOptions } from "./adapter";
import {
  LinearEntityNotFoundError,
  LinearGraphQLError,
  LinearHttpError,
  type LinearClient,
} from "./graphql";
import { isRecord, readString } from "./read";

const READ = `query NewIssueRead($id: String!) {
  issue(id: $id) { id identifier url team { id name } }
}`;
const CREATE = `mutation NewIssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { id identifier url team { id name } } }
}`;

function teamOf(issue: unknown): IssueScopeRef | null {
  const team = isRecord(issue) && isRecord(issue["team"]) ? issue["team"] : null;
  const id = team && readString(team, "id");
  return id ? { id, name: readString(team, "name") } : null;
}

const refused = (reason: string): IssueCreateResult => ({ kind: "refused", reason });

export function createLinearNewIssueMethods(client: LinearClient) {
  async function read(id: string, options?: TrackerRequestOptions) {
    try {
      const data = await client.query(READ, { id }, options);
      const issue = isRecord(data) ? data["issue"] : null;
      if (!isRecord(issue)) throw new Error("Linear returned an invalid issue");
      return issue;
    } catch (error) {
      if (error instanceof LinearEntityNotFoundError) return null;
      throw error;
    }
  }
  function made(issue: unknown): IssueCreateResult {
    const externalId = isRecord(issue) ? readString(issue, "id") : null;
    const key = isRecord(issue) ? readString(issue, "identifier") : null;
    const url = isRecord(issue) ? readString(issue, "url") : null;
    if (!externalId || !key || !url) throw new Error("Linear returned an invalid issue");
    const team = teamOf(issue);
    return { kind: "created", externalId, key, url, ...(team ? { team } : {}) };
  }
  /* Invariant: Everything here comes before the new issue, so a failure means that none was made. */
  async function prepare(request: IssueCreateRequest, options?: TrackerRequestOptions) {
    if (request.place !== undefined) return { teamId: request.place, from: [] };
    let source: Record<string, unknown> | null;
    try {
      source = await read(request.sourceId, options);
    } catch (error) {
      if (isIssueSourceRateLimit(error)) throw error;
      return "Linear didn't answer. Ask again later.";
    }
    const team = teamOf(source);
    if (!source || !team) return "The original issue is gone in Linear.";
    const from = `From [${readString(source, "identifier")}](${readString(source, "url")}).`;
    return { teamId: team.id, from: [from] };
  }
  return {
    /* Invariant: The request's id is the new issue's own id. So Linear can't make it twice, and a lost answer is found by it. */
    async createIssue(
      request: IssueCreateRequest,
      options?: TrackerRequestOptions,
    ): Promise<IssueCreateResult> {
      const { id, title, body, workUrl } = request;
      if (request.checkSince !== undefined) {
        const earlier = await read(id, options);
        if (earlier) return made(earlier);
      }
      const target = await prepare(request, options);
      if (typeof target === "string") return refused(target);
      const links = [...target.from, ...(workUrl ? [`[Work in Paws](${workUrl}).`] : [])].join(" ");
      try {
        const data = await client.query(
          CREATE,
          {
            input: {
              id,
              teamId: target.teamId,
              title,
              description: [body, links].filter(Boolean).join("\n\n"),
              assigneeId: null,
              delegateId: null,
            },
          },
          options,
        );
        const result = isRecord(data) ? data["issueCreate"] : null;
        if (!isRecord(result) || result["success"] !== true)
          throw new LinearGraphQLError("the issue was not created", []);
        return made(result["issue"]);
      } catch (error) {
        const answered =
          error instanceof LinearGraphQLError ||
          error instanceof LinearEntityNotFoundError ||
          (error instanceof LinearHttpError && error.status < 500);
        if (!answered) throw error;
        // Why: Linear also refuses an id that it already has, and then the issue is there.
        const earlier = await read(id, options);
        return earlier ? made(earlier) : refused("Linear refused the new issue.");
      }
    },
  };
}
