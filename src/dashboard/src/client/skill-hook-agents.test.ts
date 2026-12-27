import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bundledAgents, sampleAgent } from "../../../../test/installed-agents-fixture";
import { waitFor } from "../../../../test/wait-for";
import type { InstalledAgent } from "../agents";
import { createHookSettings } from "./hooks";
import { unmountReactRoots } from "./react-roots";
import { settleReactWork } from "./settle-react";
import { createSkillSettings } from "./skills";

const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event", "fetch"] as const;
const host = globalThis as Record<string, unknown>;
const saved = new Map<string, unknown>();
let page: Window;
let installed: InstalledAgent[] | null;
let posts: number;
let listed: InstalledAgent[] | null;
let hold: Promise<void> | null;

beforeEach(() => {
  page = new Window();
  posts = 0;
  listed = null;
  hold = null;
  for (const name of GLOBALS) {
    saved.set(name, host[name]);
    host[name] = name === "window" ? page : (page as unknown as Record<string, unknown>)[name];
  }
  host["fetch"] = async (url: URL, init: RequestInit) => {
    if (url.pathname === "/api/agents") await hold;
    if (url.pathname === "/api/agents")
      return {
        ok: installed !== null,
        status: installed ? 200 : 500,
        json: async () => ({ admin: true, agents: (listed = installed) }),
      };
    if (init.method === "POST") posts += 1;
    return Response.json({ skills: [], hooks: [], events: [], limit: 20, limitBytes: 1024 });
  };
});

afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  for (const [name, value] of saved) host[name] = value;
  await page.happyDOM.close();
});

const visit = (settings: ReturnType<typeof createSkillSettings>) => {
  const root = document.body.appendChild(document.createElement("div"));
  settings.mount(root, "http://localhost:8787");
  return root;
};

test.each([
  ["skills", createSkillSettings, "#skill-add"],
  ["hooks", createHookSettings, "#hook-add"],
] as const)(
  "the next visit to %s offers an agent added since and keeps an unsaved choice",
  async (name, create, form) => {
    for (const before of [[], null]) {
      installed = before;
      const settings = create();
      const first = visit(settings);
      await waitFor(() => first.textContent?.includes(`No ${name} yet`));
      expect(first.querySelector(form)).toBeNull();
      installed = bundledAgents;
      const second = visit(settings);
      await waitFor(() => second.querySelector(form));
      expect(second.textContent).toContain("Codex");
      const held = Promise.withResolvers<void>();
      hold = held.promise;
      installed = [sampleAgent, ...bundledAgents];
      const third = visit(settings);
      const box = () =>
        third.querySelector<HTMLInputElement>(`[name="${name.slice(0, -1)}-agent"]`)!;
      box().checked = false;
      box().dispatchEvent(new Event("change", { bubbles: true }));
      held.resolve();
      await waitFor(() => listed === installed);
      await settleReactWork();
      expect(box().checked).toBe(false);
      hold = null;
    }
  },
);

test("an uploaded skill needs a checked agent", async () => {
  installed = bundledAgents;
  const root = visit(createSkillSettings());
  await waitFor(() => root.querySelector("#skill-add"));
  for (const box of root.querySelectorAll<HTMLInputElement>('[name="skill-agent"]'))
    box.checked = false;
  const upload = root.querySelector<HTMLInputElement>("#skill-upload")!;
  Object.defineProperty(upload, "files", { value: [new File(["x"], "SKILL.md")] });
  upload.dispatchEvent(new Event("change", { bubbles: true }));
  await waitFor(() => root.textContent?.includes("Choose at least one agent for this skill."));
  expect(posts).toBe(0);
});
