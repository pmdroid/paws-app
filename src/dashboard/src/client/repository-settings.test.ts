import { initializeWorkspaceAccess } from "./workspace";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window, type Element, type HTMLInputElement, type HTMLButtonElement } from "happy-dom";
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
function submit(value?: string) {
  const button = value
    ? window.document.querySelector<HTMLButtonElement>(`button[value="${value}"]`)
    : window.document.querySelector<HTMLButtonElement>('button[type="submit"]');
  window.document.querySelector("form")!.dispatchEvent(
    new window.SubmitEvent("submit", {
      bubbles: true,
      cancelable: true,
      submitter: button ?? undefined,
    }),
  );
}
test("repository settings load and save only editable fields, keeping the restart notice", async () => {
  await mount("repositories");
  expect(window.document.querySelector<HTMLInputElement>('[name="agentRead"]')!.checked).toBe(
    false,
  );
  expect(window.document.querySelector<HTMLInputElement>('[name="mirrors"]')!.checked).toBe(true);
  window.document.querySelector<HTMLInputElement>('[name="agentRead"]')!.checked = true;
  submit("access");
  await settleReactWork();
  expect(calls.at(-1)).toEqual({
    path: "/api/settings/github-access",
    method: "PUT",
    body: { agentRead: true, mirrors: true },
    csrf: "test-token",
  });
  expect(window.document.body.textContent).toContain("Restart Paws");
  expect(window.document.body.textContent).not.toContain("Closeout policy roots");
  expect(calls.some((call) => call.path.endsWith("/closeout"))).toBe(false);
});
test("repository settings show server validation errors and preserve the draft", async () => {
  await mount("repositories");
  invalid = true;
  submit("access");
  await settleReactWork();
  expect(window.document.querySelector('[role="alert"]')?.textContent).toBe(
    "Server says this value is invalid",
  );
  expect(window.document.querySelector("input")?.getAttribute("name")).toBeTruthy();
});
test("settings have no Linear page", async () => {
  await mount("repositories");
  expect(calls.some((call) => call.path.endsWith("/linear-comments"))).toBe(false);
  expect(isWorkspacePage("linear")).toBe(false);
});
const NOTE =
  "VM size, Rulecheck mode and description are set in each repository's .agents/paws.yaml.";
const REMOVED = ["repository-vm", "repository-rules", "repository-descriptions"];
const removedCalls = () =>
  calls.filter(({ path }) => REMOVED.some((name) => path.endsWith(`/api/settings/${name}`)));
function expectNoRepositoryEditors(root: Element) {
  const text = root.textContent ?? "";
  for (const removed of [
    "VM cap",
    "VM pin",
    "Save VM settings",
    "Save rule",
    "Monitor",
    "Add description",
  ])
    expect(text).not.toContain(removed);
  expect(root.querySelectorAll("button").length).toBeLessThanOrEqual(1);
  expect(
    root.querySelector(
      "select, [data-repository-vm], [data-rules-tab], [data-repository-rules], [data-description-edit], [name='description']",
    ),
  ).toBeNull();
}
test("admins see GitHub access and the paws.yaml line, without repository editors or their reads", async () => {
  await mount("repositories");
  const root = window.document.querySelector("#repositories-settings")!;
  expect(root.querySelector("h2")?.textContent).toBe("GitHub access");
  expect(root.querySelector("p.sub")?.textContent).toBe(NOTE);
  expect(root.querySelector("p.sub code")?.textContent).toBe(".agents/paws.yaml");
  expectNoRepositoryEditors(root);
  expect(calls.map(({ method, path }) => [method, path])).toEqual([
    ["GET", "/api/settings/github-access"],
  ]);
});
test("members see only the paws.yaml line and make no settings request", async () => {
  await mount("repositories", false);
  const root = window.document.querySelector("#repositories-settings")!;
  expect(root.textContent).toBe(NOTE);
  expect(root.querySelector("form")).toBeNull();
  expectNoRepositoryEditors(root);
  expect(calls).toEqual([]);
});
test("the mounted page reloads both modes when the role changes", async () => {
  await mount("repositories");
  const root = window.document.querySelector("#repositories-settings")!;
  expect(root.querySelector('[name="agentRead"]')).not.toBeNull();

  calls.length = 0;
  setSettingsAdmin(false);
  await settleReactWork();
  expect(window.document.querySelector("#repositories-settings")).toBe(root);
  expect(root.querySelector("form")).toBeNull();
  expect(root.textContent).toBe(NOTE);
  expect(calls).toEqual([]);

  setSettingsAdmin(true);
  await settleReactWork();
  expect(root.querySelector('[name="agentRead"]')).not.toBeNull();
  expect(root.textContent).toContain(NOTE);
  submit("access");
  await settleReactWork();
  expect(calls.filter(({ method }) => method === "PUT")).toHaveLength(1);
  expect(removedCalls()).toEqual([]);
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
