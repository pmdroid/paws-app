import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { connectionStatus, createConnectionSettings } from "./connection-settings";
import { unmountReactRoots } from "./react-roots";
import { setExperimentShown, setSettingsAdmin } from "./settings-pages";

let window: Window;
const saved = new Map<string, unknown>();
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event", "confirm"] as const;
let calls: { method: string; path: string; body?: unknown }[];
let confirmations: string[];
let confirmAnswer: boolean;

const sentry = {
  id: "01SENTRY",
  provider: "sentry",
  identityKind: "app_installation" as const,
  externalInstallationId: "inst-1",
  state: "active",
  health: "ok" as "ok" | "unknown" | "failing",
  failure: null as string | null,
  expiresAt: null,
};
const expired = { ...sentry, id: "01EXPIRED", provider: "datadog", state: "expired" };
const grant = {
  id: "01GRANT",
  connectionId: sentry.id,
  provider: "sentry",
  destination: "slack_channel",
  channelId: "C0ONE",
  operation: "sentry.list_issues",
  resource: "project-1",
  modelProvider: "anthropic",
};
const preview = (allowed: unknown[]) => [
  {
    destination: "slack_channel",
    modelProvider: "anthropic",
    limits: { calls: 8, answerBytes: 8192 },
    closed: null,
    allowed,
  },
  {
    destination: "planning",
    modelProvider: "runner",
    limits: { calls: 32, answerBytes: 16384 },
    closed: null,
    allowed: [],
  },
  {
    destination: "code",
    modelProvider: "runner",
    limits: { calls: 64, answerBytes: 16384 },
    closed: null,
    allowed: [],
  },
];
const access = (grants: unknown[]) => ({
  channel: { teamId: "T0ONE", channelId: "C0ONE" },
  slackModel: { provider: "anthropic", model: "claude", agent: "api" },
  connections: [sentry, expired],
  grants,
  preview: preview(grants.length ? [{ ...grant, grantId: grant.id }] : []),
});
const installations = [
  {
    source: "linear",
    status: "active",
    detail: null,
    organization: { id: "org", name: "Acme" },
    account: { type: "linear_app", id: "app" },
    manage: "/workspace/integrations",
    connection: null,
  },
  {
    source: "github",
    status: "missing",
    detail: "Install the GitHub App in Integrations.",
    organization: null,
    account: { type: "github_app_installation", id: null },
    manage: "/workspace/integrations",
    connection: null,
  },
];

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/connections" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window"
        ? window
        : name === "confirm"
          ? (text: string) => {
              confirmations.push(text);
              return confirmAnswer;
            }
          : (window as unknown as Record<string, unknown>)[name];
  }
  calls = [];
  confirmations = [];
  confirmAnswer = false;
  setSettingsAdmin(true);
  setExperimentShown("slackAgent", true);
});

afterEach(async () => {
  await unmountReactRoots();
  setExperimentShown("slackAgent", false);
  setExperimentShown("mcpServers", false);
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

async function until(ready: () => boolean) {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mounted(grants: unknown[] = [grant]) {
  let current = access(grants);
  const root = window.document.createElement("div") as unknown as HTMLElement;
  createConnectionSettings(() => async (method, path, body) => {
    calls.push({ method, path, ...(body === undefined ? {} : { body }) });
    if (path === "/api/settings/connections") return { installations };
    if (path === "/api/settings/mcp-servers")
      return {
        servers: [
          {
            id: "grafana",
            name: "Grafana",
            enabled: true,
            allowedTools: ["a", "b"],
            slackChannel: true,
          },
        ],
      };
    if (method === "DELETE" && path.startsWith("/api/settings/connections/access/"))
      current = access([]);
    if (method === "POST" && path === "/api/settings/connections/access") current = access([grant]);
    return current;
  }).mount(root, "http://127.0.0.1:8787");
  await until(() => root.querySelector("[data-preview]") !== null);
  return root;
}

const click = (root: HTMLElement, selector: string) =>
  root.querySelector<HTMLElement>(selector)!.dispatchEvent(new Event("click", { bubbles: true }));

test("an admin sees installs, connections, rules and the channel preview, with only Paws reads", async () => {
  const root = await mounted();
  expect(calls.map((call) => `${call.method} ${call.path}`).sort()).toEqual([
    "GET /api/settings/connections",
    "GET /api/settings/connections/access",
  ]);
  expect(root.querySelector('[data-installation-status="linear"]')?.textContent).toBe("Installed");
  expect(root.querySelector('[data-installation-status="github"]')?.textContent).toBe(
    "Not installed",
  );
  expect(root.querySelector('[data-connections="use:linear"]')).not.toBeNull();
  expect(root.querySelector('[data-connections="use:github"]')).toBeNull();
  expect(root.querySelector(`[data-connection-status="${sentry.id}"]`)?.textContent).toBe(
    "Active · last read passed · 1 access rule",
  );
  expect(root.querySelector(`[data-connection-status="${expired.id}"]`)?.textContent).toContain(
    "Expired",
  );
  expect(root.querySelector(`[data-connections-catalog="${sentry.id}"]`)).not.toBeNull();
  expect(root.querySelector(`[data-connections-test="${sentry.id}"]`)).not.toBeNull();
  expect(root.querySelector(`[data-connections="disconnect:${sentry.id}"]`)).not.toBeNull();
  const channel = root.querySelector('[data-preview="slack_channel"]')!.textContent!;
  expect(channel).toContain("Everyone in channel C0ONE");
  expect(channel).toContain("sentry.list_issues on project-1");
  expect(root.querySelector('[data-preview="planning"]')?.textContent).toContain("Nothing");
  expect(root.querySelector("[data-mcp-prerequisite]")?.textContent).toContain(
    "MCP servers are off",
  );
  const destination = root.querySelector<HTMLSelectElement>("#connections-destination")!;
  expect([...destination.options].map((option) => option.value)).toEqual([
    "slack_channel",
    "planning",
    "code",
  ]);
  const choices = root.querySelector<HTMLSelectElement>("#connections-connection")!;
  expect([...choices.options].map((option) => option.value)).toEqual(["", sentry.id]);
});

test("disconnecting asks a specific question and does nothing when declined", async () => {
  const root = await mounted();
  click(root, `[data-connections="disconnect:${sentry.id}"]`);
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0]).toContain("shared sentry credential for the whole workspace");
  expect(confirmations[0]).toContain("1 access rule stops");
  expect(calls.some((call) => call.method === "DELETE")).toBe(false);
  confirmAnswer = true;
  click(root, `[data-connections="disconnect:${sentry.id}"]`);
  await until(() => calls.some((call) => call.method === "DELETE"));
  expect(calls.find((call) => call.method === "DELETE")?.path).toBe(
    `/api/settings/connections/${sentry.id}`,
  );
});

test("removing a rule empties the preview, and adding one sends the channel's model", async () => {
  const root = await mounted();
  click(root, `[data-connections="revoke:${grant.id}"]`);
  await until(() => root.querySelector("[data-grants-empty]") !== null);
  expect(root.querySelector('[data-preview="slack_channel"]')?.textContent).toContain("Nothing");
  const set = (id: string, value: string) => {
    const field = root.querySelector<HTMLInputElement>(`#${id}`)!;
    field.value = value;
  };
  set("connections-connection", sentry.id);
  set("connections-operation", "sentry.list_issues");
  set("connections-resource", "project-1");
  root
    .querySelector("#connections-form")!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await until(() => root.querySelector(`[data-grant="${grant.id}"]`) !== null);
  expect(calls.find((call) => call.method === "POST")?.body).toEqual({
    connectionId: sentry.id,
    destination: "slack_channel",
    operation: "sentry.list_issues",
    resource: "project-1",
    modelProvider: "anthropic",
  });
});

test("legacy MCP servers show what they expose while the MCP switch is on", async () => {
  setExperimentShown("mcpServers", true);
  const root = await mounted([]);
  await until(() => root.querySelector('[data-mcp-exposure="grafana"]') !== null);
  expect(root.querySelector('[data-mcp-exposure="grafana"]')?.textContent).toBe(
    "Legacy: 2 tools offered to every agent run and the Slack channel",
  );
  expect(root.querySelector("[data-grants-empty]")).not.toBeNull();
});

test("a member gets an empty page and Paws is never asked", async () => {
  setSettingsAdmin(false);
  const root = window.document.createElement("div") as unknown as HTMLElement;
  createConnectionSettings(() => async (method, path) => {
    calls.push({ method, path });
    return {};
  }).mount(root, "http://127.0.0.1:8787");
  expect(root.textContent).toBe("");
  expect(root.querySelector("button, a, input, select")).toBeNull();
  expect(calls).toEqual([]);
  setSettingsAdmin(true);
});

test("each failure state names its next step", () => {
  const view = { ...sentry, health: "unknown" as const };
  expect(connectionStatus({ ...view, state: "disconnected" }).label).toBe("Disconnected");
  expect(connectionStatus({ ...view, state: "expired" }).next).toBe("Refresh or reconnect it");
  expect(connectionStatus({ ...view, state: "unverified" }).label).toBe("Not verified");
  expect(
    connectionStatus({ ...view, health: "failing", failure: "The provider refused it." }),
  ).toEqual({ label: "Failed", next: "The provider refused it." });
  expect(connectionStatus(view)).toEqual({ label: "Active", next: null });
});
