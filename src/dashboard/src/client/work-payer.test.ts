import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bundledAgents } from "../../../../test/installed-agents-fixture";
import { waitFor } from "../../../../test/wait-for";
import type { InstalledAgent } from "../agents";
import { unmountReactRoots } from "./react-roots";
import { settleReactWork } from "./settle-react";
import { setSettingsAdmin } from "./settings-pages";
import { mountWorkPayer } from "./work-payer";

const GLOBALS = [
  "window",
  "document",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "CSS",
  "requestAnimationFrame",
  "confirm",
] as const;
type Key = { agent: string; required: boolean; state: string };

const host = globalThis as Record<string, unknown>;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let window: Window;
let root: HTMLElement;
let view: { payer: string; machines: boolean; keys: Key[] };
let calls: { method: string; path: string; body: unknown }[];
let answer: (() => Response) | null;
let asked: string[];
let installed: InstalledAgent[] | null;

beforeEach(() => {
  window = new Window();
  asked = [];
  for (const name of GLOBALS) {
    saved.set(name, host[name]);
    host[name] =
      name === "window"
        ? window
        : name === "confirm"
          ? (text: string) => asked.push(text) > 0
          : (window as unknown as Record<string, unknown>)[name];
  }
  document.head.innerHTML = '<meta name="paws-csrf" content="test">';
  root = document.body.appendChild(document.createElement("div"));
  view = {
    payer: "member",
    machines: true,
    keys: [
      { agent: "claude", required: true, state: "ready" },
      { agent: "codex", required: true, state: "ready" },
    ],
  };
  installed = bundledAgents;
  calls = [];
  answer = null;
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    if (url.pathname === "/api/agents")
      return installed
        ? Response.json({ admin: true, agents: installed })
        : Response.json({}, { status: 500 });
    if (init.method === "GET") return Response.json(view);
    calls.push({
      method: init.method!,
      path: url.pathname.split("/agent-accounts/")[1]!,
      body: init.body ? JSON.parse(String(init.body)) : null,
    });
    return answer?.() ?? Response.json({ ok: true });
  }) as unknown as typeof fetch;
  setSettingsAdmin(true);
});

afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) host[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const button = (action: string) =>
  root.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
const shows = (text: string) => waitFor(() => root.textContent!.includes(text));
const mount = () => mountWorkPayer(root, "http://localhost:8787");

test("a member never loads who pays or the keys", () => {
  setSettingsAdmin(false);
  mount();
  expect(root.innerHTML).toBe("");
  expect(calls).toEqual([]);
});

test("the switch stays off and names what is missing until everything is ready", async () => {
  view.machines = false;
  view.keys[1]!.state = "missing";
  mount();
  await shows("Still needed: a working Codex key, a VM host or a cloud provider.");
  expect(button("workspace")!.disabled).toBe(true);
  expect(root.querySelector('a[href="/workspace/issue-vms"]')).not.toBeNull();
});

test("a removed agent keeps its saved key and only offers to remove it", async () => {
  installed = bundledAgents.filter((agent) => agent.id !== "codex");
  mount();
  await shows("Codex (not installed) API key");
  await shows("Still needed: the Codex agent.");
  expect(button("workspace")!.disabled).toBe(true);
  const actions = root.querySelectorAll<HTMLElement>('[data-agent="codex"]');
  expect([...actions].map((action) => action.dataset.action)).toEqual(["remove"]);
  expect(root.querySelector("[data-no-agent]")).toBeNull();
});

test("a removed agent's refused key is not said to work again", async () => {
  installed = bundledAgents.filter((agent) => agent.id !== "codex");
  view.keys[1]!.state = "refused";
  mount();
  await shows("The saved key no longer works.");
  expect(root.textContent).not.toContain("works again");
});

test("a list that cannot be read calls no key's agent removed", async () => {
  installed = null;
  mount();
  await shows("Codex API key");
  expect(root.textContent).not.toContain("not installed");
  expect(root.querySelector("[data-no-agent]")).toBeNull();
});

test("an agent's name is shown as text, also when a later list cannot be read", async () => {
  installed = [{ ...bundledAgents[0]!, label: 'A "quoted" <b>name</b>' }];
  view.keys = [{ agent: "claude", required: true, state: "ready" }];
  mount();
  await shows('A "quoted" <b>name</b> API key');
  const label = () => button("remove")?.getAttribute("aria-label");
  expect(label()).toBe('Remove the A "quoted" <b>name</b> key');
  installed = null;
  button("remove")!.click();
  await waitFor(() => calls.length === 1 && root.textContent?.includes("key removed."));
  expect(label()).toBe('Remove the A "quoted" <b>name</b> key');
});

test("without any agent the page points to the plugins page", async () => {
  installed = [];
  view.keys = [];
  mount();
  await waitFor(() => root.querySelector('[data-no-agent] a[href="/workspace/plugins"]'));
});

test("an admin turns workspace pay on after a warning, and off again", async () => {
  mount();
  await waitFor(() => button("workspace"));
  expect(button("workspace")!.disabled).toBe(false);
  view.payer = "workspace";
  button("workspace")!.click();
  await shows("The workspace pays for new work.");
  for (const text of ["All members' new work", "keeps its account", "spending limit"])
    expect(asked[0]).toContain(text);
  view.payer = "member";
  button("member")!.click();
  await shows("Members pay for new work with their own accounts.");
  expect(asked).toHaveLength(1);
  expect(calls.map((call) => call.body)).toEqual([
    { payer: "workspace", from: "member" },
    { payer: "member", from: "workspace" },
  ]);
});

test("a change by another admin reloads instead of overwriting", async () => {
  mount();
  await waitFor(() => button("workspace"));
  view.payer = "workspace";
  answer = () => Response.json({ error: "Changed.", changed: true }, { status: 409 });
  button("workspace")!.click();
  await shows("Another admin changed who pays or a key.");
  expect(button("member")).not.toBeNull();
});

test("a rejected key shows the reason, keeps the other rows and leaves no key in the page", async () => {
  view.keys[1]!.state = "refused";
  mount();
  await shows("The provider refused this key.");
  root.querySelector<HTMLButtonElement>('[data-action="replace"][data-agent="codex"]')!.click();
  const type = async (key: string) => {
    const field = await waitFor(() =>
      root.querySelector<HTMLInputElement>("input#workspace-key-codex"),
    );
    field!.value = key;
    field!.closest("form")!.querySelector<HTMLButtonElement>('[type="submit"]')!.click();
    expect(field!.value).toBe("");
  };
  answer = () => Response.json({ error: "Codex API key is invalid." }, { status: 400 });
  await type("sk-wrong");
  await waitFor(() => root.querySelector('[role="alert"]')?.textContent?.includes("invalid"));
  expect(root.textContent).toContain("Claude API key");
  answer = null;
  view.keys[1]!.state = "ready";
  await type("sk-right");
  await shows("Codex key saved.");
  expect(calls).toEqual([
    { method: "PUT", path: "workspace-keys/codex", body: { key: "sk-wrong" } },
    { method: "PUT", path: "workspace-keys/codex", body: { key: "sk-right" } },
  ]);
  expect(root.innerHTML).not.toContain("sk-");
  expect(root.querySelector("input")).toBeNull();
});
