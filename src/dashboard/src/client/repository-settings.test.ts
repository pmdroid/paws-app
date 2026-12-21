import { initializeWorkspaceAccess } from "./workspace";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window, type Element } from "happy-dom";
import { mountRepositorySettings } from "./repository-settings";
import { isWorkspacePage, renderSettingsPage, setSettingsAdmin } from "./settings-pages";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";

const globals = [
  "window",
  "document",
  "Element",
  "HTMLElement",
  "Event",
  "FormData",
  "SubmitEvent",
] as const;
const saved = new Map<string, unknown>();
const originalFetch = globalThis.fetch;
let window: Window;
let calls: { path: string; method: string; body: unknown; csrf: unknown }[];
let invalid = false;
beforeEach(() => {
  window = new Window({ url: "http://localhost/dashboard" });
  for (const key of globals) {
    saved.set(key, (globalThis as Record<string, unknown>)[key]);
    (globalThis as Record<string, unknown>)[key] = key === "window" ? window : window[key];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="test-token">';
  setSettingsAdmin(true);
  calls = [];
  invalid = false;
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    const path = url.pathname;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({
      path,
      method: init.method!,
      body,
      csrf: (init.headers as Record<string, string>)["x-paws-csrf"],
    });
    if (init.method === "PUT")
      return invalid
        ? Response.json({ error: "Server says this value is invalid" }, { status: 400 })
        : Response.json({ ...body, restartRequired: true });
    return Response.json({ agentRead: false, mirrors: true });
  }) as typeof fetch;
});
afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = originalFetch;
  for (const key of globals) (globalThis as Record<string, unknown>)[key] = saved.get(key);
  void window.happyDOM.abort();
});
async function mount(page: "repositories", admin = true) {
  setSettingsAdmin(true);
  window.document.body.innerHTML = renderSettingsPage(page);
  setSettingsAdmin(admin);
  mountRepositorySettings("http://localhost");
  await settleReactWork();
}
test("settings have no Linear page", async () => {
  await mount("repositories");
  expect(calls.some((call) => call.path.endsWith("/linear-comments"))).toBe(false);
  expect(isWorkspacePage("linear")).toBe(false);
});
const REMOVED = ["repository-vm", "repository-rules", "repository-descriptions"];
const removedCalls = () =>
  calls.filter(({ path }) => REMOVED.some((name) => path.endsWith(`/api/settings/${name}`)));
function expectNoRepositoryEditors(root: Element) {
  const text = root.textContent ?? "";
  for (const removed of ["Save VM settings", "Save rule", "Monitor", "Add description"])
    expect(text).not.toContain(removed);
  expect(root.querySelectorAll("button").length).toBeLessThanOrEqual(1);
  expect(
    root.querySelector(
      "select, [data-repository-vm], [data-rules-tab], [data-repository-rules], [data-description-edit], [name='description']",
    ),
  ).toBeNull();
}
test("admins and members see where each repository setting lives and make no settings request", async () => {
  for (const admin of [true, false]) {
    calls.length = 0;
    await mount("repositories", admin);
    const root = window.document.querySelector("#repositories-settings")!;
    expect([...root.querySelectorAll(".ds-setting")].map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^Description.*description in \.agents\/paws\.yaml$/),
      expect.stringMatching(/^VM size.*vm in \.agents\/paws\.yaml$/),
      expect.stringMatching(/^Rulecheck mode.*rulecheck\.mode in \.agents\/paws\.yaml$/),
    ]);
    expect(window.document.querySelector("#settings-head-actions")?.textContent).toBe(
      "From the repository",
    );
    expect(root.querySelector("form")).toBeNull();
    expect(root.textContent).not.toContain("GitHub access");
    expectNoRepositoryEditors(root);
    expect(calls).toEqual([]);
    expect(removedCalls()).toEqual([]);
  }
});

test("a failed session refresh clears the repository view without starting another read", async () => {
  await mount("repositories");
  const paths: string[] = [];
  globalThis.fetch = Object.assign(
    async (url: Parameters<typeof fetch>[0]) => {
      paths.push(String(url));
      return new Response(null, { status: 500 });
    },
    { preconnect: originalFetch.preconnect },
  );
  expect(await initializeWorkspaceAccess(() => "repositories")).toBe(false);
  await settleReactWork();
  expect(window.document.querySelector("#repositories-settings")?.textContent).toBe("");
  expect(paths).toEqual(["/api/auth/session"]);
});
