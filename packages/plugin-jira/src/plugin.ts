import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  pluginSettings,
  type IssueProvider,
  type IssueProviderActor,
  type IssueProviderEvent,
  type IssueProviderHealthRow,
  type IssueProviderStatus,
  type IssueSource,
  type IssueSourceContext,
  type IssueWebhookResult,
  type JsonValue,
} from "../../../src/plugins/api";
import { adfParagraph, adfToText } from "./adf";
import {
  createJiraClient,
  idText,
  jiraSiteHost,
  JiraError,
  object,
  text,
  type JiraClient,
  type JiraFetch,
} from "./client";
import { jiraNewIssues } from "./new-issue";
import { jiraSignedInAccount, jiraSignInUrl } from "./identify";

const NAME = "jira";
const LABEL_PATTERN = "^[^\\s]{1,255}$";
const status = (title: string) =>
  z.string().max(255).optional().meta({ title, description: "Leave empty to keep the status." });
const settingValues = z.strictObject({
  site: z
    .string()
    .min(1)
    .max(255)
    .regex(/^(https:\/\/)?[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.atlassian\.net)?\/?$/)
    .meta({
      title: "Jira site",
      description: "Your Jira Cloud site, such as acme or acme.atlassian.net.",
    }),
  email: z
    .string()
    .min(3)
    .max(320)
    .regex(/^[^\s@]+@[^\s@]+$/)
    .meta({
      title: "Account email",
      description: "The email of the Jira account Paws acts as.",
    }),
  startLabel: z.string().regex(new RegExp(LABEL_PATTERN)).meta({
    title: "Start label",
    description: "Adding this label to an issue asks Paws to start work on it.",
  }),
  projects: z
    .string()
    .max(1000)
    .regex(/^$|^\s*[A-Za-z][A-Za-z0-9_]*(\s*,\s*[A-Za-z][A-Za-z0-9_]*)*\s*$/)
    .optional()
    .meta({
      title: "Projects",
      description:
        "Project keys to take work from, separated by commas. Empty takes every project.",
    }),
  statusStarted: status("Status when work starts"),
  statusInReview: status("Status when a pull request opens"),
  statusDone: status("Status when the work is done"),
  statusCancelled: status("Status when the work is cancelled"),
  signInClientId: z.string().max(255).optional().meta({
    title: "Sign-in client ID",
    description:
      "Optional. Lets members link their own Jira account. Create an OAuth 2.0 (3LO) app with the callback URL from this page and the read:me scope.",
  }),
});
const secrets = z.strictObject({
  apiToken: z.string().meta({
    title: "API token",
    description: "An API token of the account Paws acts as.",
    credentialKind: "jira-api-token",
  }),
  signInClientSecret: z.string().meta({
    title: "Sign-in client secret",
    description: "Optional. The secret of the same OAuth 2.0 app.",
    credentialKind: "jira-client-secret",
  }),
});

export const jiraIssueSourceDefinition = definePlugin({
  kind: "issue-provider",
  name: NAME,
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  hosts: ["auth.atlassian.com", "developer.atlassian.com", "id.atlassian.com"],
  settings: pluginSettings({
    schemaVersion: 1,
    scope: "workspace",
    values: settingValues,
    secrets,
    actions: [
      { id: "connect", label: "Connect", kind: "connect", when: "disconnected" },
      { id: "check", label: "Check", kind: "check", when: "connected" },
      {
        id: "disconnect",
        label: "Disconnect",
        kind: "run",
        when: "connected",
        confirm:
          "Paws stops taking work from Jira and forgets which accounts are linked. The settings stay.",
      },
      {
        id: "link",
        label: "Link your account",
        kind: "connect",
        scope: "member",
        when: "disconnected",
      },
      {
        id: "unlink",
        label: "Unlink your account",
        kind: "run",
        scope: "member",
        when: "connected",
      },
    ],
    links: [
      {
        label: "Create an API token",
        url: "https://id.atlassian.com/manage-profile/security/api-tokens",
      },
      {
        label: "Create an app for member sign-in",
        url: "https://developer.atlassian.com/console/myapps/",
      },
    ],
    copy: [
      { id: "webhook-url", label: "Webhook URL" },
      { id: "callback-url", label: "Callback URL for member sign-in" },
    ],
  }),
});

export type JiraSettings = {
  host: string;
  email: string;
  apiToken: string;
  startLabel: string;
  projects: readonly string[];
  statuses: Readonly<Partial<Record<IssueProviderStatus, string>>>;
};

export function jiraSettings(config: JsonValue): JiraSettings | string {
  const values = object(config) ?? {};
  const host = typeof values.site === "string" ? jiraSiteHost(values.site) : null;
  if (host === null) return "The Jira site must be an atlassian.net site.";
  const email = text(values.email)?.trim();
  const apiToken = text(values.apiToken);
  const startLabel = text(values.startLabel)?.trim();
  if (!email || !apiToken) return "Save the Jira account email and API token first.";
  if (!startLabel || !new RegExp(LABEL_PATTERN).test(startLabel))
    return "Save a start label without spaces first.";
  const projects =
    typeof values.projects === "string"
      ? values.projects
          .split(",")
          .map((key) => key.trim().toUpperCase())
          .filter((key) => key.length > 0)
      : [];
  const statuses: Partial<Record<IssueProviderStatus, string>> = {};
  const names = {
    started: values.statusStarted,
    in_review: values.statusInReview,
    done: values.statusDone,
    cancelled: values.statusCancelled,
  } as const;
  for (const [key, value] of Object.entries(names)) {
    const name = typeof value === "string" ? value.trim() : "";
    if (name.length > 0) statuses[key as IssueProviderStatus] = name;
  }
  return { host, email, apiToken, startLabel, projects, statuses };
}

export const JIRA_SIGNATURE_HEADER = "x-hub-signature";
export const JIRA_DELIVERY_HEADER = "x-atlassian-webhook-identifier";
const WEBHOOK_EVENTS = ["jira:issue_created", "jira:issue_updated", "jira:issue_deleted"];

const SECRET = "webhook";
const ACCOUNT = "account";
const WEBHOOK = "webhook";
const BUDGET = { limit: 100, windowMs: 60_000 } as const;
const POLL_INTERVAL_MS = 2 * 60_000;
const FIRST_POLL_LOOKBACK_MS = 60 * 60_000;
/* Why: Search may lag behind a change, so a poll reads only up to this long ago. */
const POLL_LAG_MS = 2 * 60_000;
/* Invariant: A catch-up never looks further back than this. */
const MAX_POLL_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
const MAX_POLL_PAGES = 10;

export function jiraFilter(settings: Pick<JiraSettings, "startLabel" | "projects">): string {
  const label = `labels = ${quote(settings.startLabel)}`;
  return settings.projects.length === 0
    ? label
    : `project in (${settings.projects.map(quote).join(", ")}) AND ${label}`;
}

function quote(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function labelsOf(value: unknown): Set<string> {
  return new Set(
    typeof value === "string" ? value.split(/\s+/).filter((label) => label.length > 0) : [],
  );
}

type ChangeItem = { field: string | null; fromString: unknown; toString: unknown };

function itemsOf(value: unknown): ChangeItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const item = object(entry);
    if (item === null) return [];
    return [
      {
        field: text(item.field) ?? text(item.fieldId),
        fromString: item.fromString,
        toString: item.toString,
      },
    ];
  });
}

function addsLabel(items: readonly ChangeItem[], label: string): boolean {
  return items.some(
    (item) =>
      item.field?.toLowerCase() === "labels" &&
      labelsOf(item.toString).has(label) &&
      !labelsOf(item.fromString).has(label),
  );
}

function personOf(value: unknown): IssueProviderActor | null {
  const user = object(value);
  if (user === null) return null;
  const id = text(user.accountId) ?? text(user.accoundId);
  const type = user.accountType;
  if (id === null || (type !== undefined && type !== "atlassian")) return null;
  return { id };
}

function inProjects(key: string | null, projects: readonly string[]): boolean {
  if (projects.length === 0) return true;
  const project = key?.split("-")[0]?.toUpperCase();
  return project !== undefined && projects.includes(project);
}

function timeOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export type JiraIssueSourceOptions = {
  fetch?: JiraFetch;
  timeoutMs?: number;
};

type StoredWebhook = { id: string | null; filter: string; problem: string | null };

function storedWebhook(value: JsonValue | null): StoredWebhook | null {
  const record = object(value);
  if (record === null) return null;
  return {
    id: text(record.id),
    filter: typeof record.filter === "string" ? record.filter : "",
    problem: text(record.problem),
  };
}

/* Security: The Jira Cloud source plugin. It connects from its saved settings with an account email and an API token, registers a signed webhook when Paws has a public address and the account may, and keeps the webhook's secret, its id and the connected site in the install's storage area. */
export function createJiraIssueSource(options: JiraIssueSourceOptions = {}): IssueSource {
  function clientOf(settings: JiraSettings, context: IssueSourceContext): JiraClient {
    const client = createJiraClient({
      host: settings.host,
      email: settings.email,
      apiToken: settings.apiToken,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    });
    return {
      host: client.host,
      async request(path, request) {
        const spent = await context.state.spend("api", BUDGET);
        if (!spent.ok)
          throw new JiraError(
            "rate_limited",
            "Paws paused its Jira requests to stay under its limit.",
            null,
            Math.max(0, spent.retryAtMs - context.now()),
          );
        return client.request(path, request);
      },
    };
  }

  function settingsOf(context: IssueSourceContext): JiraSettings {
    const settings = jiraSettings(context.config);
    if (typeof settings === "string") throw new Error(settings);
    return settings;
  }

  function signInClientOf(context: IssueSourceContext) {
    const values = object(context.config);
    const clientId = text(values?.signInClientId)?.trim();
    const clientSecret = text(values?.signInClientSecret)?.trim();
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  }

  function signInClient(context: IssueSourceContext) {
    const client = signInClientOf(context);
    if (client === null) throw new Error("The Jira sign-in client is not set.");
    return client;
  }

  async function removeWebhook(client: JiraClient, id: string) {
    await client.request(`/rest/webhooks/1.0/webhook/${encodeURIComponent(id)}`, {
      method: "DELETE",
      missingIsNull: true,
    });
  }

  async function registerWebhook(
    client: JiraClient,
    context: IssueSourceContext,
    settings: JiraSettings,
  ): Promise<StoredWebhook> {
    const filter = jiraFilter(settings);
    const url = context.install.webhookUrl;
    if (url === null)
      return {
        id: null,
        filter,
        problem: "Paws has no public address, so Jira can't send it webhooks.",
      };
    try {
      const existing = await client.request("/rest/webhooks/1.0/webhook");
      for (const entry of Array.isArray(existing) ? existing : []) {
        const hook = object(entry);
        const id = text(hook?.self)?.split("/").pop();
        if (hook?.url === url && id) await removeWebhook(client, id);
      }
      const secret = randomBytes(32).toString("base64url");
      // Why: Stored before Jira has it, so the first delivery can already be verified.
      await context.state.setSecret(SECRET, secret);
      const created = object(
        await client.request("/rest/webhooks/1.0/webhook", {
          method: "POST",
          body: {
            name: `Paws (${context.install.instance})`,
            description: "Paws takes work from issues that get the start label.",
            url,
            events: WEBHOOK_EVENTS,
            filters: { "issue-related-events-section": filter },
            excludeBody: false,
            secret,
          },
        }),
      );
      const id = text(created?.self)?.split("/").pop() ?? null;
      if (id === null) throw new JiraError("invalid_response", "Jira did not name the webhook.");
      return { id, filter, problem: null };
    } catch (error) {
      if (!(error instanceof JiraError)) throw error;
      await context.state.setSecret(SECRET, null);
      const problem =
        error.code === "forbidden" || error.code === "unauthorized"
          ? "Jira didn't let this account register a webhook. A Jira admin's token can."
          : `Jira didn't register the webhook: ${error.message}`;
      return { id: null, filter, problem };
    }
  }

  async function verify(
    context: IssueSourceContext,
    headers: Readonly<Record<string, string>>,
    body: Uint8Array,
  ): Promise<IssueWebhookResult | null> {
    const signature = headers[JIRA_SIGNATURE_HEADER];
    if (!signature) return { verified: false, reason: "missing_signature" };
    const secret = await context.state.secret(SECRET);
    if (!secret) return { verified: false, reason: "missing_secret" };
    // Why: `method=signature`; only sha256 is accepted, so a downgrade is refused.
    const [method, given] = signature.split("=", 2);
    if (method !== "sha256" || !given) return { verified: false, reason: "bad_signature" };
    const expected = Buffer.from(createHmac("sha256", secret).update(body).digest("hex"));
    const actual = Buffer.from(given.toLowerCase());
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
      return { verified: false, reason: "bad_signature" };
    return null;
  }

  return {
    definition: jiraIssueSourceDefinition,
    site(config) {
      const site = object(config)?.site;
      return typeof site === "string" ? jiraSiteHost(site) : null;
    },
    label: "Jira",
    pollIntervalMs: POLL_INTERVAL_MS,

    identify: {
      ready: (context) => signInClientOf(context) !== null,
      async start(context, request) {
        return { kind: "redirect", url: jiraSignInUrl(signInClient(context).clientId, request) };
      },
      async callback(context, { query, callbackUrl }) {
        const code = query["code"];
        if (query["error"] !== undefined || !code || code.length > 4096)
          throw new Error("Jira sign-in was not completed.");
        const id = await jiraSignedInAccount(
          signInClient(context),
          { code, callbackUrl },
          {
            timeoutMs: options.timeoutMs ?? 15_000,
            ...(options.fetch ? { fetch: options.fetch } : {}),
          },
        );
        // Security: The account must belong to the connected site, not only to Atlassian.
        const user = object(
          await clientOf(settingsOf(context), context).request("/rest/api/3/user", {
            query: { accountId: id },
            missingIsNull: true,
          }),
        );
        if (personOf(user)?.id !== id || user?.active === false)
          throw new Error("Sign in as an active member of the connected Jira site.");
        return id;
      },
    },

    async start(context) {
      const settings = settingsOf(context);
      const client = clientOf(settings, context);
      const server = object(await client.request("/rest/api/3/serverInfo"));
      if (server?.deploymentType !== undefined && server.deploymentType !== "Cloud")
        throw new Error("Paws connects to Jira Cloud sites only.");
      const myself = object(await client.request("/rest/api/3/myself"));
      const actor = personOf(myself);
      if (actor === null) throw new Error("Jira did not say which account the token belongs to.");
      const account = { id: settings.host, name: text(server?.serverTitle) ?? settings.host };
      const webhook = await registerWebhook(client, context, settings);
      await context.state.set(WEBHOOK, webhook);
      await context.state.set(ACCOUNT, account);
      return { kind: "connected", account, actor };
    },

    async callback() {
      throw new Error(
        "Jira connects from its saved settings and has no sign-in to come back from.",
      );
    },

    async disconnect(context) {
      const webhook = storedWebhook(await context.state.get(WEBHOOK));
      if (webhook?.id) {
        const settings = jiraSettings(context.config);
        if (typeof settings !== "string")
          await removeWebhook(clientOf(settings, context), webhook.id);
      }
    },

    provider(context): IssueProvider {
      const { instance } = context.install;
      const settings = () => settingsOf(context);
      const client = () => clientOf(settings(), context);
      const browse = (host: string, key: string) =>
        `https://${host}/browse/${encodeURIComponent(key)}`;

      function eventsOf(payload: Record<string, unknown>, receivedAtMs: number) {
        const current = settings();
        const kind = payload.webhookEvent;
        const issue = object(payload.issue);
        const externalId = idText(issue?.id);
        const key = text(issue?.key);
        if (externalId === null || !inProjects(key, current.projects)) return [];
        const occurredAtMs = timeOf(payload.timestamp) ?? receivedAtMs;
        const actor = personOf(payload.user);
        const base = { instance, externalId, key, actor, occurredAtMs };
        const fields = object(issue?.fields);
        if (kind === "jira:issue_deleted")
          return [
            {
              ...base,
              eventId: `deleted:${externalId}`,
              event: "issue_closed",
              outcome: "cancelled",
            } satisfies IssueProviderEvent,
          ];
        if (kind === "jira:issue_created") {
          if (
            !labelsOf(Array.isArray(fields?.labels) ? fields.labels.join(" ") : "").has(
              current.startLabel,
            )
          )
            return [];
          return [
            {
              ...base,
              eventId: `created:${externalId}`,
              event: "start_requested",
            } satisfies IssueProviderEvent,
          ];
        }
        if (kind !== "jira:issue_updated") return [];
        const changelog = object(payload.changelog);
        const changeId = idText(changelog?.id);
        if (changeId === null) return [];
        return changeEvents(base, {
          changeId,
          items: itemsOf(changelog?.items),
          status: object(fields?.status),
        });
      }

      function changeEvents(
        base: Omit<IssueProviderEvent, "eventId" | "event" | "outcome">,
        change: {
          changeId: string;
          items: readonly ChangeItem[];
          status: Record<string, unknown> | null;
        },
      ): IssueProviderEvent[] {
        const { changeId, items, status: statusField } = change;
        const current = settings();
        const events: IssueProviderEvent[] = [];
        if (addsLabel(items, current.startLabel))
          events.push({ ...base, eventId: `change:${changeId}:start`, event: "start_requested" });
        const statusChanged = items.some((item) => item.field?.toLowerCase() === "status");
        const category = text(object(statusField?.statusCategory)?.key);
        if (statusChanged && category === "done") {
          const name = text(statusField?.name)?.toLowerCase();
          const cancelled =
            current.statuses.cancelled !== undefined &&
            name === current.statuses.cancelled.toLowerCase();
          events.push({
            ...base,
            eventId: `change:${changeId}:closed`,
            event: "issue_closed",
            outcome: cancelled ? "cancelled" : "completed",
          });
        } else if (events.length === 0)
          events.push({ ...base, eventId: `change:${changeId}`, event: "issue_changed" });
        return events;
      }

      async function transitionTo(externalId: string, name: string) {
        const jira = client();
        const path = `/rest/api/3/issue/${encodeURIComponent(externalId)}`;
        const wanted = name.toLowerCase();
        const listed = object(await jira.request(`${path}/transitions`));
        const transitions = Array.isArray(listed?.transitions) ? listed.transitions : [];
        const match = transitions
          .map((entry) => object(entry))
          .find(
            (entry) =>
              text(object(entry?.to)?.name)?.toLowerCase() === wanted ||
              text(entry?.name)?.toLowerCase() === wanted,
          );
        const id = idText(match?.id);
        if (id !== null) {
          await jira.request(`${path}/transitions`, {
            method: "POST",
            body: { transition: { id } },
          });
          return;
        }
        const issue = object(await jira.request(path, { query: { fields: "status" } }));
        const now = text(object(object(issue?.fields)?.status)?.name)?.toLowerCase();
        if (now === wanted) return;
        throw new Error(`Jira has no transition to "${name}" from this issue's status.`);
      }

      return {
        ...jiraNewIssues({
          client,
          context,
          browse,
          allowed: (key) => inProjects(key, settings().projects),
        }),

        async webhook(request) {
          const refused = await verify(context, request.headers, request.body);
          if (refused) return refused;
          let payload: Record<string, unknown> | null;
          try {
            payload = object(JSON.parse(new TextDecoder().decode(request.body)));
          } catch {
            payload = null;
          }
          if (payload === null || typeof payload.webhookEvent !== "string")
            return { verified: false, reason: "bad_payload" };
          return {
            verified: true,
            deliveryId: request.headers[JIRA_DELIVERY_HEADER] ?? null,
            events: eventsOf(payload, request.receivedAtMs),
          };
        },

        async poll(cursor, requestOptions) {
          const current = settings();
          const now = context.now();
          const parsed = cursor === null ? NaN : Number(cursor);
          const since = Math.max(
            Number.isFinite(parsed) ? parsed : now - FIRST_POLL_LOOKBACK_MS,
            now - MAX_POLL_LOOKBACK_MS,
          );
          const until = now - POLL_LAG_MS;
          if (until <= since) return { events: [], cursor: String(since) };
          // Why: Relative minutes, so the search doesn't depend on the account's time zone.
          const minutes = Math.ceil((now - since) / 60_000) + 1;
          const jql = `${jiraFilter(current)} AND updated >= "-${minutes}m" ORDER BY updated ASC`;
          const events: IssueProviderEvent[] = [];
          let pageToken: string | null = null;
          for (let page = 0; page < MAX_POLL_PAGES; page++) {
            const body = object(
              await client().request("/rest/api/3/search/jql", {
                method: "POST",
                body: {
                  jql,
                  fields: ["labels", "status"],
                  expand: "changelog",
                  maxResults: 50,
                  ...(pageToken ? { nextPageToken: pageToken } : {}),
                },
                ...(requestOptions?.signal ? { signal: requestOptions.signal } : {}),
              }),
            );
            for (const entry of Array.isArray(body?.issues) ? body.issues : []) {
              const issue = object(entry);
              const externalId = idText(issue?.id);
              const key = text(issue?.key);
              if (externalId === null || !inProjects(key, current.projects)) continue;
              const found = object(issue?.changelog)?.histories;
              const histories = (Array.isArray(found) ? found : []).flatMap((value) => {
                const history = object(value);
                const changeId = idText(history?.id);
                const at = timeOf(history?.created);
                if (changeId === null || at === null) return [];
                return [{ changeId, at, author: history?.author, items: itemsOf(history?.items) }];
              });
              const moved = histories
                .filter(({ items }) => items.some((item) => item.field?.toLowerCase() === "status"))
                .reduce<number | null>((last, { at }) => Math.max(last ?? at, at), null);
              for (const { changeId, at, author, items } of histories)
                if (at >= since && at < until)
                  events.push(
                    ...changeEvents(
                      { instance, externalId, key, actor: personOf(author), occurredAtMs: at },
                      {
                        changeId,
                        items,
                        status: at === moved ? object(object(issue?.fields)?.status) : null,
                      },
                    ),
                  );
            }
            pageToken = text(body?.nextPageToken);
            if (pageToken === null) return { events, cursor: String(until) };
          }
          return { events, cursor: String(since) };
        },

        named(typed) {
          const page = browse(client().host, "");
          const key = typed.toLowerCase().startsWith(page) ? typed.slice(page.length) : typed;
          const found = /^[a-z][a-z0-9_]*-\d+(?=$|[/?#])/i.exec(key)?.[0].toUpperCase();
          return found && inProjects(found, settings().projects) ? found : null;
        },
        async load(externalId, requestOptions) {
          const jira = client();
          const issue = object(
            await jira.request(`/rest/api/3/issue/${encodeURIComponent(externalId)}`, {
              query: { fields: "summary,description,labels,project" },
              missingIsNull: true,
              ...(requestOptions?.signal ? { signal: requestOptions.signal } : {}),
            }),
          );
          const id = idText(issue?.id);
          const key = text(issue?.key);
          if (issue === null || id === null || key === null) return null;
          const fields = object(issue.fields);
          const project = object(fields?.project);
          const projectId = idText(project?.id);
          return {
            externalId: id,
            key,
            title: text(fields?.summary) ?? key,
            description: adfToText(fields?.description),
            url: browse(jira.host, key),
            ...(projectId === null
              ? {}
              : { project: { id: projectId, name: text(project?.name) } }),
            ...(Array.isArray(fields?.labels)
              ? { labels: fields.labels.flatMap((label) => text(label) ?? []) }
              : {}),
          };
        },

        async accepts(issue) {
          const { projects, startLabel } = settings();
          return inProjects(issue.key, projects) && (issue.labels ?? []).includes(startLabel);
        },

        recheckBlockers: true,

        async dependencies(externalId, requestOptions) {
          const issue = object(
            await client().request(`/rest/api/3/issue/${encodeURIComponent(externalId)}`, {
              query: { fields: "issuelinks" },
              missingIsNull: true,
              ...(requestOptions?.signal ? { signal: requestOptions.signal } : {}),
            }),
          );
          const links = object(issue?.fields)?.issuelinks;
          return (Array.isArray(links) ? links : []).flatMap((entry) => {
            const link = object(entry);
            const blocker = object(link?.inwardIssue);
            const id = idText(blocker?.id);
            if (id === null || text(object(link?.type)?.name)?.toLowerCase() !== "blocks")
              return [];
            const state = object(object(blocker?.fields)?.status);
            return text(object(state?.statusCategory)?.key) === "done" ? [] : [id];
          });
        },

        async resolveActor(actor, requestOptions) {
          const user = object(
            await client().request("/rest/api/3/user", {
              query: { accountId: actor.id },
              missingIsNull: true,
              ...(requestOptions?.signal ? { signal: requestOptions.signal } : {}),
            }),
          );
          if (user === null || personOf(user)?.id !== actor.id || user.active === false)
            return null;
          return {
            id: actor.id,
            name: text(user.displayName),
            // Invariant: Hidden unless the person shares it; core then needs a linked identity.
            email: text(user.emailAddress),
          };
        },

        async setStatus(externalId, wanted) {
          const name = settings().statuses[wanted];
          if (name === undefined) return;
          await transitionTo(externalId, name);
        },

        async postSessionLink(externalId, link) {
          const jira = client();
          const comments = `/rest/api/3/issue/${encodeURIComponent(externalId)}/comment`;
          const body = adfParagraph("Paws: ", link);
          const key = `comment:${externalId}:${createHash("sha256").update(link.url).digest("hex").slice(0, 32)}`;
          const saved = text(await context.state.get(key));
          if (saved !== null) {
            const updated = await jira.request(`${comments}/${encodeURIComponent(saved)}`, {
              method: "PUT",
              body: { body },
              missingIsNull: true,
            });
            if (updated !== null) return;
          }
          const created = object(await jira.request(comments, { method: "POST", body: { body } }));
          const id = idText(created?.id);
          if (id !== null) await context.state.set(key, id);
        },

        async linkPullRequest(externalId, pull) {
          await client().request(`/rest/api/3/issue/${encodeURIComponent(externalId)}/remotelink`, {
            method: "POST",
            body: {
              globalId: `paws-pull=${pull.url}`,
              application: { type: "paws.pull-request", name: "Paws" },
              relationship: "pull request",
              object: {
                url: pull.url,
                title: `${pull.repository} #${pull.number}`,
                summary: `Pull request, ${pull.state}`,
                status: { resolved: pull.state !== "open" },
              },
            },
          });
        },

        closingKeyword(issue) {
          return `Fixes ${issue.key}`;
        },

        async connection() {
          if ((await context.state.get(ACCOUNT)) === null)
            return { connected: false, reason: "Jira is not connected." };
          const current = jiraSettings(context.config);
          if (typeof current === "string") return { connected: false, reason: current };
          return { connected: true };
        },

        async health(): Promise<IssueProviderHealthRow[]> {
          const rows: IssueProviderHealthRow[] = [];
          try {
            await client().request("/rest/api/3/myself");
            rows.push({ id: `${instance}.connection`, label: "Jira connection", ok: true });
          } catch (error) {
            rows.push({
              id: `${instance}.connection`,
              label: "Jira connection",
              ok: false,
              detail: error instanceof Error ? error.message : "Jira could not be reached.",
            });
          }
          const webhook = storedWebhook(await context.state.get(WEBHOOK));
          const current = jiraSettings(context.config);
          const filter = typeof current === "string" ? null : jiraFilter(current);
          const catchUp = "Paws looks for new start labels every 2 minutes instead.";
          rows.push(
            webhook?.id
              ? webhook.filter === filter
                ? { id: `${instance}.webhook`, label: "Jira webhook", ok: true }
                : {
                    id: `${instance}.webhook`,
                    label: "Jira webhook",
                    ok: false,
                    detail:
                      "The start label or projects changed since Jira was connected. Reconnect Jira to update its webhook.",
                  }
              : {
                  id: `${instance}.webhook`,
                  label: "Jira webhook",
                  ok: false,
                  detail: `${webhook?.problem ?? "Jira has no webhook for Paws."} ${catchUp}`,
                },
          );
          return rows;
        },
      };
    },
  };
}
