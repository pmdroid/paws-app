import { z } from "zod";
import {
  definePlugin,
  isCodeHostError,
  PLUGIN_API_VERSION,
  pluginSettings,
  type IssueCreateRequest,
  type IssueCreateResult,
  type IssueProvider,
  type IssueProviderInstance,
  type IssueRequestOptions,
  type RepositoryTracker,
  type RepositoryTrackerOptions,
} from "../../../src/plugins/api";

const labelSetting = (title: string) =>
  z
    .string()
    .min(1)
    .max(50)
    .regex(/^\S(?:[^\r\n]*\S)?$/)
    .meta({ title, scope: "repository", workspaceDefault: true });
const values = z.strictObject({
  takeIssues: z.boolean().default(false).meta({
    title: "Take issues",
    description:
      "Work starts when a workspace member with write access adds the start label to an issue. Turning this on starts after a restart, turning it off stops at once.",
    scope: "repository",
  }),
  startLabel: labelSetting("Label to request work").default("paws:start"),
  startedLabel: labelSetting("Work started label").default("paws:started"),
  reviewLabel: labelSetting("In review label").default("paws:in-review"),
});

export const githubIssuesDefinition = definePlugin({
  kind: "issue-provider",
  name: "github-issues",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  settings: {
    ...pluginSettings({ schemaVersion: 1, scope: "workspace", values }),
    restartRequired: true,
  },
});

const id = z.number().int().positive();
const repo = z.object({ id, full_name: z.string() });
const user = z.object({ id, type: z.literal("User"), login: z.string().regex(/^[A-Za-z0-9-]+$/) });
const issue = z.object({
  id,
  number: id,
  title: z.string().trim().min(1),
  body: z.string().nullable(),
  state: z.enum(["open", "closed"]),
  pull_request: z.never().optional(),
  labels: z.array(z.object({ name: z.string() })),
  updated_at: z.string(),
  state_reason: z.string().nullish(),
});
const payload = z.object({
  action: z.enum(["labeled", "unlabeled", "edited", "closed", "reopened"]),
  repository: repo,
  installation: z.object({ id }),
  sender: z.object({ type: z.string(), id }),
  issue,
  label: z.object({ name: z.string() }).optional(),
  performed_via_github_app: z.unknown().optional(),
});
const permission = z.object({ user, permission: z.enum(["write", "admin", "maintain"]) });
const comment = z.object({
  body: z.string().nullable(),
  performed_via_github_app: z.object({ id }).nullish(),
});
const listed = z.object({
  number: id,
  body: z.string(),
  created_at: z.string(),
  pull_request: z.never().optional(),
  user: z.object({ type: z.literal("Bot") }),
  performed_via_github_app: z.object({ id }),
});
/* Why: A zero-width space keeps the name readable, and GitHub notifies nobody. */
const quiet = (text: string) => text.replaceAll("@", "@\u200b");
const linkText = (text: string) => quiet(text).replace(/[\\[\]<`]/g, "\\$&");
const refused = (reason: string): IssueCreateResult => ({ kind: "refused", reason });
const LIMITED = refused("GitHub takes no more requests right now. Ask again later.");
const limited = (error: unknown) => isCodeHostError(error) && error.code === "rate_limited";

function createGitHubIssuesProvider(options: RepositoryTrackerOptions): IssueProviderInstance {
  const { instance, repository, repositoryId, installationId, appId } = options;
  const { takeIssues: _checkedByPaws, ...labels } = values.parse(options.values ?? {});
  const names = Object.values(labels).map((name) => name.toLowerCase());
  if (
    !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repository) ||
    repository.endsWith("/.") ||
    repository.endsWith("/..") ||
    ![repositoryId, installationId, appId].every((v) => id.safeParse(v).success)
  )
    throw new Error("Invalid GitHub Issues binding");
  if (new Set(names).size !== names.length) throw new Error("Choose three different labels.");
  const root = "/repos/" + repository;
  const key = (n: number) => "GH-" + repositoryId + "-" + n;
  const external = (n: number) => repository + "#" + n;
  function numberOf(value: string) {
    const n = Number(value.slice(repository.length + 1));
    if (!id.safeParse(n).success || external(n) !== value)
      throw new Error("Issue outside the connected repository");
    return n;
  }
  function matches(value: z.infer<typeof repo>) {
    return value.id === repositoryId && value.full_name.toLowerCase() === repository.toLowerCase();
  }
  async function ready() {
    const binding = await options.binding();
    return binding?.enabled && binding.issuesWrite && binding.issuesEvents;
  }
  async function call(
    path: string,
    opts?: IssueRequestOptions,
    method: Parameters<typeof options.request>[0]["method"] = "GET",
    body?: unknown,
    missing = false,
  ) {
    // Why: A workspace can disable this binding while a read or an earlier write is in flight.
    if (method !== "GET" && !(await ready())) throw new Error("GitHub Issues binding unavailable");
    const result = await options.request({
      path,
      method,
      body,
      signal: opts?.signal ?? AbortSignal.timeout(10000),
    });
    if (missing && result.status === 404) return null;
    if (result.status < 200 || result.status >= 300)
      throw new Error("GitHub Issues request failed (" + result.status + ")");
    return result.body;
  }
  async function check(opts?: IssueRequestOptions) {
    if (!(await ready()) || !matches(repo.parse(await call(root, opts))))
      throw new Error("GitHub Issues binding unavailable");
  }
  async function read(n: number, opts?: IssueRequestOptions) {
    await check(opts);
    const body = await call(root + "/issues/" + n, opts, "GET", undefined, true);
    if (body === null) return null;
    const found = issue.safeParse(body);
    return found.success && found.data.number === n ? found.data : null;
  }
  const address = (n: number) => "https://github.com/" + repository + "/issues/" + n;
  /* Why: Work on an issue uses the key of its events. Beside another issue, the key only names the new one in a text. */
  const created = (n: number, { place }: IssueCreateRequest): IssueCreateResult => ({
    kind: "created",
    externalId: external(n),
    key: place === undefined ? external(n) : key(n),
    url: address(n),
  });
  const markOf = (requestId: string) => "<!-- paws-id: " + requestId + " -->";
  /* Invariant: It reads the newest 300 issues at most. With more of them, the answer stays open. */
  async function find(
    request: IssueCreateRequest,
    since: number,
    opts?: IssueRequestOptions,
  ): Promise<IssueCreateResult> {
    await check(opts);
    const query =
      "/issues?state=all&sort=created&direction=desc&since=" + new Date(since).toISOString();
    for (let page = 1; page <= 3; page++) {
      const rows = z
        .array(z.unknown())
        .parse(await call(root + query + "&per_page=100&page=" + page, opts));
      for (const row of rows) {
        const found = listed.safeParse(row);
        // Security: Anyone can copy the mark, so only an issue that this App made counts.
        if (
          found.success &&
          found.data.performed_via_github_app.id === appId &&
          Date.parse(found.data.created_at) >= since &&
          found.data.body.includes(markOf(request.id))
        )
          return created(found.data.number, request);
      }
      if (rows.length < 100) break;
    }
    return { kind: "missing" };
  }
  /* Invariant: It answers why there can be no new issue, or null. */
  async function problemOf({ place, sourceId }: IssueCreateRequest, opts?: IssueRequestOptions) {
    if (place !== undefined && place !== repository)
      return refused("This repository isn't the place for the new issue.");
    try {
      if (sourceId === undefined) await check(opts);
      else if (!(await read(numberOf(sourceId), opts)))
        return refused("The original issue is gone on GitHub.");
    } catch (error) {
      return limited(error) ? LIMITED : refused("GitHub didn't answer. Ask again later.");
    }
    return (await ready()) ? null : refused("GitHub Issues is disabled or lacks access.");
  }
  async function send(request: IssueCreateRequest, opts?: IssueRequestOptions) {
    const problem = await problemOf(request, opts);
    if (problem) return problem;
    const { sourceId } = request;
    const links = [
      ...(sourceId === undefined
        ? []
        : ["From [" + sourceId + "](" + address(numberOf(sourceId)) + ")."]),
      ...(request.workUrl ? ["[Work in Paws](" + request.workUrl + ")."] : []),
    ].join(" ");
    const result = await options.request({
      method: "POST",
      path: root + "/issues",
      body: {
        title: quiet(request.title).slice(0, 256),
        body: [links, quiet(request.body), markOf(request.id)].filter(Boolean).join("\n\n"),
      },
      signal: opts?.signal ?? AbortSignal.timeout(10000),
    });
    if (result.status >= 400 && result.status < 500)
      return refused("GitHub refused the new issue (" + result.status + ").");
    return created(z.object({ number: id }).parse(result.body).number, request);
  }
  const provider: IssueProvider = {
    async places() {
      return { items: [{ id: repository, name: repository }], next: null };
    },
    async create(request, opts) {
      try {
        return request.checkSince === undefined
          ? await send(request, opts)
          : await find(request, request.checkSince, opts);
      } catch (error) {
        if (limited(error)) return LIMITED;
        throw error;
      }
    },
    async connection() {
      return (await ready())
        ? { connected: true }
        : { connected: false, reason: "GitHub Issues is disabled or lacks access." };
    },
    async health() {
      const binding = await options.binding();
      return [
        {
          id: "github-issues-write",
          label: "GitHub App has Issues read and write access",
          ok: binding?.issuesWrite === true,
          fix: "Grant Issues read and write access to the GitHub App.",
        },
        {
          id: "github-issues-events",
          label: "GitHub App receives Issues events",
          ok: binding?.issuesEvents === true,
          fix: "Subscribe the GitHub App to Issues events.",
        },
      ];
    },
    async webhook({ body, headers, receivedAtMs }) {
      const signature = headers["x-hub-signature-256"];
      if (!signature) return { verified: false, reason: "missing_signature" };
      if (!options.verify(body, signature)) return { verified: false, reason: "bad_signature" };
      const empty = {
        verified: true as const,
        events: [],
        deliveryId: headers["x-github-delivery"] ?? null,
      };
      if (headers["x-github-event"] !== "issues" || !(await ready())) return empty;
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(body));
      } catch {
        return { verified: false, reason: "bad_payload" };
      }
      const result = payload.safeParse(parsed);
      if (!result.success) return empty;
      const data = result.data;
      if (!matches(data.repository) || data.installation.id !== installationId) return empty;
      const { action, sender, issue: row } = data;
      const occurredAtMs = Date.parse(row.updated_at);
      if (options.since !== undefined && occurredAtMs < options.since)
        return { verified: false, reason: "stale" };
      if (!Number.isFinite(occurredAtMs) || Math.abs(receivedAtMs - occurredAtMs) > 10 * 60_000)
        return { verified: false, reason: "stale" };
      const closed = action === "closed";
      const start = action === "labeled" && data.label?.name === labels.startLabel;
      if (
        !closed &&
        (sender.type !== "User" || data.performed_via_github_app || row.state !== "open")
      )
        return empty;
      if (closed && row.state !== "closed") return empty;
      if (start && !row.labels.some((l) => l.name === labels.startLabel)) return empty;
      // Security: GitHub signs the payload, not the delivery id. Replaying under a new header cannot create work.
      return {
        ...empty,
        events: [
          {
            instance,
            eventId: [row.id, action, occurredAtMs, sender.id, data.label?.name].join(":"),
            externalId: external(row.number),
            key: key(row.number),
            actor: { id: String(sender.id) },
            occurredAtMs,
            event: closed ? "issue_closed" : start ? "start_requested" : "issue_changed",
            ...(closed
              ? {
                  outcome:
                    row.state_reason === "completed"
                      ? ("completed" as const)
                      : ("cancelled" as const),
                }
              : {}),
          },
        ],
      };
    },
    async poll(cursor) {
      return { cursor, events: [] };
    },
    async resolveActor(actor, opts) {
      if (!/^[1-9]\d*$/.test(actor.id)) return null;
      await check(opts);
      const account = user.safeParse(await call("/user/" + actor.id, opts, "GET", undefined, true));
      if (!account.success || String(account.data.id) !== actor.id) return null;
      // Security: The permission endpoint requires a login. Recheck its numeric id in case the name has changed hands.
      const grant = permission.safeParse(
        await call(
          root + "/collaborators/" + account.data.login + "/permission",
          opts,
          "GET",
          undefined,
          true,
        ),
      );
      return grant.success && grant.data.user.id === account.data.id
        ? { id: actor.id, name: account.data.login, email: null }
        : null;
    },
    named(text) {
      const typed = text.toLowerCase();
      const start = [address, external, key, () => "#0"]
        .map((write) => write(0).slice(0, -1).toLowerCase())
        .find((prefix) => typed.startsWith(prefix));
      const n = Number(/^\d+(?=$|[#?])/.exec(typed.slice(start?.length ?? 0))?.[0]);
      return id.safeParse(n).success ? external(n) : null;
    },
    async load(externalId, opts) {
      const n = numberOf(externalId);
      const row = await read(n, opts);
      if (!row || row.state !== "open") return null;
      return {
        externalId,
        key: key(n),
        title: row.title,
        description: row.body,
        labels: row.labels
          .map((label) => label.name)
          .filter((name) => name.trim() && name.length <= 200)
          .slice(0, 100),
        url: address(n),
      };
    },
    async accepts(brief) {
      return (brief.labels ?? []).includes(labels.startLabel);
    },
    async setStatus(externalId, status, opts) {
      const n = numberOf(externalId);
      const row = await read(n, opts);
      if (!row) throw new Error("GitHub issue unavailable");
      const path = root + "/issues/" + n;
      const desired =
        status === "started"
          ? labels.startedLabel
          : status === "in_review"
            ? labels.reviewLabel
            : null;
      const has = (name: string) =>
        row.labels.some((l) => l.name.toLowerCase() === name.toLowerCase());
      if (desired && row.state === "open" && !has(desired))
        await call(path + "/labels", opts, "POST", { labels: [desired] });
      for (const name of [labels.startedLabel, labels.reviewLabel])
        if (name !== desired && has(name))
          await call(path + "/labels/" + encodeURIComponent(name), opts, "DELETE", undefined, true);
      if (status === "done" && row.state === "open")
        await call(path, opts, "PATCH", { state: "closed", state_reason: "completed" });
    },
    async postSessionLink(externalId, link, opts) {
      const n = numberOf(externalId);
      if (!(await read(n, opts))) throw new Error("GitHub issue unavailable");
      const path = root + "/issues/" + n + "/comments";
      const marker = "<!-- paws-session:" + repositoryId + ":" + n + " -->";
      for (let page = 1; page <= 100; page++) {
        const rows = z.array(comment).parse(await call(path + "?per_page=100&page=" + page, opts));
        if (
          rows.some(
            (c) =>
              c.performed_via_github_app?.id === appId &&
              c.body?.includes(marker) &&
              c.body.includes(link.url),
          )
        )
          return;
        if (rows.length < 100) {
          await call(path, opts, "POST", {
            body: "Paws: [" + linkText(link.title) + "](" + link.url + ")\n\n" + marker,
          });
          return;
        }
      }
      throw new Error("Cannot verify the existing GitHub session link");
    },
    async linkPullRequest() {},
    closingKeyword({ externalId }) {
      return "Closes " + external(numberOf(externalId));
    },
  };
  return { instance, definition: githubIssuesDefinition, provider };
}

export const githubIssuesTracker: RepositoryTracker = {
  definition: githubIssuesDefinition,
  label: "GitHub Issues",
  codeHost: "github",
  create: createGitHubIssuesProvider,
};
