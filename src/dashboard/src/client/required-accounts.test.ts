import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bundledAgents } from "../../../../test/installed-agents-fixture";
import { waitFor } from "../../../../test/wait-for";
import type { InstalledAgent } from "../agents";
import { unmountReactRoots } from "./react-roots";
import { createRequiredAccounts } from "./required-accounts";
import { settleReactWork } from "./settle-react";
import { setSettingsAdmin } from "./settings-pages";

const GLOBALS = [
  "window",
  "document",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLSelectElement",
  "Event",
  "requestAnimationFrame",
] as const;
const host = globalThis as Record<string, unknown>;
const kept = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let page: Window;
let root: HTMLElement;
let installed: InstalledAgent[] | null;
let requirements: Record<string, string>;
let sent: unknown[];

beforeEach(() => {
  page = new Window();
  for (const name of GLOBALS) {
    kept.set(name, host[name]);
    host[name] = name === "window" ? page : (page as unknown as Record<string, unknown>)[name];
  }
  document.head.innerHTML = '<meta name="paws-csrf" content="test">';
  root = document.body.appendChild(document.createElement("div"));
  installed = bundledAgents;
  requirements = { claude: "subscription", codex: "either" };
  sent = [];
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    if (url.pathname === "/api/agents")
      return installed
        ? Response.json({ admin: true, agents: installed })
        : Response.json({}, { status: 500 });
    if (init.method === "PUT") sent.push(JSON.parse(String(init.body)));
    const states = { claude: "ready", codex: "missing", opencode: "missing" };
    return Response.json({
      requirements,
      suggested: ["claude"],
      members: [{ name: "Aisha Khan", states }],
    });
  }) as unknown as typeof fetch;
  setSettingsAdmin(true);
});

afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of kept) host[name] = value;
  kept.clear();
  await page.happyDOM.close();
});

const open = async () => {
  createRequiredAccounts().mount(root, "http://localhost:8787");
  await waitFor(() => root.querySelector("form"));
};
const rows = () => [...root.querySelectorAll("select")].map((select) => select.name);

test("every installed agent can be required", async () => {
  await open();
  expect(rows()).toEqual(["claude", "codex", "opencode"]);
  expect(root.textContent).not.toContain("not installed");
});

test("a requirement for a removed agent is marked and saved again unchanged", async () => {
  installed = bundledAgents.filter((agent) => agent.id === "claude");
  await open();
  expect(rows()).toEqual(["claude", "codex"]);
  expect(root.textContent).toContain("codex (not installed)");
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await waitFor(() => sent.length === 1);
  expect(sent).toEqual([{ requirements }]);
});

test("without any agent the page only points to the plugins page", async () => {
  installed = [];
  requirements = {};
  await open();
  expect(rows()).toEqual([]);
  expect(root.querySelector('[data-no-agent] a[href="/workspace/plugins"]')).not.toBeNull();
  expect(root.querySelector("table")).toBeNull();
});

test("members stay listed when no installed agent can be required", async () => {
  const [agent] = bundledAgents;
  installed = [{ ...agent!, supports: { ...agent!.supports, accountRules: false } }];
  requirements = {};
  await open();
  expect(rows()).toEqual([]);
  expect(root.textContent).toContain("No installed agent can be required.");
  expect(root.textContent).toContain("Aisha Khan");
});

test("a list that cannot be read keeps the saved requirements and calls none removed", async () => {
  installed = null;
  await open();
  expect(rows()).toEqual(["claude", "codex"]);
  expect(root.querySelector('[role="alert"]')).not.toBeNull();
  expect(root.textContent).toContain("Aisha Khan");
  expect(root.textContent).not.toContain("not installed");
});
