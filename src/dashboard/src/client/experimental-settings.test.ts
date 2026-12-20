import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createExperimentalSettings } from "./experimental-settings";
import { unmountReactRoots } from "./react-roots";
import {
  experimentShown,
  onWorkspacePagesChange,
  renderSettingsPage,
  searchSettings,
  setExperimentShown,
  setSettingsAdmin,
  workspacePages,
} from "./settings-pages";

let window: Window;
const realFetch = globalThis.fetch;
const saved = new Map<string, unknown>();
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
let requests: { method: string; path: string; body: unknown }[];
let offProviders: string[];

const SWITCHES = [
  "planning-sessions",
  "pr-label-tool",
  "linked-pull-requests",
  "pull-request-artifacts",
  "item-spend-budget",
  "agent-turn-limit",
  "move-stored-sessions",
  "mcp-servers",
  "slack-agent",
  "runner-image",
  "standalone-vms",
];

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/experimental" });
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  requests = [];
  offProviders = [];
  let flags = { prLabelTool: true, linkedPullRequests: false, moveStoredSessions: false };
  let planning = { enabled: false };
  let issueVm: Record<string, unknown> = { perMember: 2, workspaceMax: 10, deleteAfterHours: 1 };
  globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const path = new URL(String(url)).pathname;
    requests.push({ method: init.method ?? "GET", path, body });
    if (path === "/api/settings/planning") planning = body ?? planning;
    if (path === "/api/settings/experimental" && body) flags = { ...flags, ...body };
    if (path === "/api/settings/issue-vm") issueVm = body ?? issueVm;
    if (path === "/api/settings/vm-sizes") return Response.json({ offProviders });
    if (path === "/api/settings/planning") return Response.json(planning);
    if (path === "/api/settings/issue-vm") return Response.json(issueVm);
    return Response.json({ ...flags, planningSessions: planning.enabled });
  }) as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  setSettingsAdmin(false);
  setExperimentShown("mcpServers", false);
  setExperimentShown("slackAgent", false);
  await window.happyDOM.close();
});

async function until(ready: () => boolean) {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mounted(wait = "#experimental-planning-sessions") {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  createExperimentalSettings().mount(root, "http://127.0.0.1:8787");
  await until(() => root.querySelector(wait) !== null);
  return root;
}

const toggle = (root: HTMLElement, id: string) =>
  root.querySelector<HTMLInputElement>(`#experimental-${id}[role="switch"]`);

async function flip(root: HTMLElement, id: string, done: string) {
  toggle(root, id)!.checked = true;
  toggle(root, id)!.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
  await until(() => root.textContent?.includes(done) ?? false);
  expect(toggle(root, id)!.checked).toBe(true);
  return requests.at(-1);
}

test("the page is last in the workspace list and the splits page has no planning switch", () => {
  setSettingsAdmin(true);
  expect(renderSettingsPage("experimental")).toContain('id="experimental-settings"');
  expect(renderSettingsPage("experimental")).toContain(
    "Features that are still being tried out. Each is off until an admin turns it on.",
  );
  expect(renderSettingsPage("splits")).not.toContain("planning");
});

test("an admin sees every switch with its stored value and each sends its own PUT", async () => {
  setSettingsAdmin(true);
  const root = await mounted("#experimental-runner-image");
  expect(SWITCHES.filter((id) => toggle(root, id) === null)).toEqual([]);
  expect(SWITCHES.filter((id) => toggle(root, id)!.checked)).toEqual(["pr-label-tool"]);
  expect(root.querySelector("#experimental-admin")).toBeNull();
  expect(await flip(root, "planning-sessions", "Planning sessions setting saved.")).toEqual({
    method: "PUT",
    path: "/api/settings/planning",
    body: { enabled: true },
  });
  expect(
    await flip(root, "linked-pull-requests", "Continue linked pull requests setting saved."),
  ).toEqual({
    method: "PUT",
    path: "/api/settings/experimental",
    body: { linkedPullRequests: true },
  });
  expect(
    await flip(root, "pull-request-artifacts", "Pull request artifacts setting saved."),
  ).toEqual({
    method: "PUT",
    path: "/api/settings/experimental",
    body: { pullRequestArtifacts: true },
  });
  expect(await flip(root, "item-spend-budget", "Item spend budget setting saved.")).toEqual({
    method: "PUT",
    path: "/api/settings/experimental",
    body: { itemSpendBudget: true },
  });
  expect(await flip(root, "agent-turn-limit", "Agent turn limit setting saved.")).toEqual({
    method: "PUT",
    path: "/api/settings/experimental",
    body: { agentTurnLimit: true },
  });
  expect(await flip(root, "plugin-system", "Plugin system setting saved.")).toEqual({
    method: "PUT",
    path: "/api/settings/experimental",
    body: { pluginSystem: true },
  });
  expect(
    await flip(root, "move-stored-sessions", "Move waiting work to a free runner setting saved."),
  ).toEqual({
    method: "PUT",
    path: "/api/settings/experimental",
    body: { moveStoredSessions: true },
  });
  expect(workspacePages().some((page) => page.id === "mcp-servers")).toBe(false);
  expect((await flip(root, "mcp-servers", "MCP servers setting saved."))?.body).toEqual({
    mcpServers: true,
  });
  expect(workspacePages().some((page) => page.id === "mcp-servers")).toBe(true);
  let navigationChanges = 0;
  const stop = onWorkspacePagesChange(() => navigationChanges++);
  expect(experimentShown("slackAgent")).toBe(false);
  expect(
    (await flip(root, "slack-agent", "Slack agent and connections setting saved."))?.body,
  ).toEqual({ slackAgent: true });
  expect(experimentShown("slackAgent")).toBe(true);
  expect(navigationChanges).toBe(1);
  stop();
  expect((await flip(root, "runner-image", "Runner image setting saved."))?.body).toEqual({
    perMember: 2,
    workspaceMax: 10,
    deleteAfterHours: 1,
    exeDevImage: true,
  });
  expect(await flip(root, "standalone-vms", "Standalone VMs setting saved.")).toEqual({
    method: "PUT",
    path: "/api/settings/issue-vm",
    body: {
      perMember: 2,
      workspaceMax: 10,
      deleteAfterHours: 1,
      exeDevImage: true,
      exeDevStandalone: true,
    },
  });
});

test("standalone VMs is hidden while exe.dev is turned off", async () => {
  setSettingsAdmin(true);
  offProviders = ["exe-dev"];
  const root = await mounted("#experimental-runner-image");
  expect(toggle(root, "standalone-vms")).toBeNull();
});

test("a member sees the switches disabled with the admin hint and sends no PUT", async () => {
  const root = await mounted();
  const shown = SWITCHES.flatMap((id) => toggle(root, id) ?? []);
  expect(shown.length).toBe(9);
  expect(shown.every((input) => input.disabled)).toBe(true);
  expect(root.querySelector("#experimental-admin")?.textContent).toBe(
    "Only a workspace admin can change this.",
  );
  expect(requests.map(({ method, path }) => `${method} ${path}`).sort()).toEqual([
    "GET /api/settings/experimental",
    "GET /api/settings/vm-sizes",
  ]);
});

test("an admin sees the Slack agent switch while it is off, and the stored value shows its pages", async () => {
  setSettingsAdmin(true);
  const root = await mounted("#experimental-runner-image");
  expect(toggle(root, "slack-agent")!.checked).toBe(false);
  expect(root.querySelector("#experimental-slack-agent-hint")?.textContent).toContain(
    "Slack replies stay on your runners",
  );
  expect(experimentShown("slackAgent")).toBe(false);
  expect(searchSettings("slack agent")).toEqual([
    { id: "experimental", name: "Experimental", section: "Slack agent and connections" },
  ]);
});
