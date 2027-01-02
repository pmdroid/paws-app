import type {
  IssueCreateRequest,
  IssueCreateResult,
  IssueRequestOptions,
  IssueScopeRef,
  IssueSourceContext,
} from "../../../src/plugins/api";
import { adfDocument } from "./adf";
import { idText, JiraError, object, text, type JiraClient } from "./client";

const MARK = "paws-id";
const PROBLEMS = "create-problems";
const PROJECTS_PER_PAGE = 50;
const GONE = "The project for new issues is gone in Jira.";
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
  /* Invariant: Whether Paws may work in the project with this key. */
  allowed: (projectKey: string) => boolean;
}) {
  const { context, browse, allowed } = options;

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

  function projectOf(value: unknown): IssueScopeRef | null {
    const project = object(value);
    const id = idText(project?.id);
    return id ? { id, name: text(project?.name) } : null;
  }
  function made(
    jira: JiraClient,
    value: unknown,
    project: IssueScopeRef | null,
  ): IssueCreateResult {
    const issue = object(value);
    const externalId = idText(issue?.id);
    const key = text(issue?.key);
    if (!externalId || !key) throw new Error("Jira did not name the new issue.");
    const url = browse(jira.host, key);
    return { kind: "created", externalId, key, url, ...(project ? { project } : {}) };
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
            fields: ["created", "project"],
            properties: [MARK],
            maxResults: 100,
            ...(pageToken ? { nextPageToken: pageToken } : {}),
          },
        }),
      );
      for (const issue of rows(body?.issues)) {
        if (object(object(issue?.properties)?.[MARK])?.id === requestId)
          return made(jira, issue, projectOf(object(issue?.fields)?.project));
      }
      pageToken = text(body?.nextPageToken);
      if (pageToken === null) break;
    }
    return { kind: "missing" };
  }

  const typesPath = (projectId: string) =>
    `/rest/api/3/issue/createmeta/${encodeURIComponent(projectId)}/issuetypes`;
  const typesOf = async (jira: JiraClient, projectId: string, request?: IssueRequestOptions) =>
    rows(
      object(await jira.request(typesPath(projectId), { ...request, query: { maxResults: "200" } }))
        ?.issueTypes,
    ).filter((type) => type?.subtask === false);

  async function inPlace(jira: JiraClient, place: string, request?: IssueRequestOptions) {
    const [projectId, typeId] = place.split(":");
    if (!projectId || !typeId) return GONE;
    const found = await jira.request(`/rest/api/3/project/${encodeURIComponent(projectId)}`, {
      ...request,
      missingIsNull: true,
    });
    const project = projectOf(found);
    const projectKey = text(object(found)?.key);
    if (!project || !projectKey) return GONE;
    if (!allowed(projectKey)) return `Paws may not work in the Jira project ${projectKey}.`;
    const type = (await typesOf(jira, project.id, request)).find(
      (entry) => idText(entry?.id) === typeId,
    );
    return type
      ? { project, projectKey, type, from: [] }
      : `The issue type for new issues is gone in the Jira project ${projectKey}.`;
  }

  async function beside(jira: JiraClient, sourceId: string, request?: IssueRequestOptions) {
    const source = object(
      await jira.request(`/rest/api/3/issue/${encodeURIComponent(sourceId)}`, {
        ...request,
        query: { fields: "project,issuetype" },
        missingIsNull: true,
      }),
    );
    const key = text(source?.key);
    const fields = object(source?.fields);
    const project = projectOf(fields?.project);
    const projectKey = text(object(fields?.project)?.key);
    if (!key || !project || !projectKey) return "The original issue is gone in Jira.";
    let type = object(fields?.issuetype);
    if (type?.subtask === true) type = (await typesOf(jira, project.id, request))[0] ?? null;
    const from = [{ title: `From ${key}`, url: browse(jira.host, key) }];
    return { project, projectKey, type, from };
  }

  /* Invariant: Everything here comes before the new issue, so a failure means that none was made. */
  async function prepare(
    jira: JiraClient,
    issue: IssueCreateRequest,
    request?: IssueRequestOptions,
  ) {
    const target =
      issue.place === undefined
        ? await beside(jira, issue.sourceId, request)
        : await inPlace(jira, issue.place, request);
    if (typeof target === "string") return target;
    const { project, projectKey, type, from } = target;
    const typeId = idText(type?.id);
    if (!typeId) return "The Jira project has no issue type for a new issue.";
    const path = `${typesPath(project.id)}/${encodeURIComponent(typeId)}`;
    const screen = await fieldsOf(jira, path, request);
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
    return { project, projectKey, typeId, unassigned, from };
  }

  async function send(
    issue: IssueCreateRequest,
    request?: IssueRequestOptions,
  ): Promise<IssueCreateResult> {
    const jira = options.client();
    let place;
    try {
      place = await prepare(jira, issue, request);
    } catch (error) {
      return refused(error instanceof JiraError ? error.message : "Jira didn't answer.");
    }
    if (typeof place === "string") return refused(place);
    let answer;
    try {
      answer = await jira.request("/rest/api/3/issue", {
        ...request,
        method: "POST",
        body: {
          fields: {
            project: { id: place.project.id },
            issuetype: { id: place.typeId },
            summary: quiet(issue.title).slice(0, 255),
            description: adfDocument(quiet(issue.body), [
              ...place.from,
              ...(issue.workUrl ? [{ title: "Work in Paws", url: issue.workUrl }] : []),
            ]),
            ...(place.unassigned ? { assignee: null } : {}),
          },
          properties: [{ key: MARK, value: { id: issue.id } }],
        },
      });
    } catch (error) {
      if (
        error instanceof JiraError &&
        error.code !== "rate_limited" &&
        (error.status ?? 500) < 500
      )
        return refused(`Jira refused the new issue. ${error.message}`);
      throw error;
    }
    const result = made(jira, answer, place.project);
    await note(place.projectKey, null);
    return result;
  }

  return {
    /* Invariant: A place is a project with one of its issue types, and its id names both. */
    async places(cursor: string | null, request?: IssueRequestOptions) {
      const startAt = Number(cursor ?? 0);
      const page = object(
        await options.client().request("/rest/api/3/project/search", {
          ...request,
          query: {
            action: "create",
            expand: "issueTypes",
            orderBy: "key",
            startAt: String(startAt),
            maxResults: String(PROJECTS_PER_PAGE),
          },
        }),
      );
      const projects = rows(page?.values);
      if (!page || !Array.isArray(page.values) || (page.isLast !== true && !projects.length))
        throw new JiraError("invalid_response", "Jira didn't list its projects.");
      const items = projects.flatMap((project) => {
        const id = idText(project?.id);
        const key = text(project?.key);
        if (!id || !key || !allowed(key)) return [];
        return rows(project?.issueTypes).flatMap((type) => {
          const typeId = idText(type?.id);
          if (!typeId || type?.subtask !== false) return [];
          const name = `${key} · ${text(type.name) ?? typeId} · ${text(project?.name) ?? key}`;
          return [{ id: `${id}:${typeId}`, name: name.slice(0, 200) }];
        });
      });
      const next = page.isLast === true ? null : String(startAt + projects.length);
      return { items, next };
    },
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
