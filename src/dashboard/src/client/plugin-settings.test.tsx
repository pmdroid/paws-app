import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { takePluginsNote } from "./plugin-requests";
import { mountPluginPage } from "./plugin-settings";
import { unmountReactRoots } from "./react-roots";
import {
  renderSettingsPage,
  setPersonalAgents,
  setSettingsAdmin,
  workspacePays,
} from "./settings-pages";
import { settleReactWork } from "./settle-react";

const ENGINE = "https://paws.example.test";
const GLOBALS = [
  "window",
  "document",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "requestAnimationFrame",
] as const;
const host = globalThis as Record<string, unknown>;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
const harbor = {
  id: "vm-provider:harbor",
  version: "1.2.0",
  label: "Harbor Cloud",
  schemaVersion: 1,
  scope: "workspace",
  schema: {
    type: "object",
    required: ["profile"],
    properties: {
      network: { type: "boolean" },
      profile: {
        type: "string",
        oneOf: [
          { const: "low", title: "Ubuntu · Low capacity" },
          { const: "high", title: "Ubuntu · High capacity" },
        ],
      },
      snapshot: { type: "string" },
    },
  },
  fields: [
    { id: "snapshot", label: "Issue VM snapshot", help: "Leave empty for the usual image." },
    { id: "profile", label: "Approved profile" },
    { id: "network", label: "Use the managed network", scope: "installation" },
  ],
  restartRequired: false,
  repositoryKeys: [] as string[],
  canEdit: true,
  secrets: [{ id: "token", label: "Harbor token" }],
  revision: 4,
  workspace: { snapshot: "nightly", network: false } as Record<string, unknown>,
  defaults: { profile: "low" } as Record<string, unknown>,
  bindings: [] as object[],
  actions: [] as object[],
  canCheck: false,
  problem: undefined as string | undefined,
};
type State = "running" | "waiting_for_restart" | "failed" | "turned_off" | "off";
type Page = typeof harbor & {
  package?: string;
  state?: State;
  reason?: string;
  runningVersion?: string | null;
  probeFolders?: { id: string; label: string }[];
  defaultProvider?: { current: string; choices: { id: string; label: string }[] };
  ownSettings?: boolean;
  servers?: boolean;
  repository?: object;
  worksWith?: object[];
};
let window: Window;
let entries: Page[];
let switches: object | undefined;
let health: Record<string, object>;
let log: object[];
let opened: string[];
let calls: { method: string; path: string; body: unknown }[];
let refusal: string | null;
let packages: object;
let rowAnswer: { status: number; body: object };
type Place = { id: string; name: string };
type NewIssuePlace = {
  connection: string;
  revision: number;
  chosen: Place | null;
  elsewhere: string | null;
  places: Place[];
};
let newIssuePlace: NewIssuePlace | null;

beforeEach(() => {
  window = new Window({ url: `${ENGINE}/dashboard/workspace/plugins/vm-provider/harbor` });
  for (const name of GLOBALS) {
    saved.set(name, host[name]);
    host[name] = name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  entries = [harbor];
  packages = {};
  calls = [];
  refusal = null;
  newIssuePlace = null;
  switches = undefined;
  health = {};
  log = [];
  opened = [];
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const { pathname, search } = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: pathname + search, body });
    if (pathname === "/api/agents")
      return Response.json({
        agents: [
          {
            id: "editor",
            label: "Editor",
            signIns: [
              {
                id: "plan",
                provider: "north",
                label: "North plan",
                description: "Use a subscription",
              },
              {
                id: "other",
                provider: "south",
                label: "Other plan",
                description: "Another subscription",
              },
            ],
            models: [{ id: "fast", label: "Fast model", efforts: ["low", "high"] }],
          },
        ],
      });
    if (pathname === "/api/runners/agent-accounts/payer")
      return Response.json({
        payer: workspacePays() ? "workspace" : "member",
        keys: [
          {
            name: "north",
            label: "North",
            saved: false,
            agents: ["Editor"],
            state: "missing",
            key: {
              label: "North API key",
              description: "Metered access",
              link: { label: "Get a key", url: "https://north.example/" },
            },
          },
        ],
      });
    if (pathname === "/api/settings/plugin-packages")
      return Response.json({
        ...{ canInstall: true, stops: "at_restart" },
        plugins: [{ package: "@acme/paws-harbor", rows: 1200 }],
        ...packages,
      });
    if (pathname === "/api/settings/new-issue-place") {
      if (method === "GET") return Response.json(newIssuePlace);
      if (refusal) return Response.json({ error: refusal }, { status: 409 });
      const chosen = newIssuePlace!.places.find(({ id }) => id === body.placeId) ?? null;
      newIssuePlace = { ...newIssuePlace!, chosen, elsewhere: null, revision: 8 };
      return Response.json({ revision: 8 });
    }
    if (pathname === "/api/settings/probes/collect")
      return Response.json(rowAnswer.body, { status: rowAnswer.status });
    if (pathname === "/api/settings/plugins/values")
      return Response.json(rowAnswer.body, { status: rowAnswer.status });
    if (pathname !== "/api/settings/plugins") return Response.json({});
    if (search === "?health=1") return Response.json({ health });
    if (search.startsWith("?log=")) return Response.json({ log });
    if (method === "POST")
      return Response.json({ state: "working", facts: [{ name: "key", text: "Accepted" }] });
    if (method === "PUT") {
      if (refusal) return Response.json({ error: refusal }, { status: 409 });
      if (!body.values) return Response.json({ status: 200 });
      entries = entries.map((entry) => ({
        ...entry,
        revision: entry.revision + 1,
        workspace: body.values,
      }));
    }
    return Response.json({ entries, switches });
  }) as typeof fetch;
});

afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  setSettingsAdmin(true);
  setPersonalAgents(true, true);
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) host[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const text = () => document.body.textContent ?? "";
const shows = (part: string) => waitFor(() => text().includes(part), { what: part });
const control = <T extends HTMLElement>(label: string) =>
  document.querySelector<T & HTMLInputElement>(`#plugin-page [aria-label="${label}"]`)!;
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("#plugin-page button")].find(
    (entry) => entry.textContent === label,
  );
const shownValue = (key: string) =>
  document.querySelector(`#plugin-page [data-plugin-value="${key}"]`)?.textContent;
const status = () => document.querySelector("#plugin-status")!.textContent;
const puts = () => calls.filter(({ method }) => method === "PUT").map(({ body }) => body);
const change = async (label: string, value: string) => {
  const field = control(label);
  field.focus();
  const prototype = field.tagName === "SELECT" ? window.HTMLSelectElement : window.HTMLInputElement;
  Object.getOwnPropertyDescriptor(prototype.prototype, "value")!.set!.call(field, value);
  const event =
    field.tagName === "SELECT"
      ? new window.Event("change", { bubbles: true })
      : new window.KeyboardEvent("keyup", { bubbles: true });
  field.dispatchEvent(event as never);
  await settleReactWork();
};
async function open(id = harbor.id) {
  setSettingsAdmin(true);
  document.body.innerHTML = `${renderSettingsPage("plugins", id)}<div id="page-chrome"></div>`;
  const root = document.querySelector<HTMLElement>("#plugin-page")!;
  mountPluginPage(root, ENGINE, (path) => opened.push(path));
  await waitFor(() => !text().includes("Loading the plugin’s settings…"), { what: "settings" });
  await settleReactWork();
}

test("a plugin's page shows its settings with the plugin's own labels, order, help and choices", async () => {
  await open();
  expect(document.querySelector("h1")?.textContent).toBe("Harbor Cloud");
  expect(document.querySelector("#plugin-head a")?.getAttribute("href")).toBe("/workspace/plugins");
  const shown = [...document.querySelectorAll("#plugin-page fieldset [aria-label]")].map((field) =>
    field.getAttribute("aria-label"),
  );
  expect(shown).toEqual(["Issue VM snapshot", "Approved profile", "Use the managed network"]);
  expect(control("Issue VM snapshot").value).toBe("nightly");
  expect(
    document.querySelector('[data-settings-help="Issue VM snapshot"] [role="tooltip"]')
      ?.textContent,
  ).toBe("Leave empty for the usual image.");
  expect(text()).toContain("Workspace setting.");
  expect(text()).toContain("Applies to every workspace of this Paws.");
  const profile = control<HTMLSelectElement>("Approved profile") as unknown as HTMLSelectElement;
  expect([...profile.options].map((option) => option.textContent)).toEqual([
    "Choose a value",
    "Ubuntu · Low capacity",
    "Ubuntu · High capacity",
  ]);
  expect(profile.value).toBe("0");
  expect(button("Save settings")).toBeUndefined();
});

test("a setting a repository can change says so and shows no repository or its value", async () => {
  entries = [{ ...harbor, repositoryKeys: ["profile"] }];
  await open();
  const note = "A repository can set its own value in .agents/paws.yaml.";
  expect(text().split(note)).toHaveLength(2);
  const row = control("Approved profile").closest(".ds-setting")!;
  expect(row.querySelector('[role="tooltip"]')?.textContent).toContain(note);
  expect(row.querySelector(".ds-hint")?.textContent).toBe("Plugin default.");
  expect(document.querySelector("#plugin-repository")).toBeNull();
  expect(document.querySelectorAll("#plugin-page select")).toHaveLength(1);
  expect(calls.map(({ path }) => path)).toContain("/api/settings/plugins");
  expect(calls.some(({ path }) => path.includes("repository="))).toBe(false);
});

test("a save sends the revision the page read, the changed values and only a typed secret", async () => {
  entries = [{ ...harbor, restartRequired: true }];
  await open();
  expect(control("Harbor token").type).toBe("password");
  await change("Issue VM snapshot", "weekly");
  await change("Approved profile", "1");
  button("Save settings")!.click();
  await shows("Settings saved. Restart Paws to apply them.");
  const values = { snapshot: "weekly", network: false, profile: "high" };
  expect(puts()).toEqual([{ id: harbor.id, expectedRevision: 4, values }]);
  await change("Harbor token", " synthetic-token ");
  button("Save settings")!.click();
  await waitFor(() => puts().length === 2, { what: "second save" });
  await settleReactWork();
  expect(puts()[1]).toEqual({
    id: harbor.id,
    expectedRevision: 5,
    values,
    secrets: { token: "synthetic-token" },
  });
  await waitFor(() => control("Harbor token").value === "", { what: "cleared secret" });
  expect(document.body.innerHTML).not.toContain("synthetic-token");
});

test("a stale revision shows the reason, keeps the edit and offers a reload", async () => {
  refusal = "Settings changed. Reload the page and try again.";
  await open();
  await change("Issue VM snapshot", "weekly");
  button("Save settings")!.click();
  await shows(refusal);
  expect(control("Issue VM snapshot").value).toBe("weekly");
  entries = [{ ...harbor, revision: 9, workspace: { snapshot: "monthly" } }];
  button("Reload")!.click();
  await waitFor(() => control("Issue VM snapshot").value === "monthly", { what: "reload" });
  expect(document.querySelector("#plugin-page [role=alert]")).toBeNull();
});

test("a VM provider's page connects, replaces and removes its key", async () => {
  const slot = { id: "token", label: "Harbor key", help: "Paste it." };
  entries = [{ ...harbor, secrets: [], bindings: [{ ...slot, version: 0 }] }];
  await open();
  expect(
    document.querySelector('[data-settings-help="Harbor key"] [role="tooltip"]')?.textContent,
  ).toBe("Paste it.");
  expect(text()).toContain("Not saved yet.");
  await change("Harbor key", "harbor-synthetic");
  entries = [{ ...harbor, secrets: [], bindings: [{ ...slot, version: 1 }] }];
  button("Save")!.click();
  await waitFor(() => button("Replace") !== undefined, { what: "a saved key" });
  expect(text()).toContain("Paws never shows a saved secret again.");
  expect(control("Harbor key").value).toBe("");
  button("Remove")!.click();
  await settleReactWork();
  const { id } = harbor;
  expect(calls.filter(({ method }) => method !== "GET")).toEqual([
    {
      method: "POST",
      path: "/api/settings/plugins",
      body: { id, slot: "token", version: 0, secret: "harbor-synthetic" },
    },
    { method: "DELETE", path: "/api/settings/plugins", body: { id, slot: "token", version: 1 } },
  ]);
  expect(calls.some(({ path }) => path === "/api/settings/vm-providers")).toBe(false);
});

const LOGS = "extension:logs";
const line = (state: string, more: object = {}) => ({
  ...{ key: `${LOGS}#eu`, with: LOGS, label: "Logs", for: "Reads the logs." },
  ...{ optional: true, skipped: false, state, ...more },
});
const lineOf = (key = `${LOGS}#eu`) => document.querySelector(`[data-work-line="${key}"]`)!;
const steps = () =>
  [...lineOf().querySelectorAll("a, button")].map((step) => [
    step.textContent,
    step.getAttribute("href"),
  ]);

test("the checklist offers one step per line, and a skipped line can come back", async () => {
  const page = `/workspace/plugins/extension/logs`;
  const cases: [object, (string | null)[][], string][] = [
    [line("ready"), [], "Ready"],
    [line("key", { text: "Save the key." }), [["Add the key", page]], "Save the key."],
    [line("change", { text: "Choose a tool." }), [["Open", page]], "Choose a tool."],
    [line("unfit", { text: "The list is full." }), [["Open", page]], "The list is full."],
    [line("test"), [["Test", null]], "Optional."],
    [line("helpers", { optional: false }), [["Set up helpers", "/workspace/helpers"]], "Needed."],
    [line("restart"), [], "Installed. Starts after a restart."],
  ];
  for (const [one, wanted, said] of cases) {
    entries = [{ ...harbor, worksWith: [one] }];
    await open();
    expect(steps().filter(([label]) => label !== "Skip")).toEqual(wanted);
    expect(document.querySelector("[data-works-with]")!.textContent).toContain(said);
    await unmountReactRoots();
  }
  entries = [{ ...harbor, worksWith: [line("test", { skipped: true })] }];
  await open();
  expect(steps()).toEqual([["Bring back", null]]);
  entries = [{ ...harbor, worksWith: [line("test")] }];
  button("Bring back")!.click();
  await waitFor(() => button("Skip") !== undefined, { what: "the line" });
  expect(puts()).toEqual([{ id: harbor.id, line: `${LOGS}#eu`, skipped: false }]);
});

test("the checklist installs, turns on and tests the other plugin only on a press", async () => {
  const logs = { ...{ id: "logs", kind: "extension", label: "Logs" }, package: "@acme/paws-logs" };
  packages = { moved: [], available: [{ ...logs, version: "1.0.0", source: "clone" }] };
  switches = { revision: 7, entries: [{ id: LOGS, label: "Logs", enabled: false }] };
  entries = [{ ...harbor, worksWith: [line("install")] }];
  await open();
  await waitFor(() => button("Install") !== undefined, { what: "its package" });
  expect(calls.every(({ method }) => method === "GET")).toBe(true);
  entries = [{ ...harbor, worksWith: [line("turn_on")] }];
  button("Install")!.click();
  await waitFor(() => button("Turn on") !== undefined, { what: "the next step" });
  entries = [{ ...harbor, worksWith: [line("test")] }];
  button("Turn on")!.click();
  await waitFor(() => button("Test") !== undefined, { what: "the test" });
  entries = [{ ...harbor, worksWith: [line("ready")] }];
  button("Test")!.click();
  await waitFor(() => steps().length === 0, { what: "a ready line" });
  expect(calls.filter(({ method }) => method !== "GET")).toEqual([
    {
      ...{ method: "POST", path: "/api/settings/plugin-packages" },
      body: { package: "@acme/paws-logs", source: "clone" },
    },
    {
      ...{ method: "PUT", path: "/api/settings/plugins" },
      body: { id: LOGS, enabled: true, expectedRevision: 7 },
    },
    { method: "POST", path: "/api/settings/plugins", body: { id: LOGS } },
  ]);
});

test("a plugin without a known package says to install it from a file", async () => {
  packages = { moved: [], available: [] };
  entries = [{ ...harbor, worksWith: [line("install")] }];
  await open();
  await shows("Paws knows no package for it");
  expect(button("Install")).toBeUndefined();
});

test("Add fills in the entry once, keeps the others, and only Save settings saves it", async () => {
  const eu = { id: "eu", url: "https://eu.logs.example" };
  const us = { id: "us", url: "https://us.logs.example" };
  const servers = {
    type: "array",
    items: { type: "object", properties: { id: { type: "string" }, url: { type: "string" } } },
  };
  const logs = {
    ...{ ...harbor, id: LOGS, label: "Logs", workspace: { servers: [us] }, defaults: {} },
    ...{ secrets: [], schema: { type: "object", properties: { servers } } },
  } as unknown as Page;
  const asking = {
    ...harbor,
    worksWith: [line("add", { add: { list: "servers", value: eu } })],
  };
  entries = [asking, logs];
  await open();
  const [label, href] = steps()[0] as [string, string];
  expect(label).toBe("Add");
  expect(href).toStartWith("/workspace/plugins/extension/logs#add=");
  expect(href).not.toContain("eu.logs.example");
  await unmountReactRoots();

  window.location.href = ENGINE + "/dashboard" + href;
  await open(LOGS);
  await shows("Filled in “eu” for Harbor Cloud.");
  expect(window.location.hash).toBe("");
  expect(puts()).toEqual([]);
  button("Save settings")!.click();
  await waitFor(() => puts().length === 1, { what: "the save" });
  expect(puts()[0]).toMatchObject({ id: LOGS, values: { servers: [us, eu] } });
  await unmountReactRoots();

  // Why: The same link again, once the entry is there.
  entries = [{ ...asking, worksWith: [line("key", { text: "Save the key of “eu”." })] }, logs];
  window.location.href = ENGINE + "/dashboard" + href;
  await open(LOGS);
  await shows("Save the key of “eu”.");
  expect(button("Save settings")).toBeUndefined();
});

const states: [State, Partial<Page>, string][] = [
  ["running", {}, "Running"],
  ["off", {}, "Off"],
  ["failed", { reason: "The plugin took too long to start." }, "Failed to start"],
  ["waiting_for_restart", { runningVersion: "1.1.0" }, "Starts after a restart"],
];
test.each(states)(
  "a plugin that is %s opens its page and its values can be saved",
  async (state, more, label) => {
    entries = [{ ...harbor, package: "@acme/paws-harbor", state, ...more }];
    await open();
    expect(document.querySelector("h1")?.textContent).toBe("Harbor Cloud");
    expect(status()).toContain(label);
    if (state === "off") expect(status()).toContain("Paws was started with PAWS_PLUGINS=off.");
    if (more.reason) expect(status()).toContain(more.reason);
    if (more.runningVersion) expect(status()).toContain("Version 1.1.0 is running until then.");
    await change("Issue VM snapshot", "weekly");
    button("Save settings")!.click();
    await shows("Settings saved.");
    expect(puts()).toHaveLength(1);
  },
);

test("the parts of a plugin's page keep their order", async () => {
  health = { "extension:sample": { state: "attention", checkedAt: null, text: "Two tools." } };
  entries = [
    {
      ...harbor,
      id: "extension:sample",
      label: "Sample tools",
      package: "@acme/paws-sample",
      state: "running",
      canCheck: true,
      servers: true,
      bindings: [{ id: "key", label: "Sample key", version: 0 }],
    },
  ];
  log = [
    {
      id: 2,
      actorId: "admin",
      actorName: "Mara",
      action: "settings.plugins",
      subject: "Updated settings of extension:sample",
      createdAt: 1,
    },
  ];
  await open("extension:sample");
  await shows("Remove Sample tools");
  await shows("Updated settings");
  const place = (part: string) => {
    expect(text()).toContain(part);
    return text().indexOf(part);
  };
  const facts = document.querySelector("[data-ws-summary]")!;
  expect(facts.querySelector("h2")?.textContent).toBe("Sample tools");
  expect(facts.querySelector(".ws-facts")?.textContent).toContain("Version1.2.0");
  expect(facts.querySelector(".plugin-address")?.textContent).toBe("@acme/paws-sample");
  const places = [
    "Sample tools",
    "Running",
    "Needs attention",
    "Test and refresh tools",
    "Sample key",
    "Issue VM snapshot",
    "Updated settings",
    "Remove Sample tools",
  ].map(place);
  expect(places).toEqual(places.toSorted((a, b) => a - b));
  expect(status()).toContain("Two tools.");
  expect(text()).toContain("Mara");
  document.querySelector<HTMLButtonElement>("#plugin-status button")!.click();
  await shows("key · Accepted");
});

test("a plugin without settings says so and shows its health", async () => {
  health = { "exporter:sample": { state: "working", checkedAt: null } };
  entries = [{ ...harbor, id: "exporter:sample", schema: false as never, fields: [], secrets: [] }];
  await open("exporter:sample");
  await waitFor(() => status()?.includes("Working"), { what: "health" });
  expect(text()).toContain("This plugin has no settings.");
});

test("a plugin's page says what is wrong and what to do, in the plugin's words", async () => {
  health = {
    [harbor.id]: {
      state: "attention",
      checkedAt: null,
      text: "Nothing arrived for an hour",
      fix: "Turn the webhook on again.",
    },
  };
  await open();
  await waitFor(() => status()?.includes("Nothing arrived"), { what: "health" });
  expect(status()).toContain("Nothing arrived for an hour. Turn the webhook on again.");
});

test("a plugin that keeps its own settings says why they don't show", async () => {
  entries = [
    { ...harbor, schema: false as never, fields: [], secrets: [], state: "off", ownSettings: true },
  ];
  await open();
  expect(text()).toContain("This plugin stores its settings itself");
  expect(text()).not.toContain("This plugin has no settings.");
});

test("an admin turns a plugin on from its page", async () => {
  switches = {
    revision: 2,
    entries: [{ id: "extension:sample", label: "Sample tools", enabled: false }],
  };
  entries = [{ ...harbor, id: "extension:sample" }];
  await open("extension:sample");
  expect(status()).toContain("Off for this workspace.");
  document.querySelector<HTMLInputElement>("#plugin-status [role=switch]")!.click();
  await waitFor(() => puts().length === 1, { what: "the switch" });
  expect(puts()).toEqual([{ id: "extension:sample", enabled: true, expectedRevision: 2 }]);
});

test("an admin allows a plugin's tools to change things", async () => {
  const id = "extension:findings";
  const changes = { allowed: false, tools: ["file_issue"] };
  switches = { revision: 2, entries: [{ id, label: "Findings", enabled: true, changes }] };
  entries = [{ ...harbor, id }];
  await open(id);
  expect(status()).toContain("Lets the coding agent use file_issue");
  document.querySelector<HTMLInputElement>('[aria-label="Allow changes by Findings"]')!.click();
  await waitFor(() => puts().length === 1, { what: "the switch" });
  expect(puts()).toEqual([{ id, changes: true, expectedRevision: 2 }]);
});

test("the address of a removed plugin opens the Plugins page with a note", async () => {
  entries = [];
  await open();
  await waitFor(() => opened.length === 1, { what: "the Plugins page" });
  expect(opened).toEqual(["/workspace/plugins"]);
  expect(takePluginsNote()).toBe("harbor isn’t installed.");
});

test("removing a plugin asks first and then opens the Plugins page with a note", async () => {
  entries = [
    { ...harbor, package: "@acme/paws-harbor", state: "running", runningVersion: "1.2.0" },
  ];
  await open();
  await waitFor(() => button("Remove"), { what: "removal" });
  button("Remove")!.click();
  await settleReactWork();
  expect(document.body.textContent).toContain("Also delete its data (1,200 rows)");
  document.querySelector<HTMLInputElement>(".plugin-removal input")!.click();
  await settleReactWork();
  button("Remove Harbor Cloud")!.click();
  await waitFor(() => opened.length === 1, { what: "the Plugins page" });
  expect(calls.filter(({ method }) => method === "DELETE")).toEqual([
    {
      method: "DELETE",
      path: "/api/settings/plugin-packages",
      body: { package: "@acme/paws-harbor", deleteData: true },
    },
  ]);
  expect(takePluginsNote()).toBe("Harbor Cloud is removed. It keeps running until Paws restarts.");
});

test("a setting the form can't draw says so and leaves the other parts and its value", async () => {
  const properties = { ...harbor.schema.properties, rules: { type: ["object", "null"] } };
  entries = [
    {
      ...harbor,
      schema: { ...harbor.schema, properties } as never,
      workspace: { snapshot: "nightly", rules: null },
      actions: [{ id: "test", label: "Test connection", kind: "check" }],
      bindings: [{ id: "key", label: "Access key", version: 0 }],
    },
  ];
  await open();
  expect(text()).toContain("Paws can’t show this setting in a form.");
  expect(document.querySelector("#plugin-status button")?.textContent).toBe("Test connection");
  expect(control("Access key").type).toBe("password");
  await change("Issue VM snapshot", "weekly");
  button("Save settings")!.click();
  await shows("Settings saved.");
  expect(puts()).toMatchObject([{ values: { snapshot: "weekly", rules: null } }]);
});

test("settings that no longer fit say so and can be saved again as they are", async () => {
  entries = [{ ...harbor, problem: "Check them and save." }];
  await open();
  expect(text()).toContain("Check them and save.");
  button("Save settings")!.click();
  await waitFor(() => puts().length === 1, { what: "save" });
  expect(puts()[0]).toMatchObject({ expectedRevision: 4, values: harbor.workspace });
});

test("settings Paws can't read show no Save", async () => {
  entries = [{ ...harbor, canEdit: false, problem: "Paws can’t read the saved settings." }];
  await open();
  expect(text()).toContain("Paws can’t read the saved settings.");
  expect(shownValue("snapshot")).toBe("nightly");
  expect(button("Save settings")).toBeUndefined();
});

test("a repository's row says what is wrong, checks again and has a plain switch", async () => {
  const changed = "The connection has changed.";
  const waits = "Starts after a restart.";
  const web = { repository: "acme/web", revision: 2, values: { take: true, label: "ready" } };
  const docs = { repository: "acme/docs", revision: 0, values: {} };
  entries = [
    {
      ...harbor,
      repository: {
        schema: {
          type: "object",
          properties: { take: { type: "boolean" }, label: { type: "string" } },
        },
        fields: [
          { id: "take", label: "Take issues", scope: "repository" },
          { id: "label", label: "Start label", scope: "repository", workspaceDefault: true },
        ],
        defaults: { take: false, label: "paws" },
        rows: [{ ...web, note: changed, checkAgain: true }, docs],
      },
    },
  ];
  await open();
  const cells = () =>
    [...document.querySelectorAll("[data-repository-value]")].map((cell) => cell.textContent);
  const click = async (label: string) => {
    control(label).click();
    await settleReactWork();
  };
  expect(cells()).toEqual(["On", "ready", "Off", "Workspace default"]);
  expect(text()).toContain(changed);
  expect(control("Check acme/docs again")).toBeNull();

  const error = "The App needs access to Issues.";
  rowAnswer = { status: 400, body: { error } };
  await click("Check acme/web again");
  await shows(error);
  expect(text()).toContain(changed);
  rowAnswer = { status: 200, body: { saved: true, ...web, revision: 3, note: waits } };
  await click("Check acme/web again");
  await shows(waits);
  for (const gone of [changed, error]) expect(text()).not.toContain(gone);
  expect(control("Check acme/web again")).toBeNull();
  const again = { pluginId: harbor.id, repository: "acme/web", expectedRevision: 2 };
  expect(puts()).toEqual([
    { ...again, values: web.values },
    { ...again, values: web.values },
  ]);

  await click("Edit acme/docs");
  expect(control("Take issues").type).toBe("checkbox");
  await click("Take issues");
  rowAnswer = { status: 400, body: { error } };
  button("Save")!.click();
  await shows(error);
  expect(cells().slice(2)).toEqual(["Off", "Workspace default"]);
  button("Cancel")!.click();
  await settleReactWork();
  const row = [...document.querySelectorAll("#plugin-page tr")].at(-1)!;
  expect(row.querySelector("[role=alert]")!.textContent).toBe(error);
  expect(puts().at(-1)).toMatchObject({ repository: "acme/docs", values: { take: true } });
});

for (const width of [1440, 390])
  test(`repository collection and selection at ${width}px clears private details when access changes`, async () => {
    window.happyDOM.setWindowSize({ width, height: 900 });
    const entry = {
      ...harbor,
      id: "agent-tool:rules",
      probeFolders: [{ id: "local:demo", label: "Demo folder" }],
    };
    entries = [entry];
    await open(entry.id);
    expect(button("Collect")!.disabled).toBeTrue();
    rowAnswer = { status: 200, body: { message: "No saved suggestions." } };
    await change("Rules repository", "local:demo");
    await shows("No saved suggestions.");
    rowAnswer = { status: 202, body: { message: "Collecting rules." } };
    button("Collect")!.click();
    await shows("Collecting rules.");
    expect(button("Collect")!.disabled).toBeTrue();
    const collection = {
      id: "saved",
      revision: 2,
      main: "0123456789abcdef",
      included: 4,
      omitted: 2,
      candidates: ["one", "two"].map((id) => ({
        id,
        summary: "Check " + id,
        decidable: true,
        sources: [{ source: "S1", url: "AGENTS.md", quote: "Private quote" }],
      })),
    };
    rowAnswer = { status: 200, body: { message: "Failed. Saved result follows.", collection } };
    button("Refresh")!.click();
    await shows("Private quote");
    expect(text()).toContain("0123456789ab");
    expect(text()).toContain("4 sources included");
    expect(button("Keep selected rules")!.disabled).toBeTrue();
    for (const box of document.querySelectorAll<HTMLInputElement>(
      "#plugin-page .settings-stack label input[type=checkbox]",
    )) {
      box.click();
      await settleReactWork();
    }
    rowAnswer = {
      status: 200,
      body: {
        message: "Started work",
        collection: { ...collection, itemId: "work", kept: ["one", "two"] },
      },
    };
    button("Keep selected rules")!.click();
    await shows("Work item work");
    expect(calls.at(-1)?.body).toEqual({
      action: "keep",
      repository: "local:demo",
      id: "saved",
      revision: 2,
      keep: ["one", "two"],
    });
    rowAnswer = { status: 403, body: { error: "Access changed." } };
    button("Refresh")!.click();
    await shows("Access changed.");
    expect(text()).not.toContain("Private quote");
    expect(text()).not.toContain("Work item work");
  });

test("the installed agent lists its real models, provider and payment settings", async () => {
  entries = [
    {
      ...harbor,
      id: "agent-provider:editor",
      label: "Editor",
      defaultProvider: { current: "north", choices: [{ id: "north", label: "North" }] },
    },
    { ...harbor, id: "inference-provider:north", label: "North" },
  ];
  await open("agent-provider:editor");
  await shows("Fast model");
  expect(status()).toContain("Supported models");
  expect(status()).toContain("Personal sign-in");
  expect(status()).toContain("low · high");
  expect(
    document.querySelector('#plugin-status a[href="/workspace/plugins/inference-provider/north"]')
      ?.textContent,
  ).toContain("Provider settings");
  expect(
    document.querySelector('#plugin-status a[href="/workspace/agent-accounts"]')?.textContent,
  ).toContain("Accounts & payment");
});

test("workspace-paid plugins show the payer without offering personal sign-in", async () => {
  setPersonalAgents(false);
  entries = [{ ...harbor, id: "inference-provider:north", label: "North" }];
  await open("inference-provider:north");
  await shows("Workspace pays");
  expect(status()).toContain("Accounts & payment");
  expect(status()).not.toContain("Your agent accounts");
});

for (const shared of [true, false]) {
  test(`provider billing loads its own plans on demand and offers key editing only when workspace pays (${shared})`, async () => {
    setPersonalAgents(!shared);
    entries = [{ ...harbor, id: "inference-provider:north", label: "North" }];
    await open("inference-provider:north");
    await shows("Sign-in and billing");
    expect(calls.some(({ path }) => path.endsWith("/payer"))).toBeFalse();
    const billing = document.querySelector<HTMLDetailsElement>("#plugin-status .provider-billing")!;
    billing.open = true;
    billing.dispatchEvent(new window.Event("toggle") as never);
    await shows("North plan");
    expect(billing.textContent).toContain("North API key");
    expect(billing.textContent).not.toContain("Other plan");
    expect(billing.textContent).not.toContain("Who pays");
    const add = billing.querySelector<HTMLButtonElement>('[data-key-action="add"]');
    expect(Boolean(add)).toBe(shared);
    if (shared) {
      add!.click();
      await shows("Save key");
      expect(
        billing.querySelector('form[data-provider-key="north"] input[type="password"]'),
      ).toBeTruthy();
    }
    expect(puts()).toEqual([]);
  });
}

test("a plugin that Paws turned off says why, and an admin turns it on again", async () => {
  const reason = "Paws turned this version off, because it kept Paws from working.";
  entries = [{ ...harbor, package: "@acme/paws-harbor", state: "turned_off", reason }];
  await open();
  expect(status()).toContain("Turned off by Paws");
  expect(status()).toContain(reason);
  entries = [{ ...harbor, package: "@acme/paws-harbor", state: "running" }];
  const turnOn = [...document.querySelectorAll<HTMLButtonElement>("#plugin-status button")].find(
    ({ textContent }) => textContent === "Turn on again",
  );
  turnOn!.click();
  await waitFor(() => status().includes("Running"), { what: "the plugin runs" });
  expect(calls).toContainEqual({
    method: "PATCH",
    path: "/api/settings/plugin-packages",
    body: { package: "@acme/paws-harbor" },
  });
  expect(status()).not.toContain("Turn on again");
});

test("an admin chooses the place for new issues on a tracker's page, and the page reads it again", async () => {
  const orbit = { ...harbor, id: "issue-provider:orbit", label: "Orbit" };
  entries = [orbit];
  const label = "Place for new issues";
  const select = async (value: string) => {
    const row = [...document.querySelectorAll("#plugin-page .ds-setting")].find((entry) =>
      entry.textContent?.startsWith(label),
    )!;
    const field = row.querySelector("select")!;
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!.call(
      field,
      value,
    );
    field.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
    await settleReactWork();
  };
  // Why: A tracker that isn't connected has no places.
  await open(orbit.id);
  expect(text()).not.toContain(label);

  const places = [
    { id: "eng", name: "Engineering" },
    { id: "art", name: "Art" },
  ];
  newIssuePlace = { connection: "c", revision: 7, chosen: null, elsewhere: "Quill", places };
  await open(orbit.id);
  await shows(label);
  expect(text()).toContain("New issues go to Quill now.");
  const reads = calls.filter(({ path }) => path === "/api/settings/plugins").length;
  await select("art");
  await waitFor(() => !text().includes("Quill"), { what: "the new choice" });
  expect(puts()).toEqual([
    { source: "orbit", connection: "c", placeId: "art", expectedRevision: 7 },
  ]);
  expect(calls.filter(({ path }) => path === "/api/settings/plugins").length).toBe(reads + 1);

  newIssuePlace = { ...newIssuePlace!, places: places.slice(0, 1) };
  await open(orbit.id);
  await shows("Art · gone");
  refusal = "The place changed.";
  await select("");
  await shows("The place changed.");
  expect(puts().at(-1)).toMatchObject({ placeId: null, expectedRevision: 8 });
});
