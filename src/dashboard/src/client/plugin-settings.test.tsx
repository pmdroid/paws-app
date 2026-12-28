import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { mountPluginPage } from "./plugin-settings";
import { unmountReactRoots } from "./react-roots";
import { createRunnerVmKeys } from "./runner-vm-keys";
import { renderSettingsPage, setSettingsAdmin } from "./settings-pages";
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
  canCheck: false,
  problem: undefined as string | undefined,
};
let window: Window;
let entries: (typeof harbor)[];
let providers: object[];
let admin: boolean;
let calls: { method: string; path: string; body: unknown }[];
let refusal: string | null;

beforeEach(() => {
  window = new Window({ url: `${ENGINE}/dashboard/workspace/plugins/vm-provider/harbor` });
  for (const name of GLOBALS) {
    saved.set(name, host[name]);
    host[name] = name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  entries = [harbor];
  providers = [];
  admin = true;
  calls = [];
  refusal = null;
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const { pathname, search } = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: pathname + search, body });
    if (pathname === "/api/settings/vm-providers")
      return Response.json({
        plugins: providers,
        nextCheckAt: null,
        network: {
          active: "direct",
          choices: ["direct", "example"],
          settings: { network: "direct", direct: { private: [], preview_host: null } },
          check: { ok: true, detail: "Direct" },
        },
      });
    if (pathname !== "/api/settings/plugins") return Response.json({});
    if (method === "PUT") {
      if (refusal) return Response.json({ error: refusal }, { status: 409 });
      entries = entries.map((entry) => ({
        ...entry,
        revision: entry.revision + 1,
        workspace: body.values,
      }));
    }
    return Response.json({ admin, entries });
  }) as typeof fetch;
});

afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  setSettingsAdmin(true);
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
  setSettingsAdmin(admin);
  document.body.innerHTML = `${renderSettingsPage("plugins", id)}<div id="page-chrome"></div>`;
  const root = document.querySelector<HTMLElement>("#plugin-page")!;
  mountPluginPage(root, ENGINE, createRunnerVmKeys());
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
  expect(text()).toContain("Leave empty for the usual image. Workspace setting.");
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
  expect(text()).toContain(`Plugin default. ${note}`);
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

test("a member sees the values without a form", async () => {
  admin = false;
  await open();
  expect(control("Issue VM snapshot").value).toBe("nightly");
  expect(control("Issue VM snapshot").closest("fieldset")!.disabled).toBe(true);
  expect(control("Harbor token")).toBeNull();
  expect(button("Reset")).toBeUndefined();
  expect(text()).toContain("View only. Ask a workspace admin to change these settings.");
  expect(calls.map(({ path }) => path)).toEqual(["/api/settings/plugins"]);
});

test("an admin who can't change installation settings sees them read-only", async () => {
  entries = [{ ...harbor, canEdit: false }];
  await open();
  expect(control("Issue VM snapshot").closest("fieldset")!.disabled).toBe(true);
  expect(control("Harbor token")).toBeNull();
  expect(text()).toContain("The operator of this Paws manages these settings.");
});

test("a VM provider's page also holds its connection, and a save reads it again", async () => {
  providers = [
    {
      id: "harbor",
      label: "Harbor Cloud",
      canPlace: true,
      credential: { key: "harbor", label: "Harbor key", help: "Paste it." },
      status: { set: false, check: null },
    },
  ];
  await open();
  await waitFor(() => document.querySelector("#runner-vm-connect-harbor") !== null, {
    what: "connection",
  });
  const reads = () => calls.filter(({ path }) => path === "/api/settings/vm-providers").length;
  expect(reads()).toBe(1);
  await change("Issue VM snapshot", "weekly");
  button("Save settings")!.click();
  await shows("Settings saved.");
  await waitFor(() => reads() === 2, { what: "connection read again" });
});

test("a plugin that isn't running has no form and keeps its saved settings", async () => {
  entries = [];
  await open();
  await shows("Your saved settings are kept.");
  expect(document.querySelector("h1")?.textContent).toBe("harbor");
  expect(document.querySelector("#plugin-page input")).toBeNull();
  expect(text()).toContain("This plugin isn’t running");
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
  expect(text()).not.toContain("The operator of this Paws manages these settings.");
  expect(button("Save settings")).toBeUndefined();
});

test("a member is not asked to repair settings", async () => {
  admin = false;
  entries = [{ ...harbor, problem: "Check them and save." }];
  await open();
  expect(text()).toContain("A workspace admin has to check these settings.");
  expect(text()).not.toContain("Check them and save.");
  expect(button("Save settings")).toBeUndefined();
});

test("Runner VMs shows Direct with no cloud plugins and saves only the listed networks and preview host", async () => {
  setSettingsAdmin(true);
  document.body.innerHTML = `${renderSettingsPage("runner-vms")}<div id="page-chrome"></div>`;
  const root = document.querySelector<HTMLElement>("#runner-vm-keys")!;
  createRunnerVmKeys().mount(root, ENGINE);
  const form = await waitFor(() => root.querySelector<HTMLFormElement>("[data-network]")!);
  expect(root.textContent).toContain("Direct");
  form.querySelector<HTMLInputElement>("#network-private")!.value = "10.8.0.0/24, *.wg.internal";
  form.querySelector<HTMLInputElement>("#network-preview")!.value = "10.8.0.12";
  form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  expect(puts()).toEqual([
    {
      network: "direct",
      direct: { private: ["10.8.0.0/24", "*.wg.internal"], preview_host: "10.8.0.12" },
    },
  ]);
  await shows("Network saved");
});
