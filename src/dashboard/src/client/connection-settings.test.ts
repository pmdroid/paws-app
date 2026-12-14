import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createConnectionSettings, type ConnectionRequest } from "./connection-settings";
import { unmountReactRoots } from "./react-roots";
import { setExperimentShown, setSettingsAdmin } from "./settings-pages";

let window: Window;
const saved = new Map<string, unknown>();
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event", "confirm"] as const;
let calls: { method: string; path: string; body?: unknown }[];
let confirmations: string[];
let confirmAnswer: boolean;

const sentry = {
  id: "01SENTRYAAAAAAAAAAAAAAAAAA",
  provider: "sentry",
  identityKind: "provider_key",
  externalInstallationId: "inst-1",
  endpoint: "https://sentry.io",
  state: "active",
  health: "ok",
  failure: null as string | null,
};
const linear = {
  ...sentry,
  id: "01LINEARAAAAAAAAAAAAAAAAAA",
  provider: "linear",
  identityKind: "app_installation",
  endpoint: "https://api.linear.app",
};
const grant = {
  id: "01GRANT",
  connectionId: sentry.id,
  destination: "planning",
  channelId: null as string | null,
  modelProvider: "runner",
  operation: "sentry.list_issues",
  resource: "project-1",
};
const channelGrant = {
  ...grant,
  id: "01CHANNEL",
  destination: "slack_channel",
  channelId: "C0OLD",
  modelProvider: "anthropic",
};
const server = {
  id: "datadog",
  name: "Datadog",
  enabled: true,
  allowedTools: ["get_logs", "list_monitors"],
  slackChannel: true,
  reference: { eligible: true, reason: null },
  scoped: null as unknown,
};
const LIMITS = {
  slack_channel: { calls: 8, answerBytes: 8192 },
  planning: { calls: 32, answerBytes: 16384 },
  code: { calls: 64, answerBytes: 16384 },
};
const access = (grants: (typeof grant)[]) => ({
  connections: [
    sentry,
    { ...sentry, id: "01OLDAAAAAAAAAAAAAAAAAAAAA", state: "expired" },
    { ...sentry, id: "01GONEAAAAAAAAAAAAAAAAAAAA", state: "disconnected" },
    { ...sentry, id: "01BADAAAAAAAAAAAAAAAAAAAAA", health: "failing", failure: "Refused." },
    linear,
  ],
  installations: [
    {
      source: "linear",
      status: "active",
      detail: null,
      organization: { name: "Acme" },
      account: { type: "linear_app" },
      connection: linear,
    },
    {
      source: "github",
      status: "active",
      detail: null,
      organization: { name: "acme" },
      account: { type: "github_app_installation" },
      connection: null,
    },
  ],
  channel: { teamId: "T1", channelId: "C0NEW" },
  grants,
  preview: [
    { destination: "planning", available: grants.filter((g) => g.id === grant.id), waiting: [] },
    {
      destination: "code",
      available: [],
      waiting: grants.map((g) => ({ ...g, reason: "MCP connections are off." })),
    },
  ],
  limits: { defaults: LIMITS, saved: { planning: { calls: 4 } } },
  mcp: {
    legacyOn: true,
    scopedOn: true,
    servers: [
      server,
      {
        ...server,
        id: "sentry",
        name: "Sentry MCP",
        slackChannel: false,
        scoped: {
          connectionId: sentry.id,
          tools: ["list_issues"],
          resourceArgument: "project",
          catalog: ["list_issues"],
          catalogError: null,
          readTest: null,
        },
      },
    ],
  },
  activity: [
    {
      id: "01A",
      actor: "maya",
      operation: "sentry.list_issues",
      surface: "planning",
      decision: "deny",
      reason: "no grant",
      createdAt: Date.UTC(2026, 0, 2, 3, 4),
    },
  ],
});

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/connections" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window"
        ? window
        : name === "confirm"
          ? (text: string) => confirmations.push(text) > 0 && confirmAnswer
          : (window as unknown as Record<string, unknown>)[name];
  }
  [calls, confirmations, confirmAnswer] = [[], [], false];
  setSettingsAdmin(true);
  setExperimentShown("slackAgent", true);
});

afterEach(async () => {
  await unmountReactRoots();
  setExperimentShown("slackAgent", false);
  setSettingsAdmin(true);
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  await window.happyDOM.close();
});

async function until(ready: () => boolean) {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 0));
}

function fake(): ConnectionRequest {
  let current = access([grant, channelGrant]);
  return async (method, path, body) => {
    calls.push({ method, path, ...(body === undefined ? {} : { body }) });
    if (method === "DELETE" && path.startsWith("/api/settings/connections/access/"))
      current = access([channelGrant]);
    if (method === "POST" && path === "/api/settings/connections/access")
      current = access([grant, channelGrant]);
    if (path.endsWith("/connection/test")) return { readTest: { ok: false, detail: "Refused." } };
    if (path === "/api/settings/aws/setup") return { externalId: "ext-1", template: { a: 1 } };
    return current;
  };
}

async function mounted() {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(root as never);
  createConnectionSettings(fake).mount(root, "http://127.0.0.1:8787");
  await until(() => root.querySelector("[data-preview]") !== null);
  return root;
}

const text = (root: HTMLElement, selector: string) =>
  root.querySelector(selector)?.textContent ?? "";
const click = (root: HTMLElement, action: string) =>
  root
    .querySelector<HTMLElement>(`[data-connections="${action}"]`)!
    .dispatchEvent(new Event("click", { bubbles: true }));
const set = (root: HTMLElement, id: string, value: string) =>
  (root.querySelector<HTMLInputElement>(`#connections-${id}`)!.value = value);
const check = (root: HTMLElement, id: string) =>
  (root.querySelector<HTMLInputElement>(`#connections-${id}`)!.checked = true);
const submit = (root: HTMLElement, form: string) =>
  root
    .querySelector(`#connections-${form}-form`)!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
const settled = (root: HTMLElement) => until(() => !text(root, "[role=status]").includes("Saving"));
const sent = async (method: string, path: string) => {
  await until(() => calls.some((call) => call.method === method && call.path === path));
  return calls.find((call) => call.method === method && call.path === path)!.body;
};

test("an admin sees apps, connections, rules, limits, exposure and decisions", async () => {
  const root = await mounted();
  expect(calls).toEqual([{ method: "GET", path: "/api/settings/connections/access" }]);
  expect(text(root, '[data-installation="linear"]')).toBe("Installed · used for shared reads");
  expect(text(root, '[data-installation="github"]')).toBe("Installed · not used for shared reads");
  expect(root.querySelector('[data-connections="reference:linear"]')).toBeNull();
  expect(text(root, `[data-connection-status="${sentry.id}"]`)).toBe(
    "Active · last read passed · 2 access rules",
  );
  expect(text(root, '[data-connection-status="01OLDAAAAAAAAAAAAAAAAAAAAA"]')).toContain("Expired");
  expect(text(root, '[data-connection-status="01GONEAAAAAAAAAAAAAAAAAAAA"]')).toContain(
    "Disconnected",
  );
  expect(text(root, '[data-connection="01BADAAAAAAAAAAAAAAAAAAAAA"]')).toContain("Next: Refused.");
  expect(
    root.querySelector('[data-connections="disconnect:01GONEAAAAAAAAAAAAAAAAAAAA"]'),
  ).toBeNull();
  expect(text(root, `[data-grant="${grant.id}"]`)).toContain(
    "Planning sessions · sentry · inst-1 · …AAAAAA",
  );
  expect(text(root, '[data-grant="01CHANNEL"]')).toContain(
    "Slack channel C0OLD (no longer approved) · Anthropic",
  );
  expect(text(root, '[data-preview="planning"]')).toContain("sentry.list_issues on project-1");
  expect(text(root, '[data-preview="code"]')).toContain("MCP connections are off.");
  expect(text(root, '[data-preview="slack_channel"]')).toContain("0 saved rules wait");
  expect(text(root, '[data-mcp-exposure="datadog"]')).toContain(
    "2 tools reach coding runs, planning sessions and Slack DMs, and the Slack channel",
  );
  expect(text(root, '[data-scoped="sentry"]')).toContain("Tool list has 1 tool · No read test yet");
  expect(text(root, "[data-activity]")).toContain(
    "2026-01-02 03:04 · Denied sentry.list_issues for maya in Planning sessions · no grant",
  );
  expect(root.querySelector<HTMLInputElement>("#connections-limit-planning-calls")!.value).toBe(
    "4",
  );
  const options = (id: string) =>
    [...root.querySelector<HTMLSelectElement>(`#connections-${id}`)!.options].map((o) => o.value);
  expect(options("destination")).toEqual(["slack_channel", "planning", "code"]);
  expect(options("model")).toEqual(["", "anthropic", "openai", "openrouter"]);
});

test("disconnect confirmations say what happens to a credential and to an installed app", async () => {
  const root = await mounted();
  click(root, `disconnect:${sentry.id}`);
  click(root, `disconnect:${linear.id}`);
  expect(confirmations).toEqual([
    "Disconnect sentry · inst-1 · …AAAAAA for the whole workspace? Paws deletes the stored credential. Connecting again needs a new one. Its 2 access rules stop allowing reads at once.",
    "Disconnect linear · inst-1 · …AAAAAA for the whole workspace? Paws stops using the installed Linear app for shared reads. The app stays installed and keeps serving its existing work; you can use it for shared reads again later. Its 0 access rules stop allowing reads at once.",
  ]);
  expect(calls.some((call) => call.method === "DELETE")).toBe(false);
  confirmAnswer = true;
  click(root, `disconnect:${sentry.id}`);
  await sent("DELETE", `/api/settings/connections/${sentry.id}`);
});

test("removing a rule keeps keyboard focus on the page, and a channel rule sends its model", async () => {
  const root = await mounted();
  root.querySelector<HTMLElement>(`[data-connections="revoke:${grant.id}"]`)!.focus();
  click(root, `revoke:${grant.id}`);
  await until(() => root.querySelector(`[data-grant="${grant.id}"]`) === null);
  await until(() => window.document.activeElement?.id === "connections-rules");
  set(root, "destination", "slack_channel");
  set(root, "connection", sentry.id);
  set(root, "model", "openai");
  set(root, "operation", "sentry.list_issues");
  set(root, "resource", "project-1");
  submit(root, "rule");
  expect(await sent("POST", "/api/settings/connections/access")).toEqual({
    connectionId: sentry.id,
    destination: "slack_channel",
    operation: "sentry.list_issues",
    resource: "project-1",
    modelProvider: "openai",
  });
});

test("limits, app references, Sentry, AWS and MCP actions call their endpoints", async () => {
  const root = await mounted();
  set(root, "limit-code-calls", "10");
  submit(root, "limits");
  expect(await sent("PUT", "/api/settings/connections/access/limits")).toEqual({
    slack_channel: { calls: 8, answerBytes: 8192 },
    planning: { calls: 4, answerBytes: 16384 },
    code: { calls: 10, answerBytes: 16384 },
  });
  await settled(root);
  click(root, "reference:github");
  await sent("POST", "/api/settings/connections/installations/github");
  await settled(root);
  set(root, "sentry-organization", "acme");
  set(root, "sentry-projects", "1, 2");
  set(root, "sentry-token", "sntrys_x");
  submit(root, "sentry");
  expect(await sent("POST", "/api/workspaces/sentry/service-account")).toEqual({
    region: "https://us.sentry.io",
    organization: "acme",
    projects: ["1", "2"],
    token: "sntrys_x",
  });
  await settled(root);
  click(root, "aws-setup");
  await until(() => root.querySelector("[data-aws-external-id]") !== null);
  set(root, "aws-role", "arn:aws:iam::1:role/r");
  set(root, "aws-groups", "a,b");
  submit(root, "aws");
  expect(await sent("POST", "/api/settings/aws")).toMatchObject({
    roleArn: "arn:aws:iam::1:role/r",
    logGroups: ["a", "b"],
  });
  await settled(root);
  click(root, "refresh:sentry");
  await sent("POST", "/api/settings/mcp-servers/sentry/connection/refresh");
  await settled(root);
  set(root, "resource-sentry", "web");
  submit(root, "test-sentry");
  expect(await sent("POST", "/api/settings/mcp-servers/sentry/connection/test")).toEqual({
    tool: "list_issues",
    arguments: { project: "web" },
  });
  await until(() => text(root, "[role=alert]") === "Refused.");
  set(root, "token-datadog", "dd-key");
  set(root, "argument-datadog", "service");
  check(root, "own-datadog");
  check(root, "policy-datadog");
  submit(root, "confirm-datadog");
  expect(await sent("PUT", "/api/settings/mcp-servers/datadog/connection")).toEqual({
    scheme: "bearer",
    confirmOwnership: true,
    confirmResourcePolicy: true,
    resourceArgument: "service",
    accessToken: "dd-key",
  });
});

test("a response from an earlier visit doesn't replace the current one", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let late = false;
  const settings = createConnectionSettings(() => async (method, path) => {
    if (calls.push({ method, path }) > 1) return access([grant]);
    await gate;
    late = true;
    return access([]);
  });
  const first = window.document.createElement("div") as unknown as HTMLElement;
  const second = window.document.createElement("div") as unknown as HTMLElement;
  settings.mount(first, "http://127.0.0.1:8787");
  settings.mount(second, "http://127.0.0.1:8787");
  await until(() => second.querySelector(`[data-grant="${grant.id}"]`) !== null);
  release();
  let ticks = 0;
  await until(() => late && ++ticks > 5);
  expect(second.querySelector(`[data-grant="${grant.id}"]`)).not.toBeNull();
  expect(first.textContent).toContain("Loading");
});

test("MCP servers off states the prerequisite, and a member gets an empty page", async () => {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  createConnectionSettings(() => async () => {
    const off = access([]);
    return { ...off, mcp: { ...off.mcp, legacyOn: false }, channel: null };
  }).mount(root, "http://127.0.0.1:8787");
  await until(() => root.querySelector("[data-mcp-prerequisite]") !== null);
  expect(text(root, '[data-preview="slack_channel"]')).toContain("No channel is approved");
  setSettingsAdmin(false);
  const member = window.document.createElement("div") as unknown as HTMLElement;
  createConnectionSettings(() => async () => calls.push({ method: "", path: "" })).mount(
    member,
    "x",
  );
  expect([member.textContent, calls.length]).toEqual(["", 0]);
});
