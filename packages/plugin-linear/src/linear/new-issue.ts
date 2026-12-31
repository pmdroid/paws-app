import {
  isIssueSourceRateLimit,
  type IssueCreateRequest,
  type IssueCreateResult,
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
  issue(id: $id) { id identifier url team { id } }
}`;
const CREATE = `mutation NewIssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { id identifier url } }
}`;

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
    const key = isRecord(issue) ? readString(issue, "identifier") : null;
    const url = isRecord(issue) ? readString(issue, "url") : null;
    if (!key || !url) throw new Error("Linear returned an invalid issue");
    return { kind: "created", key, url };
  }
  return {
    /* Invariant: The request's id is the new issue's own id. So Linear can't make it twice, and a lost answer is found by it. */
    async createIssue(
      request: IssueCreateRequest,
      options?: TrackerRequestOptions,
    ): Promise<IssueCreateResult> {
      const { id, sourceId, title, body, workUrl } = request;
      if (request.checkSince !== undefined) {
        const earlier = await read(id, options);
        if (earlier) return made(earlier);
      }
      let source: Record<string, unknown> | null;
      try {
        source = await read(sourceId, options);
      } catch (error) {
        if (isIssueSourceRateLimit(error)) throw error;
        return refused("Linear didn't answer. Ask again later.");
      }
      const team = source && isRecord(source["team"]) ? readString(source["team"], "id") : null;
      if (!source || !team) return refused("The original issue is gone in Linear.");
      const links = [
        `From [${readString(source, "identifier")}](${readString(source, "url")}).`,
        ...(workUrl ? [`[Work in Paws](${workUrl}).`] : []),
      ].join(" ");
      try {
        const data = await client.query(
          CREATE,
          {
            input: {
              id,
              teamId: team,
              title,
              description: body ? `${body}\n\n${links}` : links,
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
