import { checkNewWorkIssue } from "./source-new-work";
import {
  createJiraIssueSource,
  jiraIssueSourceDefinition,
  type JiraIssueSourceOptions,
  JIRA_DELIVERY_HEADER,
  JIRA_SIGNATURE_HEADER,
} from "./plugin-sources";
import { checkSourceFollowUps, sourceCases } from "./source-follow-ups";
import { checkSourceFreshStart, pressStartFresh, setState } from "./source-fresh-start";
import { createHmac } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { refreshWorkFromIssue, startWorkFromIssue } from "../src/work-start";
import { getWorkItem, listItemBlockerNodesSteps } from "../src/db";
import type { Db, IssueSourceUpdate, OutboxDeliveryContext, OutboxRow, Q } from "../src/db";
import { type IssueIntake, type IssueStartRequest } from "../src/issue-intake";
import { runPluginCli } from "../src/plugin-packages";
import {
  createPluginRegistry,
  runIssueProviderContract,
  type IssueProviderContractCheck,
  type IssueSource,
  type IssueWebhookRequest,
} from "../src/plugins";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { issueAsker, issueClock, seedWork, sendTwice } from "./plugin-issue-fixture";
import { savePastSiteCheck } from "./trackers";
import { wireSourceHost, type TestSourceHost } from "./wire-sources";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const HOST = "acme.atlassian.net";
const INSTANCE = "jira";
const WEBHOOK_URL = `https://paws.example.test/webhooks/issues/${INSTANCE}`;
const CALLBACK = "https://paws.example.test/api/settings/issue-sources/jira/callback";
const TOKEN = "fixture-only-token";
const AUTH = `Basic ${Buffer.from(`bot@acme.test:${TOKEN}`).toString("base64")}`;

type Status = { id: string; name: string; category: "new" | "indeterminate" | "done" };
const STATUSES: Status[] = [
  { id: "1", name: "To Do", category: "new" },
  { id: "3", name: "In Progress", category: "indeterminate" },
  { id: "4", name: "In Review", category: "indeterminate" },
  { id: "5", name: "Done", category: "done" },
  { id: "6", name: "Won't Do", category: "done" },
];

type FakeIssue = {
  id: string;
  key: string;
  summary: string;
  description: unknown;
  labels: string[];
  status: Status;
  blockedBy: string[];
  blocks: string[];
  histories: {
    id: string;
    created: string;
    author: Record<string, unknown>;
    items: Record<string, unknown>[];
  }[];
};

type NewIssue = {
  id: string;
  key: string;
  creator: string;
  created: number;
  fields: Record<string, unknown>;
  properties: { key: string; value: unknown }[];
};
const TASK = { id: "31", name: "Task", subtask: false };
const SUBTASK = { id: "32", name: "Sub-task", subtask: true };
const PROJECT = { id: "20001", key: "PAS", name: "Widgets" };
const field = (fieldId: string, name: string, required = false, hasDefaultValue = false) => ({
  ...{ fieldId, name, required, hasDefaultValue },
});

type JiraCall = { method: string; path: string; body?: unknown };

/* Invariant: Jira Cloud in memory: the REST paths the plugin uses, answered from these maps. Every request must go to the one site, with Basic auth and redirects refused. */
function fakeJira() {
  const issues = new Map<string, FakeIssue>();
  const users = new Map<string, Record<string, unknown>>();
  const comments = new Map<string, { issue: string; body: unknown }>();
  const remoteLinks = new Map<string, { issue: string; body: Record<string, unknown> }>();
  const webhooks = new Map<string, Record<string, unknown>>();
  const calls: JiraCall[] = [];
  /* Why: What Jira does with new issues. `lose` breaks a request before Jira has it or its answer after. */
  const newIssues = {
    type: TASK,
    types: [SUBTASK, TASK],
    project: true,
    screen: [
      field("summary", "Summary", true),
      field("description", "Description"),
      field("reporter", "Reporter", true),
      field("priority", "Priority", true, true),
      field("assignee", "Assignee"),
    ],
    made: [] as NewIssue[],
    lose: null as "before" | "after" | null,
    status: 201,
    shows: () => true,
  };
  let sequence = 100;
  let webhookAllowed = true;
  let authorized = true;
  const jira = {
    issues,
    users,
    comments,
    remoteLinks,
    webhooks,
    calls,
    newIssues,
    denyWebhooks() {
      webhookAllowed = false;
    },
    revoke() {
      authorized = false;
    },
    addIssue(issue: Partial<FakeIssue> & { id: string; key: string; summary: string }) {
      issues.set(issue.id, {
        description: null,
        labels: [],
        status: STATUSES[0]!,
        histories: [],
        blockedBy: [],
        blocks: [],
        ...issue,
      });
    },
    /* Security: The secret Jira signs deliveries to Paws with. */
    secret(url = WEBHOOK_URL): string {
      const hook = [...webhooks.values()].find((entry) => entry.url === url);
      if (typeof hook?.secret !== "string") throw new Error("No webhook is registered for Paws.");
      return hook.secret;
    },
    async fetch(url: string, init: RequestInit): Promise<Response> {
      const parsed = new URL(url);
      if (url === "https://auth.atlassian.com/oauth/token") {
        const { code, ...rest } = JSON.parse(init.body as string);
        expect(rest).toEqual({
          grant_type: "authorization_code",
          client_id: "client",
          client_secret: "client-secret",
          redirect_uri: CALLBACK,
        });
        return Response.json({ access_token: `member:${code}` });
      }
      if (url === "https://api.atlassian.com/me")
        return Response.json({
          account_type: "atlassian",
          account_id: new Headers(init.headers).get("authorization")?.replace("Bearer member:", ""),
        });
      expect(parsed.origin).toBe(`https://${HOST}`);
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe(AUTH);
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      const path = parsed.pathname;
      calls.push({ method, path, ...(body === undefined ? {} : { body }) });
      if (!authorized) return new Response("", { status: 401 });
      const statusOf = ({ status }: FakeIssue) => ({
        id: status.id,
        name: status.name,
        statusCategory: { key: status.category },
      });
      const link = (side: string, id: string) => {
        const other = issues.get(id)!;
        return {
          type: { name: "Blocks", inward: "is blocked by", outward: "blocks" },
          [side]: { id, key: other.key, fields: { status: statusOf(other) } },
        };
      };
      const meta = path.match(/^\/rest\/api\/3\/issue\/createmeta\/20001\/issuetypes(\/31)?$/);
      if (meta) {
        const start = Number(parsed.searchParams.get("startAt") ?? 0);
        const { screen, types } = newIssues;
        // Why: Jira may give fewer rows than Paws asked for, so each answer here has three.
        return Response.json(
          meta[1]
            ? { startAt: start, total: screen.length, fields: screen.slice(start, start + 3) }
            : { startAt: 0, total: types.length, issueTypes: types },
        );
      }
      if (path === "/rest/api/3/project/search") {
        const start = Number(parsed.searchParams.get("startAt"));
        const projects = [{ id: "20002", key: "OPS", name: "Operations" }, PROJECT];
        // Why: One project a page, so the next page counts.
        const values = projects.slice(start, start + 1).map((project) => ({
          ...project,
          issueTypes: newIssues.types,
        }));
        return Response.json({ startAt: start, isLast: start + 1 >= projects.length, values });
      }
      if (path === "/rest/api/3/project/20001" && newIssues.project) return Response.json(PROJECT);
      if (path === "/rest/api/3/issue" && method === "POST") {
        if (newIssues.lose === "before") throw new TypeError("socket closed");
        if (newIssues.status !== 201) return new Response("", { status: newIssues.status });
        const id = String(++sequence);
        const made = { id, key: `PAS-${id}`, creator: "bot-account", created: NOW, ...body };
        newIssues.made.unshift(made);
        jira.addIssue({ ...body.fields, id, key: made.key });
        if (newIssues.lose === "after") throw new TypeError("socket closed");
        return Response.json({ id, key: made.key }, { status: 201 });
      }
      const issueOf = (id: string) =>
        issues.get(id) ?? [...issues.values()].find((i) => i.key === id);

      if (path === "/rest/api/3/serverInfo")
        return Response.json({
          baseUrl: `https://${HOST}`,
          serverTitle: "Acme Jira",
          deploymentType: "Cloud",
        });
      if (path === "/rest/api/3/myself")
        return Response.json({
          accountId: "bot-account",
          accountType: "atlassian",
          displayName: "Paws bot",
          active: true,
        });
      if (path === "/rest/api/3/user") {
        const user = users.get(parsed.searchParams.get("accountId") ?? "");
        return user ? Response.json(user) : new Response("", { status: 404 });
      }
      if (path === "/rest/webhooks/1.0/webhook") {
        if (!webhookAllowed) return new Response("", { status: 403 });
        if (method === "GET") return Response.json([...webhooks.values()]);
        const id = String(++sequence);
        const hook = { ...body, self: `https://${HOST}/rest/webhooks/1.0/webhook/${id}` };
        webhooks.set(id, hook);
        const { secret: _secret, ...shown } = hook;
        return Response.json({ ...shown, enabled: true, isSigned: true });
      }
      const hook = path.match(/^\/rest\/webhooks\/1\.0\/webhook\/(\d+)$/);
      if (hook && method === "DELETE")
        return webhooks.delete(hook[1]!)
          ? new Response(null, { status: 204 })
          : new Response("", { status: 404 });
      if (path === "/rest/api/3/search/jql" && method === "POST") {
        const jql = String(body.jql);
        const own = jql.match(/^creator = currentUser\(\) AND created >= "-(\d+)m" ORDER BY/);
        if (own) {
          const start = Number(body.nextPageToken ?? 0);
          const end = start + Number(body.maxResults);
          const rows = newIssues.made.filter(
            (issue) =>
              issue.creator === "bot-account" && issue.created >= NOW - Number(own[1]) * 60_000,
          );
          return Response.json({
            ...(end < rows.length ? { nextPageToken: String(end) } : {}),
            issues: (newIssues.shows() ? rows : []).slice(start, end).map((issue) => ({
              id: issue.id,
              key: issue.key,
              fields: { project: PROJECT },
              properties: Object.fromEntries(
                issue.properties
                  .filter((entry) => body.properties.includes(entry.key))
                  .map((entry) => [entry.key, entry.value]),
              ),
            })),
          });
        }
        const label = jql.match(/labels = "([^"]+)"/)?.[1];
        const found = [...issues.values()].filter(
          (issue) => !label || issue.labels.includes(label),
        );
        return Response.json({
          isLast: true,
          issues: found.map((issue) => ({
            id: issue.id,
            key: issue.key,
            fields: { labels: issue.labels, status: statusOf(issue) },
            changelog: { histories: issue.histories },
          })),
        });
      }
      const match = path.match(/^\/rest\/api\/3\/issue\/([^/]+)(?:\/(.+))?$/);
      if (match) {
        const issue = issueOf(decodeURIComponent(match[1]!));
        if (!issue) return new Response("", { status: 404 });
        const rest = match[2];
        if (rest === undefined)
          return Response.json({
            id: issue.id,
            key: issue.key,
            fields: {
              summary: issue.summary,
              description: issue.description,
              status: statusOf(issue),
              issuelinks: [
                ...issue.blockedBy.map((id) => link("inwardIssue", id)),
                ...issue.blocks.map((id) => link("outwardIssue", id)),
                { ...link("inwardIssue", issue.id), type: { name: "Relates" } },
              ],
              labels: issue.labels,
              project: PROJECT,
              issuetype: newIssues.type,
            },
          });
        if (rest === "transitions" && method === "GET")
          return Response.json({
            transitions: STATUSES.filter((s) => s.id !== issue.status.id).map((s) => ({
              id: `t${s.id}`,
              name: `Move to ${s.name}`,
              to: { id: s.id, name: s.name, statusCategory: { key: s.category } },
            })),
          });
        if (rest === "transitions" && method === "POST") {
          const to = STATUSES.find((s) => `t${s.id}` === body.transition.id);
          if (!to) return new Response("", { status: 400 });
          issue.status = to;
          return new Response(null, { status: 204 });
        }
        if (rest === "comment" && method === "POST") {
          const id = String(++sequence);
          comments.set(id, { issue: issue.id, body: body.body });
          return Response.json({ id }, { status: 201 });
        }
        const comment = rest.match(/^comment\/(\d+)$/);
        if (comment && method === "PUT") {
          if (!comments.has(comment[1]!)) return new Response("", { status: 404 });
          comments.set(comment[1]!, { issue: issue.id, body: body.body });
          return Response.json({ id: comment[1] });
        }
        if (rest === "remotelink" && method === "POST") {
          const created = !remoteLinks.has(body.globalId);
          remoteLinks.set(body.globalId, { issue: issue.id, body });
          return Response.json({ id: 1 }, { status: created ? 201 : 200 });
        }
      }
      return new Response("", { status: 404 });
    },
  };
  return jira;
}

type FakeJira = ReturnType<typeof fakeJira>;

function delivery(
  secret: string,
  payload: unknown,
  identifier = "delivery-1",
): IssueWebhookRequest & { request: Request } {
  const body = JSON.stringify(payload);
  const headers = {
    "content-type": "application/json",
    [JIRA_SIGNATURE_HEADER]: `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    [JIRA_DELIVERY_HEADER]: identifier,
  };
  return {
    headers,
    body: new TextEncoder().encode(body),
    receivedAtMs: NOW,
    request: new Request(WEBHOOK_URL, { method: "POST", headers, body }),
  };
}

function labelAdded(
  issue: { id: string; key: string },
  options: { user?: Record<string, unknown>; changeId?: number; label?: string } = {},
) {
  return {
    timestamp: NOW - 1_000,
    webhookEvent: "jira:issue_updated",
    issue_event_type_name: "issue_generic",
    user: options.user ?? { accountId: "sam-account", accountType: "atlassian" },
    issue: { id: issue.id, key: issue.key, fields: { labels: [options.label ?? "paws"] } },
    changelog: {
      id: options.changeId ?? 10124,
      items: [
        {
          field: "labels",
          fieldtype: "jira",
          from: null,
          fromString: "backend",
          to: null,
          toString: `backend ${options.label ?? "paws"}`,
        },
      ],
    },
  };
}

const SETTINGS = {
  site: "acme",
  email: "bot@acme.test",
  apiToken: TOKEN,
  startLabel: "paws",
  projects: "PAS",
  statusStarted: "In Progress",
  statusInReview: "In Review",
  statusDone: "Done",
  statusCancelled: "Won't Do",
};

const secrets = {
  seal: (name: string, value: string) => `sealed:${JSON.stringify([name, value])}`,
  open(name: string, text: string) {
    const [sealedFor, value] = JSON.parse(text.slice("sealed:".length)) as [string, string];
    if (sealedFor !== name) throw new Error("sealed for another name");
    return value;
  },
};

let store: { db: Db; close(): Promise<void> };
let intakes: IssueIntake[];
let createSource: (options: JiraIssueSourceOptions) => IssueSource = createJiraIssueSource;

beforeEach(async () => {
  store = await tempStore();
  intakes = [];
  await seed(store.db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "workspace", linearOrganizationId: null, name: "Acme", createdAt: 1 }),
  );
  await store.db.transaction(member("admin", "admin@acme.test"));
  await store.db.transaction(member("sam", "sam@acme.test"));
});

afterEach(async () => {
  for (const intake of intakes) await intake.stop();
  await store.close();
});

function member(userId: string, email: string) {
  return function* (q: Q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: userId, githubId: userId === "admin" ? 1 : 2, name: userId, email }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "workspace",
        userId,
        role: userId === "admin" ? "admin" : "member",
        source: "manual",
        active: 1,
        checkedAt: NOW,
        revokedAt: null,
      }),
    );
  };
}

async function boot(jira: FakeJira, publicUrl: string | null = "https://paws.example.test") {
  const starts: IssueStartRequest[] = [];
  const { intake, host, deliverIssueUpdate } = await wireSourceHost(store.db, {
    issueSources: [createSource({ fetch: (url, init) => jira.fetch(url, init) })],
    handlers: {
      async start(request) {
        starts.push(request);
        return { kind: "started" };
      },
    },
    secrets,
    publicUrl,
    now: () => NOW,
  });
  intakes.push(intake);
  return { intake, host, starts, deliverIssueUpdate };
}

async function connect(host: TestSourceHost, settings: Record<string, unknown> = SETTINGS) {
  expect(await host.saveSettings("workspace", "jira", settings)).toMatchObject({ ok: true });
  expect(
    await host.connect("workspace", "jira", { userId: "admin", callbackUrl: CALLBACK }),
  ).toEqual({ ok: true, kind: "connected" });
}

async function connectLinked(host: TestSourceHost, settings: Record<string, unknown> = SETTINGS) {
  await connect(host, {
    ...settings,
    signInClientId: "client",
    signInClientSecret: "client-secret",
  });
  const args = ["workspace", "sam", "jira", CALLBACK] as const;
  const url = await host.identity(...args, "link");
  if (typeof url !== "string") throw new Error("Expected a Jira authorization URL");
  const state = new URL(url).searchParams.get("state")!;
  expect(await host.identity(...args, new URLSearchParams({ state, code: "sam-account" }))).toBe(
    true,
  );
}

function seedIssues(jira: FakeJira) {
  jira.addIssue({
    id: "10001",
    key: "PAS-7",
    summary: "Add widgets",
    labels: ["backend", "paws"],
    description: {
      version: 1,
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Widgets need a shelf." }] },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [{ type: "paragraph", content: [{ type: "text", text: "Blue ones" }] }],
            },
          ],
        },
      ],
    },
    histories: [
      {
        id: "20001",
        created: new Date(NOW - 10 * 60_000).toISOString(),
        author: { accountId: "sam-account", accountType: "atlassian" },
        items: [{ field: "labels", fromString: "backend", toString: "backend paws" }],
      },
    ],
  });
  jira.users.set("sam-account", {
    accountId: "sam-account",
    accountType: "atlassian",
    displayName: "Sam",
    emailAddress: "sam@acme.test",
    active: true,
  });
}

function expectAllOk(checks: readonly IssueProviderContractCheck[]) {
  const failing = checks
    .filter((check) => !check.ok)
    .map((check) => `${check.name}: ${check.detail ?? "failed"}`);
  expect(failing).toEqual([]);
  expect(checks.length).toBeGreaterThan(0);
}

/* Why: The package's build, checked and started the way Paws does it. */
async function packagedSource(folder: string) {
  const output: string[] = [];
  const source = join(import.meta.dir, "../packages/plugin-jira");
  expect(await runPluginCli(["build", source], (text) => void output.push(text))).toBe(0);
  expect(await runPluginCli(["check", source], (text) => void output.push(text))).toBe(0);
  const copy = join(folder, "plugin.js");
  copyFileSync(join(source, "dist/plugin.js"), copy);
  const module: { default: (host: object, options: JiraIssueSourceOptions) => IssueSource } =
    await import(pathToFileURL(copy).href);
  return (options: JiraIssueSourceOptions) => module.default({ apiVersion: 1 }, options);
}

const folder = mkdtempSync(join(tmpdir(), "paws-plugin-jira-"));
let fromPackage: Awaited<ReturnType<typeof packagedSource>>;
const packaged = (options: JiraIssueSourceOptions) => fromPackage(options);
beforeAll(async () => {
  fromPackage = await packagedSource(folder);
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

test("a connection made by the copy that shipped with Paws waits, then continues with the installed package", async () => {
  const jira = fakeJira();
  seedIssues(jira);
  createSource = createJiraIssueSource;
  const before = await boot(jira);
  await connectLinked(before.host);
  await before.intake.stop();
  const calls = jira.webhooks.size;

  const installed = packaged({ fetch: (url, init) => jira.fetch(url, init) });
  const starts: IssueStartRequest[] = [];
  const { intake, host } = await wireSourceHost(store.db, {
    installedIssueSources: [installed],
    handlers: {
      async start(request) {
        starts.push(request);
        return { kind: "started" };
      },
    },
    secrets,
    publicUrl: "https://paws.example.test",
    now: () => NOW,
  });
  intakes.push(intake);
  await host.start();
  expect(await host.list("workspace")).toEqual([
    expect.objectContaining({ state: "connected", account: { id: HOST, name: "Acme Jira" } }),
  ]);
  const { request } = delivery(jira.secret(), labelAdded({ id: "10001", key: "PAS-7" }));
  expect((await intake.handleWebhook(INSTANCE, request)).status).toBe(200);
  await intake.drain();
  expect(starts).toHaveLength(1);
  expect(jira.webhooks.size).toBe(calls);
});

describe.each([
  ["the Jira source", createJiraIssueSource],
  ["the Jira package", packaged],
] as const)("%s", (_name, create) => {
  beforeEach(() => {
    createSource = create;
  });

  test("its definition registers and its settings schema compiles", () => {
    const registry = createPluginRegistry([{ definition: jiraIssueSourceDefinition }]);
    expect(registry.resolveInstalled("issue-provider", "jira")?.name).toBe("jira");
  });

  test("issue contract / jira, including connection and signed webhook registration", async () => {
    const jira = fakeJira();
    seedIssues(jira);
    const { intake, host } = await boot(jira);
    await connect(host);
    expect((await host.list("workspace"))[0]).toMatchObject({
      state: "connected",
      account: { id: HOST, name: "Acme Jira" },
    });
    expect(await host.addresses("workspace", "jira", "https://paws.example.test")).toEqual({
      "callback-url": CALLBACK,
      "webhook-url": WEBHOOK_URL,
    });
    const [hook] = [...jira.webhooks.values()];
    expect(hook).toMatchObject({
      url: WEBHOOK_URL,
      events: ["jira:issue_created", "jira:issue_updated", "jira:issue_deleted"],
      filters: { "issue-related-events-section": 'project in ("PAS") AND labels = "paws"' },
    });
    expect(typeof hook?.secret).toBe("string");

    const provider = intake.provider(INSTANCE)!;
    const issue = { id: "10001", key: "PAS-7" };
    expect(await provider.load("10001")).toMatchObject({
      project: { id: "20001", name: "Widgets" },
      labels: jira.issues.get("10001")!.labels,
    });
    const payload = labelAdded(issue);
    expectAllOk(
      await runIssueProviderContract({
        provider,
        instance: INSTANCE,
        issue: { externalId: "10001", key: "PAS-7" },
        missingExternalId: "99999",
        actor: { id: "sam-account" },
        signedWebhook: () => delivery(jira.secret(), payload),
        tamperedWebhook: () => {
          const signed = delivery(jira.secret(), payload);
          const body = new TextDecoder().decode(signed.body).replace("}", ',"tampered":true}');
          return { ...signed, body: new TextEncoder().encode(body) };
        },
        async readStatus(externalId) {
          const name = jira.issues.get(externalId)?.status.name;
          const map: Record<string, "started" | "in_review" | "done" | "cancelled"> = {
            "In Progress": "started",
            "In Review": "in_review",
            Done: "done",
            "Won't Do": "cancelled",
          };
          return name === undefined ? null : (map[name] ?? null);
        },
      }),
    );
    expect(jira.comments.size).toBe(1);
    expect([...jira.remoteLinks.values()].map((link) => link.body.object)).toEqual([
      {
        url: "https://code.example.test/example/widgets/pull/1",
        title: "example/widgets #1",
        summary: "Pull request, merged",
        status: { resolved: true },
      },
    ]);
  });

  async function pluginIssues() {
    const jira = fakeJira();
    seedIssues(jira);
    const { intake, host, starts } = await boot(jira);
    await connect(host);
    await seedWork(store.db, INSTANCE, "10001");
    const clock = issueClock(NOW);
    const ask = issueAsker(store.db, clock, () => intake.provider(INSTANCE));
    const page = () => host.status("workspace", "jira");
    return { jira, intake, starts, clock, ask, page, news: jira.newIssues };
  }

  test("a plugin's issue lands in the original one's project, links back and notifies nobody", async () => {
    const { ask, news, jira, intake, starts } = await pluginIssues();
    const answer = await ask({ title: "Tell @sam", body: "Ask @sam.\nThen\n\ngo on." });
    const [made] = news.made;
    expect(answer).toEqual({
      ...{ kind: "created", key: made!.key, url: `https://${HOST}/browse/${made!.key}` },
    });
    const link = (text: string, href: string) => ({
      ...{ type: "text", text, marks: [{ type: "link", attrs: { href } }] },
    });
    const said = (text: string) => ({ type: "text", text });
    expect(made).toMatchObject({
      fields: {
        project: { id: "20001" },
        issuetype: { id: "31" },
        summary: "Tell @\u200bsam",
        description: {
          version: 1,
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [said("Ask @\u200bsam."), { type: "hardBreak" }, said("Then")],
            },
            { type: "paragraph", content: [said("go on.")] },
            {
              type: "paragraph",
              content: [
                link("From PAS-7", `https://${HOST}/browse/PAS-7`),
                said(" · "),
                link("Work in Paws", "https://paws.example.test/issues/work"),
              ],
            },
          ],
        },
        assignee: null,
      },
      properties: [{ key: "paws-id", value: { id: expect.any(String) } }],
    });
    expect(Object.keys(made!.fields)).not.toContain("labels");

    const issue = { id: made!.id, key: made!.key, fields: { labels: [] } };
    const created = { webhookEvent: "jira:issue_created", timestamp: NOW, issue };
    const { request } = delivery(jira.secret(), created, "delivery-new");
    expect((await intake.handleWebhook(INSTANCE, request)).status).toBe(200);
    await intake.drain();
    expect(starts).toEqual([]);
  });

  test("a new issue goes to the chosen project and type, has no label and nobody assigned, and is made once", async () => {
    const jira = fakeJira();
    const { host, intake } = await boot(jira);
    await connect(host);
    const provider = intake.provider(INSTANCE)!;
    const { newIssues } = jira;
    const first = await provider.places!(null);
    expect(first).toEqual({ items: [], next: "1" });
    const { items, next } = await provider.places!(first.next);
    expect([items, next]).toEqual([[{ id: "20001:31", name: "PAS · Task · Widgets" }], null]);

    const made = await sendTwice(provider, "20001:31", issueClock(NOW), {
      lose: () => (newIssues.lose = "after"),
      keep: () => (newIssues.lose = null),
      count: () => newIssues.made.length,
    });
    const { id, key, fields } = newIssues.made[0]!;
    expect(made as object).toEqual({
      ...{ kind: "created", externalId: id, key, url: `https://${HOST}/browse/${key}` },
      project: { id: "20001", name: "Widgets" },
    });
    expect(fields).toMatchObject({
      ...{ project: { id: "20001" }, issuetype: { id: "31" }, assignee: null },
      summary: "Fix the shelf",
    });
    expect(fields).not.toHaveProperty("labels");
    expect(JSON.stringify(fields["description"])).not.toContain("From ");
  });

  test("work that begins in Paws gets its issue in the project, and starts from it", async () => {
    const jira = fakeJira();
    const { host, intake } = await boot(jira);
    await connect(host);
    const { newIssues } = jira;
    const provider = intake.provider(INSTANCE)!;
    const source = {
      instance: INSTANCE,
      definition: createSource({ fetch: async () => new Response() }).definition,
      provider,
    };
    const { key } = await checkNewWorkIssue(source, "20001:31", {
      at: NOW,
      lose: () => (newIssues.lose = "after"),
      count: () => newIssues.made.length,
    });
    expect(key).toBe(newIssues.made[0]!.key);
  });

  test("a place that is gone, not allowed or asks for more fields makes no issue", async () => {
    const jira = fakeJira();
    const { host, intake } = await boot(jira);
    await connect(host);
    const { newIssues } = jira;
    const createIn = (place: string) =>
      intake.provider(INSTANCE)!.create!({
        ...{ id: crypto.randomUUID(), place, title: "Fix the shelf", body: "", workUrl: null },
      });
    const refused = (text: string) => ({ kind: "refused", reason: expect.stringContaining(text) });
    expect(await createIn("20009:31")).toMatchObject(refused("project for new issues is gone"));
    for (const type of ["32", "33"])
      expect(await createIn(`20001:${type}`)).toMatchObject(refused("issue type for new issues"));
    newIssues.screen.push(field("customfield_1", "Cost center", true));
    expect(await createIn("20001:31")).toMatchObject(refused("Cost center"));
    newIssues.screen.pop();
    expect(await host.saveSettings("workspace", "jira", { ...SETTINGS, projects: "OPS" })).toEqual(
      expect.objectContaining({ ok: true }),
    );
    expect(await createIn("20001:31")).toMatchObject(refused("may not work in"));
    expect(newIssues.made).toEqual([]);
  });

  test("a subtask as the original gives an ordinary issue", async () => {
    const { ask, news } = await pluginIssues();
    news.type = SUBTASK;
    news.screen = news.screen.filter(({ fieldId }) => fieldId !== "assignee");
    expect(await ask({ body: "" })).toMatchObject({ kind: "created" });
    expect(news.made[0]!.fields).toMatchObject({ issuetype: { id: TASK.id } });
    expect(news.made[0]!.fields).not.toHaveProperty("assignee");
  });

  test("a lost answer from Jira finds the issue, also when it shows up late, and never makes a second one", async () => {
    const { ask, news, clock } = await pluginIssues();
    news.lose = "after";
    expect(await ask()).toMatchObject({ kind: "created", key: news.made[0]!.key });
    expect(clock.waits).toEqual([]);

    const visible = clock.at + 20_000;
    news.shows = () => clock.at >= visible;
    expect(await ask({ key: "late" })).toMatchObject({ kind: "created" });
    expect(clock.waits).toEqual([30_000]);

    news.lose = "before";
    expect(await ask({ key: "never" })).toMatchObject({ kind: "uncertain" });
    news.lose = null;
    expect(await ask({ key: "never" })).toMatchObject({ kind: "uncertain" });
    expect(news.made).toHaveLength(2);
  });

  test("only the connected account's issue counts, and more than 300 new ones leave the answer uncertain", async () => {
    const { ask, news } = await pluginIssues();
    news.lose = "after";
    const other = { id: "1", key: "PAS-1", creator: "bot-account", created: NOW, fields: {} };
    for (const [key, crowd, creator, kind] of [
      ["copied", 0, "sam-account", "uncertain"],
      ["crowd", 299, "bot-account", "created"],
      ["too-many", 300, "bot-account", "uncertain"],
    ] as const) {
      news.made = Array(crowd).fill({ ...other, properties: [] });
      // Why: The other issues are newer than this one.
      news.made.unshift = (made) => news.made.push({ ...made!, creator });
      expect(await ask({ key })).toMatchObject({ kind });
      expect(news.made).toHaveLength(crowd + 1);
    }
  });

  test("the tracker's page names the fields that Jira asks for, until an issue can be made", async () => {
    const { ask, news, page } = await pluginIssues();
    const screen = [...news.screen];
    news.screen.push(field("customfield_1", "Severity", true), field("components", "Team", true));
    const problem =
      "Jira asks for Severity, Team in a new Task of project PAS, and Paws can't fill that in.";
    const refused = { kind: "refused" as const, why: "unavailable" as const, reason: problem };
    expect(await ask()).toEqual(refused);
    expect((await page()).facts).toContainEqual({ name: "New issues", text: problem });
    expect(news.made).toEqual([]);
    news.screen = screen;
    expect(await ask()).toMatchObject({ kind: "created" });
    expect((await page()).facts.map(({ name }) => name)).toEqual(["Account"]);
  });

  test("a refusal or a rate limit from Jira keeps the request for the next ask", async () => {
    const { ask, news, jira } = await pluginIssues();
    const refused = { kind: "refused", why: "unavailable" };
    news.status = 429;
    expect(await ask()).toMatchObject({ ...refused, reason: "Jira asked Paws to slow down." });
    news.status = 400;
    expect(await ask()).toMatchObject({
      ...refused,
      reason: "Jira refused the new issue. Jira answered with status 400.",
    });
    news.status = 201;
    const original = jira.issues.get("10001")!;
    jira.issues.clear();
    expect(await ask()).toMatchObject({ ...refused, reason: expect.stringContaining("gone") });
    jira.issues.set("10001", original);
    expect(await ask()).toMatchObject({ kind: "created" });
    expect(news.made).toHaveLength(1);
  });

  test("a label a member adds starts work, then shows the session link, the status and the pull request", async () => {
    const jira = fakeJira();
    seedIssues(jira);
    const { intake, host, starts, deliverIssueUpdate } = await boot(jira);
    await connectLinked(host);
    const response = await intake.handleWebhook(
      INSTANCE,
      delivery(jira.secret(), labelAdded({ id: "10001", key: "PAS-7" })).request,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, events: 1, added: 1 });
    await intake.drain();

    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      instance: INSTANCE,
      owner: { workspaceId: "workspace", userId: "sam" },
      actor: { id: "sam-account", name: "Sam", email: "sam@acme.test" },
      brief: {
        externalId: "10001",
        key: "PAS-7",
        title: "Add widgets",
        description: "Widgets need a shelf.\n\n- Blue ones",
        url: `https://${HOST}/browse/PAS-7`,
      },
    });
    const send = (update: IssueSourceUpdate) =>
      deliverIssueUpdate(
        {
          attempts: 1,
          maxAttempts: 10,
          payload: { itemId: "item-1", instance: INSTANCE, externalId: "10001", update },
        } as OutboxRow,
        { signal: new AbortController().signal } as OutboxDeliveryContext,
      );
    await send({ kind: "session", title: "Add widgets" });
    await send({ kind: "status", status: "started" });
    const [comment] = [...jira.comments.values()];
    expect(JSON.stringify(comment?.body)).toContain(
      "https://paws.example.test/dashboard/issues/item-1",
    );
    expect(jira.issues.get("10001")?.status.name).toBe("In Progress");

    await send({
      kind: "pull_request",
      repository: "acme/widgets",
      number: 12,
      url: "https://github.com/acme/widgets/pull/12",
      state: "open",
    });
    expect(jira.remoteLinks.get("paws-pull=https://github.com/acme/widgets/pull/12")).toMatchObject(
      { issue: "10001", body: { object: { status: { resolved: false } } } },
    );
    expect(intake.provider(INSTANCE)!.closingKeyword({ externalId: "10001", key: "PAS-7" })).toBe(
      "Fixes PAS-7",
    );
  });

  test.each([...sourceCases])("keeps work in Paws for a %s", async (scenario) => {
    const jira = fakeJira();
    seedIssues(jira);
    const { intake, host, starts, deliverIssueUpdate } = await boot(jira);
    await connectLinked(host);
    const { request } = delivery(jira.secret(), labelAdded({ id: "10001", key: "PAS-7" }));
    expect((await intake.handleWebhook(INSTANCE, request)).status).toBe(200);
    await intake.drain();
    expect(await startWorkFromIssue(store.db, starts[0]!)).toEqual({ kind: "started" });
    await checkSourceFollowUps(store.db, scenario, deliverIssueUpdate);
    expect(
      jira.calls.filter((call) => call.method === "POST" && call.path === "/rest/api/3/issue"),
    ).toEqual([]);
    expect(jira.issues.size).toBe(1);
    expect(jira.issues.get("10001")?.status.name).toBe("In Progress");
  });

  test("Start fresh begins again on the issue while Paws still accepts it", async () => {
    const jira = fakeJira();
    seedIssues(jira);
    const { intake, host, starts } = await boot(jira);
    await connectLinked(host);
    const { request } = delivery(jira.secret(), labelAdded({ id: "10001", key: "PAS-7" }));
    expect((await intake.handleWebhook(INSTANCE, request)).status).toBe(200);
    await intake.drain();
    expect(await startWorkFromIssue(store.db, starts[0]!)).toEqual({ kind: "started" });
    const principal = { workspaceId: "workspace", userId: "admin" };
    const { freshIssue } = intake;
    const { db, fresh, press } = await checkSourceFreshStart(store.db, {
      ...{ name: "jira", label: "Jira" },
      ...{ principal, freshIssue },
    });
    expect(fresh.brief?.issue.description).toBe(
      "Widgets need a shelf.\n\n- Blue ones\n\nFollow-up instructions:\nSort them by colour too.",
    );

    const issue = jira.issues.get("10001")!;
    // Invariant: Before the work starts, a change to the issue brings its new text and keeps what the person asked for.
    issue.summary = "Add blue widgets";
    const reading = await freshIssue({
      ...{ instance: INSTANCE, issue: fresh.issue! },
      ...{ workspaceId: "workspace", repository: null },
    });
    if (reading.kind !== "ready") throw new Error(`Expected the issue, not ${reading.kind}.`);
    const { content } = reading;
    await refreshWorkFromIssue(db, {
      ...{ instance: INSTANCE, issue: content.issue },
      read: async () => content,
    });
    const changed = (await getWorkItem(db, fresh.id))!;
    expect(changed.title).toBe("Add blue widgets");
    expect(changed.brief?.issue.description).toContain("Sort them by colour too.");

    await setState(db, fresh.id, "cancelled");
    const gone = {
      status: 409,
      error:
        "The issue is gone from Jira, closed or no longer set up for Paws, so this work can't start fresh.",
    };
    issue.labels = ["backend"];
    expect(await press(fresh.id, "label")).toEqual(gone);
    issue.labels = ["backend", "paws"];
    jira.issues.delete("10001");
    expect(await press(fresh.id, "gone")).toEqual(gone);
    jira.issues.set("10001", issue);
    const { fetch } = jira;
    jira.fetch = async () => new Response("", { status: 503 });
    expect(await press(fresh.id, "down")).toEqual({
      status: 409,
      error: "Paws could not read the issue in Jira. Try Start fresh again.",
    });
    jira.fetch = fetch;
    expect(await press(fresh.id, "again")).toEqual({ status: 200, error: null });

    // Why: The plugin is gone, so only the name saved with the work is left.
    expect(
      await pressStartFresh(store.db, principal, undefined, {
        itemId: fresh.id,
        requestId: "removed",
      }),
    ).toEqual({
      status: 409,
      error: "Paws is not connected to Jira now, so this work can't start fresh.",
    });
  });

  test("an older connection with changed settings cannot silently reconnect to another site", async () => {
    const jira = fakeJira();
    const { host, intake } = await boot(jira);
    await connect(host);
    await host.stop();
    const { apiToken: _, ...values } = SETTINGS;
    await savePastSiteCheck(store.db, host, "workspace", "jira", { ...values, site: "other" });
    await host.start();
    expect(intake.provider(INSTANCE)).toBeUndefined();
    await host.disconnect("workspace", "jira");
    expect(
      await host.connect("workspace", "jira", { userId: "admin", callbackUrl: CALLBACK }),
    ).toMatchObject({ ok: false, reason: "invalid_settings" });
    await connect(host);
  });

  test("a Jira site stays bound while work or outgoing updates remain, including after disconnect", async () => {
    const first = fakeJira();
    const second = fakeJira();
    seedIssues(first);
    seedIssues(second);
    const sites = {
      ...first,
      fetch(url: string, init: RequestInit) {
        return new URL(url).hostname === "other.atlassian.net"
          ? second.fetch(url.replace("other.atlassian.net", HOST), init)
          : first.fetch(url, init);
      },
    };
    const { intake, host, starts, deliverIssueUpdate } = await boot(sites);
    await connectLinked(host);
    const oldProvider = intake.provider(INSTANCE)!;
    const label = labelAdded({ id: "10001", key: "PAS-7" });
    await intake.handleWebhook(INSTANCE, delivery(first.secret(), label).request);
    await intake.drain();
    const start = starts[0]!;
    expect(await startWorkFromIssue(store.db, start)).toEqual({ kind: "started" });
    const switchSite = () => host.saveSettings("workspace", "jira", { ...SETTINGS, site: "other" });
    const running = {
      ok: false,
      message: expect.stringContaining("acme.atlassian.net has 1 active work item"),
    };
    expect(await switchSite()).toMatchObject(running);
    await host.disconnect("workspace", "jira");
    expect(await switchSite()).toMatchObject(running);
    await store.db.run((q) => q.exec(q.orm.update(q.t.workItem).set({ state: "merged" })));
    expect(await switchSite()).toMatchObject({
      ok: false,
      message: expect.stringContaining("pending update"),
    });
    await connect(host, { ...SETTINGS, site: "https://ACME.atlassian.net/" });
    const updates = await store.db.run((q) => q.all(q.orm.select().from(q.t.outbox)));
    const pending = updates.find((row) => row.op === "session");
    const send = () =>
      deliverIssueUpdate(
        { ...pending, attempts: 1, maxAttempts: 10 } as OutboxRow,
        { signal: new AbortController().signal } as OutboxDeliveryContext,
      );
    await send();
    expect(first.comments.size).toBe(1);
    await host.disconnect("workspace", "jira");
    await store.db.run((q) => q.exec(q.orm.update(q.t.outbox).set({ status: "dead" })));
    const { apiToken: _, ...noToken } = SETTINGS;
    // Security: The new site never gets the old site's token.
    expect(await host.saveSettings("workspace", "jira", { ...noToken, site: "other" })).toEqual({
      ok: true,
    });
    const target = { userId: "admin", callbackUrl: CALLBACK };
    expect(await host.connect("workspace", "jira", target)).toMatchObject({
      ok: false,
      message: expect.stringContaining("Save the Jira account email and API token first."),
    });
    await connectLinked(host, { ...SETTINGS, site: "other" });
    await host.stop();
    await host.start();
    await expect(send()).rejects.toThrow("not connected");
    await expect(oldProvider.load("10001")).rejects.toThrow();
    expect(second.comments.size).toBe(0);
    expect(await startWorkFromIssue(store.db, { ...start, eventKey: "delayed" })).toMatchObject({
      kind: "refused",
    });
    const shown = await host.addresses("workspace", "jira", "https://paws.example.test");
    const webhookUrl = shown["webhook-url"]!;
    const instance = webhookUrl.split("/").at(-1)!;
    expect(instance).not.toBe(INSTANCE);
    await intake.handleWebhook(instance, delivery(second.secret(webhookUrl), label).request);
    await intake.drain();
    expect(starts).toHaveLength(2);
    expect(await startWorkFromIssue(store.db, starts[1]!)).toEqual({ kind: "started" });
    const items = await store.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
    expect(items.map((row) => row.issueInstance).sort()).toEqual([INSTANCE, instance]);
  });

  test("the person who connected Jira is linked to its account", async () => {
    const jira = fakeJira();
    seedIssues(jira);
    jira.users.set("bot-account", {
      accountId: "bot-account",
      accountType: "atlassian",
      active: true,
    });
    const { intake, host, starts } = await boot(jira);
    await connect(host);
    await intake.handleWebhook(
      INSTANCE,
      delivery(
        jira.secret(),
        labelAdded(
          { id: "10001", key: "PAS-7" },
          { user: { accountId: "bot-account", accountType: "atlassian" } },
        ),
      ).request,
    );
    await intake.drain();
    expect(starts.map((start) => start.owner)).toEqual([
      { workspaceId: "workspace", userId: "admin" },
    ]);
  });

  test("a GitHub sign-in member links their own Jira account once, and only that account starts work", async () => {
    const jira = fakeJira();
    seedIssues(jira);
    const { intake, host, starts } = await boot(jira);
    await connect(host);
    const label = async (changeId: number) => {
      await intake.handleWebhook(
        INSTANCE,
        delivery(
          jira.secret(),
          labelAdded(
            { id: "10001", key: "PAS-7" },
            { user: { accountId: "sam-account", accountType: "atlassian" }, changeId },
          ),
          `delivery-${changeId}`,
        ).request,
      );
      await intake.drain();
      return starts.map((start) => start.owner.userId);
    };
    const link = async (userId: string, code: string) => {
      const args = ["workspace", userId, "jira", CALLBACK] as const;
      const url = await host.identity(...args, "link");
      if (typeof url !== "string") return url;
      expect(new URL(url).searchParams.get("scope")).toBe("read:me");
      const query = new URLSearchParams({ state: new URL(url).searchParams.get("state")!, code });
      const linked = await host.identity(...args, query);
      expect(await host.identity(...args, query)).toBe(false);
      return linked;
    };

    expect(await host.identities("workspace", "sam")).toEqual([]);
    expect(await link("sam", "sam-account")).toBe(false);
    await host.saveSettings("workspace", "jira", {
      ...SETTINGS,
      signInClientId: "client",
      signInClientSecret: "client-secret",
    });
    expect(await host.identities("workspace", "sam")).toEqual([
      { source: "jira", label: "Jira", linked: false },
    ]);
    expect(await label(1)).toEqual([]);
    expect(await link("sam", "someone-from-another-site")).toBe(false);
    expect(await link("sam", "sam-account")).toBe(true);
    expect(await link("admin", "sam-account")).toBe(false);
    expect(await label(2)).toEqual(["sam"]);
    expect(await host.identity("workspace", "sam", "jira", CALLBACK, "unlink")).toBe(true);
    expect(await label(3)).toEqual(["sam"]);
  });

  test("a label an app adds, or one from a person Paws can't match to a member, starts nothing", async () => {
    const jira = fakeJira();
    seedIssues(jira);
    jira.users.set("stranger", {
      accountId: "stranger",
      accountType: "atlassian",
      displayName: "Stranger",
      active: true,
    });
    const { intake, host, starts } = await boot(jira);
    await connect(host);
    const provider = intake.provider(INSTANCE)!;
    const fromApp = await provider.webhook(
      delivery(
        jira.secret(),
        labelAdded(
          { id: "10001", key: "PAS-7" },
          { user: { accountId: "app-1", accountType: "app" } },
        ),
      ),
    );
    expect(fromApp.verified && fromApp.events.map((event) => event.actor)).toEqual([null]);
    for (const [user, changeId] of [
      [{ accountId: "app-1", accountType: "app" }, 1],
      [{ accountId: "stranger", accountType: "atlassian" }, 2],
    ] as const)
      await intake.handleWebhook(
        INSTANCE,
        delivery(
          jira.secret(),
          labelAdded({ id: "10001", key: "PAS-7" }, { user, changeId }),
          `delivery-${changeId}`,
        ).request,
      );
    await intake.drain();
    expect(starts).toEqual([]);
  });

  test("a delivery is checked with Jira's signature and only names issues in the chosen projects", async () => {
    const jira = fakeJira();
    seedIssues(jira);
    const { intake, host } = await boot(jira);
    await connect(host);
    const provider = intake.provider(INSTANCE)!;
    const signed = delivery(jira.secret(), labelAdded({ id: "10001", key: "PAS-7" }));

    const { [JIRA_SIGNATURE_HEADER]: _dropped, ...unsigned } = signed.headers;
    expect(await provider.webhook({ ...signed, headers: unsigned })).toEqual({
      verified: false,
      reason: "missing_signature",
    });
    expect(
      await provider.webhook({
        ...signed,
        headers: { ...signed.headers, [JIRA_SIGNATURE_HEADER]: "sha1=abc" },
      }),
    ).toEqual({ verified: false, reason: "bad_signature" });
    expect(await provider.webhook(delivery("another-secret", { webhookEvent: "x" }))).toEqual({
      verified: false,
      reason: "bad_signature",
    });
    expect(await provider.webhook(delivery(jira.secret(), ["not", "an", "object"]))).toEqual({
      verified: false,
      reason: "bad_payload",
    });
    expect(await provider.webhook(signed)).toMatchObject({
      verified: true,
      deliveryId: "delivery-1",
    });
    const other = await provider.webhook(
      delivery(jira.secret(), labelAdded({ id: "10002", key: "OPS-1" })),
    );
    expect(other).toEqual({ verified: true, deliveryId: "delivery-1", events: [] });
  });

  test("a status change to a done status closes the issue, and a delete cancels it", async () => {
    const jira = fakeJira();
    seedIssues(jira);
    const { intake, host } = await boot(jira);
    await connect(host);
    const provider = intake.provider(INSTANCE)!;
    const statusChange = (name: string, changeId: number) => ({
      timestamp: NOW,
      webhookEvent: "jira:issue_updated",
      user: { accountId: "sam-account", accountType: "atlassian" },
      issue: {
        id: "10001",
        key: "PAS-7",
        fields: { status: { name, statusCategory: { key: "done" } } },
      },
      changelog: {
        id: changeId,
        items: [{ field: "status", fromString: "In Progress", toString: name }],
      },
    });
    const events = async (payload: unknown) => {
      const result = await provider.webhook(delivery(jira.secret(), payload));
      return result.verified
        ? result.events.map(({ event, outcome, eventId }) => ({ event, outcome, eventId }))
        : result;
    };
    expect(await events(statusChange("Done", 1))).toEqual([
      { event: "issue_closed", outcome: "completed", eventId: "change:1:closed" },
    ]);
    expect(await events(statusChange("Won't Do", 2))).toEqual([
      { event: "issue_closed", outcome: "cancelled", eventId: "change:2:closed" },
    ]);
    expect(
      await events({
        timestamp: NOW,
        webhookEvent: "jira:issue_deleted",
        issue: { id: "10001", key: "PAS-7" },
      }),
    ).toEqual([{ event: "issue_closed", outcome: "cancelled", eventId: "deleted:10001" }]);
  });

  test("a catch-up search finds a start label the webhook missed, once", async () => {
    const jira = fakeJira();
    seedIssues(jira);
    const { intake, host, starts } = await boot(jira);
    await connectLinked(host);
    expect(await intake.pollOnce(INSTANCE)).toBe(1);
    const again = await intake.handleWebhook(
      INSTANCE,
      delivery(jira.secret(), labelAdded({ id: "10001", key: "PAS-7" }, { changeId: 20001 }))
        .request,
    );
    expect(await again.json()).toEqual({ ok: true, events: 1, added: 0 });
    await intake.drain();
    expect(starts).toHaveLength(1);
    const search = jira.calls.find((call) => call.path === "/rest/api/3/search/jql");
    expect(search?.body).toMatchObject({
      jql: 'project in ("PAS") AND labels = "paws" AND updated >= "-61m" ORDER BY updated ASC',
      expand: "changelog",
    });
    expect(await intake.pollOnce(INSTANCE)).toBe(0);
    expect(jira.calls.filter((call) => call.path === "/rest/api/3/search/jql")).toHaveLength(1);
  });

  test("a catch-up search also finds a close and an edit, with the webhook's event ids", async () => {
    const jira = fakeJira();
    seedIssues(jira);
    const { intake, host } = await boot(jira);
    await connect(host);
    const issue = jira.issues.get("10001")!;
    const change = (id: string, minutes: number, item: Record<string, unknown>) =>
      issue.histories.push({
        id,
        created: new Date(NOW - minutes * 60_000).toISOString(),
        author: { accountId: "sam-account", accountType: "atlassian" },
        items: [item],
      });
    change("20002", 8, { field: "summary", fromString: "Add", toString: "Add widgets" });
    change("20003", 7, { field: "status", fromString: "Done", toString: "To Do" });
    change("20004", 6, { field: "status", fromString: "To Do", toString: "Done" });
    issue.status = STATUSES[3]!;
    const { events } = await intake.provider(INSTANCE)!.poll(null);
    expect(events.map(({ eventId, event }) => [eventId, event])).toEqual([
      ["change:20001:start", "start_requested"],
      ["change:20002", "issue_changed"],
      ["change:20003", "issue_changed"],
      ["change:20004:closed", "issue_closed"],
    ]);
    change("20005", 0, { field: "status", fromString: "Done", toString: "Done" });
    const again = await intake.provider(INSTANCE)!.poll(null);
    expect(again.events.some(({ event }) => event === "issue_closed")).toBe(false);
  });

  test("work waits for an open blocking issue and is freed once Jira shows it done", async () => {
    const jira = fakeJira();
    seedIssues(jira);
    jira.addIssue({ id: "10002", key: "PAS-8", summary: "Build the shelf" });
    jira.addIssue({ id: "10003", key: "PAS-9", summary: "Old shelf", status: STATUSES[3]! });
    jira.addIssue({ id: "10004", key: "PAS-10", summary: "Fill the shelf" });
    Object.assign(jira.issues.get("10001")!, { blockedBy: ["10002", "10003"], blocks: ["10004"] });
    const { intake, host, blockerHolds } = await wireSourceHost(store.db, {
      issueSources: [createSource({ fetch: (url, init) => jira.fetch(url, init) })],
      secrets,
      publicUrl: "https://paws.example.test",
      now: () => NOW,
    });
    intakes.push(intake);
    await connectLinked(host);
    const { request } = delivery(jira.secret(), labelAdded({ id: "10001", key: "PAS-7" }));
    await intake.handleWebhook(INSTANCE, request);
    await intake.drain();
    const blockers = async () => {
      const [item] = await store.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
      const nodes = await store.db.run((q) => listItemBlockerNodesSteps(q, { id: item!.id }));
      return nodes.map(({ kind, ref }) => [kind, ref]);
    };
    expect(await blockers()).toEqual([["jira", "10002"]]);
    await blockerHolds.check();
    expect(await blockers()).toEqual([["jira", "10002"]]);

    jira.issues.get("10002")!.status = STATUSES[3]!;
    await blockerHolds.check();
    expect(await blockers()).toEqual([]);
  });

  test("without a public address or webhook permission it connects to poll, and Doctor says why", async () => {
    const jira = fakeJira();
    jira.denyWebhooks();
    const { host } = await boot(jira);
    await connect(host);
    expect(await host.health("workspace")).toEqual([
      expect.objectContaining({ id: "jira.connection", ok: true }),
      expect.objectContaining({
        id: "jira.webhook",
        ok: false,
        detail:
          "Jira didn't let this account register a webhook. A Jira admin's token can. Paws looks for new start labels every 2 minutes instead.",
      }),
    ]);
    await host.disconnect("workspace", "jira");

    const offline = fakeJira();
    const second = await boot(offline, null);
    await connect(second.host);
    expect(offline.webhooks.size).toBe(0);
    expect((await second.host.health("workspace"))[1]?.detail).toStartWith(
      "Paws has no public address",
    );
  });

  test("a site outside Atlassian Cloud is refused before any request", async () => {
    const jira = fakeJira();
    const { host } = await boot(jira);
    expect(
      await host.saveSettings("workspace", "jira", { ...SETTINGS, site: "jira.evil.test" }),
    ).toMatchObject({ ok: false });
    expect(jira.calls).toEqual([]);
  });

  test("a token Jira refuses fails the connect and leaves nothing stored", async () => {
    const jira = fakeJira();
    jira.revoke();
    const { host } = await boot(jira);
    expect(await host.saveSettings("workspace", "jira", SETTINGS)).toMatchObject({ ok: true });
    expect(
      await host.connect("workspace", "jira", { userId: "admin", callbackUrl: CALLBACK }),
    ).toEqual({
      ok: false,
      reason: "failed",
      message: "Jira could not connect: Jira refused the email and API token.",
    });
    expect((await host.list("workspace"))[0]?.state).toBe("disconnected");
  });

  test("disconnecting removes the webhook from Jira", async () => {
    const jira = fakeJira();
    const { host } = await boot(jira);
    await connect(host);
    expect(jira.webhooks.size).toBe(1);
    await host.disconnect("workspace", "jira");
    expect(jira.webhooks.size).toBe(0);
    jira.webhooks.set("7", {
      name: "Paws",
      url: WEBHOOK_URL,
      self: `https://${HOST}/rest/webhooks/1.0/webhook/7`,
    });
    await connect(host);
    expect([...jira.webhooks.keys()]).not.toContain("7");
    expect(jira.webhooks.size).toBe(1);
  });
});

test("Paws core has no code that names Jira", () => {
  const root = join(import.meta.dir, "..", "src");
  const found: string[] = [];
  function walk(dir: string) {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (path === join(root, "plugins")) continue;
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry) && /jira/i.test(readFileSync(path, "utf8")))
        found.push(path.slice(root.length + 1));
    }
  }
  walk(root);
  expect(found).toEqual([]);
});
