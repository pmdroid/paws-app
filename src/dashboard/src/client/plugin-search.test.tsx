import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { MemoryRouter } from "react-router";
import { waitFor } from "../../../../test/wait-for";
import { searchPlugins } from "./plugin-search";
import { unmountReactRoots } from "./react-roots";
import { createSettingsOverview } from "./settings-overview";
import { setSettingsAdmin } from "./settings-pages";
import { SettingsSubmenu } from "./settings-search";
import { settleReactWork } from "./settle-react";
import { renderMarkup } from "./theme";
import { WorkspaceNavigation } from "./workspace-navigation";

const GLOBALS = [
  "window",
  "document",
  "location",
  "Element",
  "HTMLElement",
  "ResizeObserver",
  "requestAnimationFrame",
] as const;
const host = globalThis as Record<string, unknown>;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
const harbor = {
  id: "vm-provider:harbor",
  label: "Harbor Cloud",
  package: "@acme/paws-harbor",
  schema: {
    properties: {
      snapshot: { title: "Snapshot", description: "Raw text" },
      region: { title: "Region", description: "Where new machines start." },
    },
  },
  fields: [{ id: "snapshot", label: "Machine image", help: "Leave empty for the usual one." }],
  secrets: [{ label: "Harbor token", help: "Made on the account page." }],
  bindings: [],
};
const quill = { id: "issue-provider:quill", label: "Quill", schema: false as const };
let window: Window;

beforeEach(() => {
  window = new Window({ url: "https://paws.example.test/dashboard/workspace" });
  for (const name of GLOBALS) {
    saved.set(name, host[name]);
    host[name] = name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  setSettingsAdmin(true);
  globalThis.fetch = (async (url: URL | string) =>
    Response.json(
      new URL(String(url)).pathname === "/api/settings/plugins"
        ? { admin: true, entries: [harbor, quill] }
        : {},
    )) as typeof fetch;
});

afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) host[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const page = "/workspace/plugins/vm-provider/harbor";
const found = (query: string) =>
  searchPlugins(query, [harbor, quill]).map(({ id, section }) => [id, section]);
const add = (id = "") => {
  const root = document.createElement("div");
  root.id = id;
  return document.body.appendChild(root);
};
const linkTo = (root: HTMLElement) =>
  waitFor(
    () => [...root.querySelectorAll("a")].find((a) => a.getAttribute("href")?.includes(page)),
    { what: "the plugin's link" },
  );

test("a plugin is found by its name, its package, a field, a help text and a secret", () => {
  expect(found("harbor cl")).toEqual([[harbor.id, null]]);
  expect(found("acme/paws")).toEqual([[harbor.id, null]]);
  expect(found("machine image")).toEqual([[harbor.id, "Machine image"]]);
  expect(found("the usual one")).toEqual([[harbor.id, "Machine image"]]);
  expect(found("where new machines")).toEqual([[harbor.id, "Region"]]);
  expect(found("account page")).toEqual([[harbor.id, "Harbor token"]]);
  expect(found("quill")).toEqual([[quill.id, null]]);
  // Why: Only the text that the page shows counts, not the one a field replaces.
  expect(found("raw text")).toEqual([]);
  expect(found(" ")).toEqual([]);
});

test("the settings menu links a field's title to the plugin's page", async () => {
  const root = add();
  renderMarkup(
    root,
    <MemoryRouter initialEntries={["/workspace/plugins?q=machine%20image"]}>
      <WorkspaceNavigation page="plugins" />
    </MemoryRouter>,
  );
  expect((await linkTo(root))?.textContent).toBe("Harbor Cloud · Machine image");
  expect(root.textContent).not.toContain("No matching settings");
});

test("the phone menu links it too, but only where it lists the Plugins page", async () => {
  const menu = (id: "plugins" | "account") => {
    const root = add();
    renderMarkup(
      root,
      <MemoryRouter initialEntries={["/workspace/plugins?q=machine%20image"]}>
        <SettingsSubmenu
          label="Settings"
          pages={[{ id, name: id }]}
          route={{ view: "workspace", page: "plugins" }}
        />
      </MemoryRouter>,
    );
    return root;
  };
  expect((await linkTo(menu("plugins")))?.textContent).toBe("Harbor Cloud · Machine image");
  const own = menu("account");
  await settleReactWork();
  expect(own.textContent).toContain("No settings match this search.");
});

test("the settings overview shows it below its pages while someone searches", async () => {
  const field = document.body.appendChild(document.createElement("input"));
  field.id = "workspace-query";
  const root = add("overview");
  createSettingsOverview(() => "").mount(root, "https://paws.example.test");
  await settleReactWork();
  expect(root.querySelector("[data-overview-plugins]")).toBeNull();
  const type = async (value: string) => {
    field.value = value;
    field.dispatchEvent(new window.Event("input") as never);
    await settleReactWork();
  };
  await type("machine image");
  const link = root.querySelector('[data-overview-plugin="vm-provider:harbor"]');
  expect(link?.textContent).toBe("Harbor CloudMachine image");
  expect(root.querySelector<HTMLElement>('p[role="status"]')?.hidden).toBe(true);
  await type("");
  expect(root.querySelector("[data-overview-plugins]")).toBeNull();
});
