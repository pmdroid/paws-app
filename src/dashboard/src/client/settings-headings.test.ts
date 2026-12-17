import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createAgentAccountSettings } from "./agent-account-settings";
import { createAgentSettings } from "./agent-settings";
import { createBriefSettings } from "./brief-settings";
import { createCloseoutSettings } from "./closeout-settings";
import { createDoctorChecks } from "./doctor-checks";
import { createHookSettings } from "./hooks";
import { createExperimentalSettings } from "./experimental-settings";
import { createMcpServerSettings } from "./mcp-server-settings";
import { createIssueVmSettings } from "./issue-vm-settings";
import { createMergeSettings } from "./merge-settings";
import { createPerformance } from "./performance";
import { createQueueSettings } from "./queue-settings";
import { unmountReactRoots } from "./react-roots";
import { mountRepositorySettings } from "./repository-settings";
import { createRunnerVmKeys } from "./runner-vm-keys";
import { settingsPageShown } from "./settings-loads";
import { SETTINGS_PAGES, renderSettingsPage, setExperimentShown } from "./settings-pages";
import { createSettingsOverview } from "./settings-overview";
import { createSkillSettings } from "./skills";
import { createSlackAgentSettings } from "./slack-agent-settings";
import { createSplitSettings } from "./split-settings";
import { createStorageDisk } from "./storage-disk";
import { createStorageSettings } from "./storage-settings";
import { settleReactWork } from "./settle-react";
import { createAlertSettings } from "./alert-settings";
import { createTelemetrySettings } from "./telemetry-settings";
import { createTimeLimitSettings } from "./time-limit-settings";
import { createItemLimitSettings } from "./item-limit-settings";
import { initializeWorkspaceAccess, showWorkspaceSettingsPage } from "./workspace";

const ENGINE = "http://127.0.0.1:8787";
const GLOBALS = [
  ...["window", "document", "location", "history", "sessionStorage"],
  ...["Element", "HTMLElement", "Event", "CustomEvent", "confirm"],
] as const;

const RESPONSES: Record<string, unknown> = {
  "/api/auth/session": {
    role: "admin",
    workspaceId: "w",
    csrfToken: "t",
    userId: "u",
    user: { name: "Ada", email: "ada@example.test" },
    workspaces: [{ id: "w", name: "Acme" }],
  },
  "/api/settings/mcp-servers": { servers: [] },
  "/api/settings/brief": { template: "", defaultTemplate: "", placeholders: [], projects: [] },
  "/api/settings/skills": { agents: [], limitBytes: 1024, skills: [] },
  "/api/settings/hooks": { events: [], agents: [], skills: [], limit: 20, hooks: [] },
  "/api/settings/linear-session": { detail: null, workspaceDefault: "standard" },
  "/api/workspaces/github-app": { configured: true },
  "/api/settings/merging": {
    default: { order: "queue", mainMoved: "overlap" },
    lanes: ["project"],
    noProject: "own",
    parallel: 3,
  },
  "/api/settings/splits": {
    enabled: true,
    maxSubIssues: 3,
    approvalsBeforeAuto: 2,
    approvedSplits: 1,
  },
  "/api/settings/planning": { enabled: false },
  "/api/settings/storage": {
    kind: "local",
    source: "settings",
    bucket: null,
    endpoint: null,
    region: null,
    accessKeyId: null,
    hasSecretAccessKey: false,
    hasSessionToken: false,
    closeoutLogRetentionDays: 30,
  },
  "/api/settings/alerts": { slack: { enabled: false }, muted: [], kinds: [] },
  "/api/settings/alerts/slack-channels": { channels: [] },
  "/api/settings/telemetry": {
    enabled: true,
    endpoint: "https://otel.example.test",
    protocol: "http/protobuf",
    headerName: "Authorization",
    environment: "",
    metrics: { enabled: true, intervalMinutes: 1, temporality: "delta", durations: "histogram" },
    alerts: { enabled: false, minSeverity: "warning", sendCleared: true },
    items: { enabled: true, scope: "all", includeRepositoryAndRunner: true },
    traces: { enabled: false, which: "all", detail: "stages_and_checks", slowHours: 4 },
    headerValue: "set",
    status: {
      error: null,
      metrics: { lastExportAt: null, failuresLastHour: 0 },
      logs: { lastExportAt: null, failuresLastHour: 0 },
      traces: { lastExportAt: null, failuresLastHour: 0 },
    },
  },
};

const MOUNTS: Record<string, () => { mount(root: HTMLElement, engine: string | null): void }> = {
  "agent-settings": () => createAgentSettings(() => {}),
  "skill-settings": createSkillSettings,
  "merge-settings": () => createMergeSettings(() => {}),
  "hook-settings": createHookSettings,
  "agent-account-settings": createAgentAccountSettings,
  "queue-settings": () => createQueueSettings(),
  "split-settings": createSplitSettings,
  "experimental-settings": createExperimentalSettings,
  "mcp-server-settings": () => createMcpServerSettings(),
  "slack-agent-settings": () => createSlackAgentSettings(),
  "storage-settings": createStorageSettings,
  "alert-settings": createAlertSettings,
  "telemetry-settings": createTelemetrySettings,
  "storage-disk-settings": createStorageDisk,
  "performance-settings": createPerformance,
  "issue-vm-settings": createIssueVmSettings,
  "closeout-settings": createCloseoutSettings,
  "runner-vm-keys": createRunnerVmKeys,
  "doctor-checks": createDoctorChecks,
  "time-limit-settings": createTimeLimitSettings,
  "item-limit-settings": createItemLimitSettings,
  "brief-settings": createBriefSettings,
  "settings-overview": createSettingsOverview,
};

const words = (text: string) =>
  text
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/ies$/, "y").replace(/s$/, ""));

function repeatsName(name: string, heading: string): boolean {
  const [a, b] = [words(name), words(heading)].sort((x, y) => x.length - y.length) as [
    string[],
    string[],
  ];
  return a.length > 0 && a.join(" ") === b.slice(b.length - a.length).join(" ");
}

function repeatedHeadings(document: Document): string[] {
  const title = document.querySelector("h1")?.textContent ?? "";
  return [...document.querySelectorAll("h2, h3")]
    .filter((heading) => !heading.closest("[hidden], .sr-only, dialog:not([open])"))
    .map((heading) => heading.textContent ?? "")
    .filter((heading) => repeatsName(title, heading))
    .map((heading) => `${title}: ${heading.trim()}`);
}

let window: Window;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;

beforeEach(() => {
  window = new Window({ url: `${ENGINE}/dashboard/settings` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window"
        ? window
        : name === "confirm"
          ? () => true
          : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  globalThis.fetch = (async (url: URL | string) => {
    const body = RESPONSES[new URL(String(url), ENGINE).pathname];
    return body === undefined
      ? Response.json({ error: "Not found" }, { status: 404 })
      : Response.json(body);
  }) as typeof fetch;
});

afterEach(async () => {
  await settleReactWork();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

test("no settings page repeats its title in a visible section heading", async () => {
  const document = window.document as unknown as Document;
  const repeats: string[] = [];
  setExperimentShown("slackAgent", true);
  for (const page of SETTINGS_PAGES) {
    document.body.innerHTML = `<main id="content"><div id="page-content">${renderSettingsPage(page.id)}</div><section id="workspace-access" hidden></section></main>`;
    expect(await initializeWorkspaceAccess(() => page.id)).toBe(true);
    document.querySelector("#page-content")!.innerHTML = renderSettingsPage(page.id);
    for (const [id, create] of Object.entries(MOUNTS)) {
      const root = document.querySelector<HTMLElement>(`#${id}`);
      if (root) create().mount(root, ENGINE);
    }
    mountRepositorySettings(ENGINE);
    settingsPageShown(page.id);
    showWorkspaceSettingsPage(page.id);
    await settleReactWork();
    expect(document.querySelector("h1")?.textContent).toBe(page.name);
    repeats.push(...repeatedHeadings(document));
    await unmountReactRoots();
    settingsPageShown(null);
  }
  setExperimentShown("slackAgent", false);
  expect(repeats).toEqual([]);
});

test("a section named like its page counts as a repeat in singular, plural or any case", () => {
  const document = window.document as unknown as Document;
  document.body.innerHTML =
    '<h1>Issue splits</h1><h2>Split</h2><h3>  ISSUE   SPLITS </h3><h2>Most sub-issues</h2><h2 class="sr-only">Splits</h2><div hidden><h3>Splits</h3></div>';
  expect(repeatedHeadings(document)).toEqual([
    "Issue splits: Split",
    "Issue splits: ISSUE   SPLITS",
  ]);
  document.body.innerHTML = "<h1>Telemetry</h1><h2>Telemetry</h2><h3>Destination</h3>";
  expect(repeatedHeadings(document)).toEqual(["Telemetry: Telemetry"]);
  document.body.innerHTML = "<h1>Repositories</h1><h2>Repository descriptions</h2>";
  expect(repeatedHeadings(document)).toEqual([]);
});
