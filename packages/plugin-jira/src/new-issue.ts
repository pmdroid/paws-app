import type {
  IssueCreateRequest,
  IssueCreateResult,
  IssueRequestOptions,
  IssueSourceContext,
} from "../../../src/plugins/api";
import { adfDocument } from "./adf";
import { idText, JiraError, object, text, type JiraClient } from "./client";

const MARK = "paws-id";
const PROBLEMS = "create-problems";
/* Invariant: What Paws fills in, or what Jira fills in with the connected account. */
const FILLED = new Set(["project", "issuetype", "summary", "description", "reporter"]);

const refused = (reason: string): IssueCreateResult => ({ kind: "refused", reason });
/* Why: A zero-width space keeps the name readable, and Jira notifies nobody. */
const quiet = (value: string) => value.replaceAll("@", "@\u200b");
const rows = (value: unknown) => (Array.isArray(value) ? value.map((entry) => object(entry)) : []);

export function jiraNewIssues(options: {
  client: () => JiraClient;
  context: Pick<IssueSourceContext, "state" | "now">;
  browse: (host: string, key: string) => string;
}) {
  const { context, browse } = options;

  async function problems() {
    return object(await context.state.get(PROBLEMS)) ?? {};
  }
  async function note(project: string, problem: string | null) {
    const { [project]: before, ...others } = await problems();
    if ((before ?? null) !== problem)
      await context.state.set(PROBLEMS, {
        ...(others as Record<string, string>),
        ...(problem ? { [project]: problem } : {}),
      });
  }

  async function fieldsOf(jira: JiraClient, path: string, request?: IssueRequestOptions) {
    const fields: ReturnType<typeof rows> = [];
    for (;;) {
      const page = object(
        await jira.request(path, {
          ...request,
          query: { startAt: String(fields.length), maxResults: "200" },
        }),
      );
      const found = rows(page?.fields);
      fields.push(...found);
      if (!found.length || fields.length >= Number(page?.total ?? 0)) return fields;
    }
  }

  /* Invariant: It reads the newest 300 issues at most. With more of them, the answer stays open. */
  async function find(
    requestId: string,
    since: number,
    request?: IssueRequestOptions,
  ): Promise<IssueCreateResult> {
    const jira = options.client();
    const minutes = Math.max(1, Math.ceil((context.now() - since) / 60_000) + 1);
    let pageToken: string | null = null;
    for (let page = 0; page < 3; page++) {
      const body = object(
        await jira.request("/rest/api/3/search/jql", {
          ...request,
          method: "POST",
          body: {
            // Security: Another account can set the same property, so only issues of the connected one count.
            jql: `creator = currentUser() AND created >= "-${minutes}m" ORDER BY created DESC`,
            fields: ["created"],
            properties: [MARK],
            maxResults: 100,
            ...(pageToken ? { nextPageToken: pageToken } : {}),
          },
        }),
      );
      for (const issue of rows(body?.issues)) {
        const key = text(issue?.key);
        if (key && object(object(issue?.properties)?.[MARK])?.id === requestId)
          return { kind: "created", key, url: browse(jira.host, key) };
      }
      pageToken = text(body?.nextPageToken);
      if (pageToken === null) break;
    }
    return { kind: "missing" };
  }

  /* Invariant: Everything here comes before the new issue, so a failure means that none was made. */
  async function prepare(jira: JiraClient, sourceId: string, request?: IssueRequestOptions) {
    const source = object(
      await jira.request(`/rest/api/3/issue/${encodeURIComponent(sourceId)}`, {
        ...request,
        query: { fields: "project,issuetype" },
        missingIsNull: true,
      }),
    );
    const key = text(source?.key);
    const fields = object(source?.fields);
    const project = object(fields?.project);
    const projectId = idText(project?.id);
    const projectKey = text(project?.key);
    if (!key || !projectId || !projectKey) return "The original issue is gone in Jira.";
    const types = `/rest/api/3/issue/createmeta/${encodeURIComponent(projectId)}/issuetypes`;
    let type = object(fields?.issuetype);
    if (type?.subtask === true)
      type =
        rows(object(await jira.request(types, request))?.issueTypes).find(
          (entry) => entry?.subtask === false,
        ) ?? null;
    const typeId = idText(type?.id);
    if (!typeId) return "The Jira project has no issue type for a new issue.";
    const screen = await fieldsOf(jira, `${types}/${encodeURIComponent(typeId)}`, request);
    const missing = screen
      .filter(
        (field) =>
          field?.required === true &&
          field.hasDefaultValue !== true &&
          !FILLED.has(text(field.fieldId) ?? ""),
      )
      .map((field) => (text(field?.name) ?? text(field?.fieldId) ?? "a field").slice(0, 100));
    if (missing.length) {
      const problem = `Jira asks for ${missing.slice(0, 20).join(", ")} in a new ${text(type?.name) ?? "issue"} of project ${projectKey}, and Paws can't fill that in.`;
      await note(projectKey, problem);
      return problem;
    }
    // Why: Without this, Jira may give the issue to the project's default assignee.
    const unassigned = screen.some((field) => field?.fieldId === "assignee");
    return { key, projectId, projectKey, typeId, unassigned };
  }

  async function send(
    issue: IssueCreateRequest,
    request?: IssueRequestOptions,
  ): Promise<IssueCreateResult> {
    const jira = options.client();
    let place;
    try {
      place = await prepare(jira, issue.sourceId, request);
    } catch (error) {
      return refused(error instanceof JiraError ? error.message : "Jira didn't answer.");
    }
    if (typeof place === "string") return refused(place);
    let made;
    try {
      made = object(
        await jira.request("/rest/api/3/issue", {
          ...request,
          method: "POST",
          body: {
            fields: {
              project: { id: place.projectId },
              issuetype: { id: place.typeId },
              summary: quiet(issue.title).slice(0, 255),
              description: adfDocument(quiet(issue.body), [
                { title: `From ${place.key}`, url: browse(jira.host, place.key) },
                ...(issue.workUrl ? [{ title: "Work in Paws", url: issue.workUrl }] : []),
              ]),
              ...(place.unassigned ? { assignee: null } : {}),
            },
            properties: [{ key: MARK, value: { id: issue.id } }],
          },
        }),
      );
    } catch (error) {
      if (
        error instanceof JiraError &&
        error.code !== "rate_limited" &&
        (error.status ?? 500) < 500
      )
        return refused(`Jira refused the new issue. ${error.message}`);
      throw error;
    }
    const key = text(made?.key);
    if (!key) throw new Error("Jira did not name the new issue.");
    await note(place.projectKey, null);
    return { kind: "created", key, url: browse(jira.host, key) };
  }

  return {
    async create(
      issue: IssueCreateRequest,
      request?: IssueRequestOptions,
    ): Promise<IssueCreateResult> {
      try {
        return issue.checkSince === undefined
          ? await send(issue, request)
          : await find(issue.id, issue.checkSince, request);
      } catch (error) {
        if (error instanceof JiraError && error.code === "rate_limited")
          return refused(error.message);
        throw error;
      }
    },
    async createProblem() {
      return Object.values(await problems()).join(" ") || null;
    },
  };
}
