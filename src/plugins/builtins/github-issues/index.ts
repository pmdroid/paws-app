import { z } from "zod";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  type IssueProvider,
  type IssueProviderInstance,
  type IssueRequestOptions,
} from "../../api";

const defaults = {
  startLabel: "paws:start",
  startedLabel: "paws:started",
  reviewLabel: "paws:in-review",
};
const labelSetting = (title: string) => ({
  type: "string",
  title,
  minLength: 1,
  maxLength: 50,
  pattern: "^\\S(?:[^\\r\\n]*\\S)?$",
});

export const githubIssuesDefinition = definePlugin({
  kind: "issue-provider",
  name: "github-issues",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  configuration: { schemaVersion: 1, defaults, repoOverrideKeys: [] },
  configSchema: {
    type: "object",
    additionalProperties: false,
    required: Object.keys(defaults),
    properties: {
      startLabel: labelSetting("Label to request work"),
      startedLabel: labelSetting("Work started label"),
      reviewLabel: labelSetting("In review label"),
    },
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

export type GitHubIssuesOptions = {
  instance: string;
  since?: number;
  repository: string;
  repositoryId: number;
  installationId: number;
  appId: number;
  labels?: Partial<typeof defaults>;
  verify: (body: Uint8Array, signature: string) => boolean;
  binding: () => Promise<{ enabled: boolean; issuesWrite: boolean; issuesEvents: boolean } | null>;
  request: (input: {
    method: "GET" | "POST" | "DELETE" | "PATCH";
    path: string;
    body?: unknown;
    signal?: AbortSignal;
  }) => Promise<{ status: number; body: unknown }>;
};

export function createGitHubIssuesProvider(options: GitHubIssuesOptions): IssueProviderInstance {
  const { instance, repository, repositoryId, installationId, appId } = options;
  const labels = { ...defaults, ...options.labels };
  const names = Object.values(labels);
  if (
    !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repository) ||
    repository.endsWith("/.") ||
    repository.endsWith("/..") ||
    ![repositoryId, installationId, appId].every((v) => id.safeParse(v).success)
  )
    throw new Error("Invalid GitHub Issues binding");
  if (
    names.some(
      (name) => !name.trim() || name !== name.trim() || name.length > 50 || /[\r\n]/.test(name),
    ) ||
    new Set(names.map((name) => name.toLowerCase())).size !== 3
  )
    throw new Error("Choose three distinct GitHub issue labels");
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
  const provider: IssueProvider = {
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
    async load(externalId, opts) {
      const n = numberOf(externalId);
      const row = await read(n, opts);
      if (!row || row.state !== "open" || !row.labels.some((l) => l.name === labels.startLabel))
        return null;
      return {
        externalId,
        key: key(n),
        title: row.title,
        description: row.body,
        labels: row.labels
          .map((label) => label.name)
          .filter((name) => name.trim() && name.length <= 200)
          .slice(0, 100),
        url: "https://github.com/" + repository + "/issues/" + n,
      };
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
            body: "[Open the Paws session](" + link.url + ")\n\n" + marker,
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
