import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bundledAgents, sampleAgent } from "../../../../test/installed-agents-fixture";
import { waitFor } from "../../../../test/wait-for";
import type { InstalledAgent } from "../agents";
import { createHookSettings } from "./hooks";
import { unmountReactRoots } from "./react-roots";
import { settleReactWork } from "./settle-react";

const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event", "fetch"] as const;
const host = globalThis as Record<string, unknown>;
const saved = new Map<string, unknown>();
let page: Window;
let installed: InstalledAgent[] | null;
let listed: InstalledAgent[] | null;
let hold: Promise<void> | null;

beforeEach(() => {
  page = new Window();
  listed = null;
  hold = null;
  for (const name of GLOBALS) {
    saved.set(name, host[name]);
    host[name] = name === "window" ? page : (page as unknown as Record<string, unknown>)[name];
  }
  host["fetch"] = async (url: URL) => {
    if (url.pathname === "/api/agents") await hold;
    if (url.pathname === "/api/agents")
      return {
        ok: installed !== null,
        status: installed ? 200 : 500,
        json: async () => ({ admin: true, agents: (listed = installed) }),
      };
    return Response.json({ hooks: [], events: [], limit: 20 });
  };
});

afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  for (const [name, value] of saved) host[name] = value;
  await page.happyDOM.close();
});

const visit = (settings: ReturnType<typeof createHookSettings>) => {
  const root = document.body.appendChild(document.createElement("div"));
  settings.mount(root, "http://localhost:8787");
  return root;
};

test("the next visit to hooks offers an agent added since and keeps an unsaved choice", async () => {
  for (const before of [[], null]) {
    installed = before;
    const settings = createHookSettings();
    const first = visit(settings);
    await waitFor(() => first.textContent?.includes("No hooks yet"));
    expect(first.querySelector("#hook-add")).toBeNull();
    installed = bundledAgents;
    const second = visit(settings);
    await waitFor(() => second.querySelector("#hook-add"));
    expect(second.textContent).toContain("Codex");
    const held = Promise.withResolvers<void>();
    hold = held.promise;
    installed = [sampleAgent, ...bundledAgents];
    const third = visit(settings);
    const box = () => third.querySelector<HTMLInputElement>('[name="hook-agent"]')!;
    box().checked = false;
    box().dispatchEvent(new Event("change", { bubbles: true }));
    held.resolve();
    await waitFor(() => listed === installed);
    await settleReactWork();
    expect(box().checked).toBe(false);
    hold = null;
  }
});
