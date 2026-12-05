import { initializeWorkspaceAccess } from "./workspace";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window, type HTMLInputElement, type HTMLButtonElement } from "happy-dom";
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
let accessDown = false;
let descriptions: { repository: string; text: string | null; source: string | null }[];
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
  accessDown = false;
  descriptions = [
    { repository: "owner/repo", text: "Billing service", source: "paws" },
    { repository: "owner/docs", text: "Product docs", source: "github" },
    { repository: "owner/empty", text: null, source: null },
  ];
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    const path = url.pathname;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({
      path,
      method: init.method!,
      body,
      csrf: (init.headers as Record<string, string>)["x-paws-csrf"],
    });
    if (path.endsWith("repository-agents")) {
      const profile = { agent: "codex", model: null };
      const entry = { profile, reason: "Workspace default" };
      return Response.json({
        requested: { implementer: null, reviewer: null },
        effective: { implementer: entry, reviewer: entry },
        mainCommit: null,
      });
    }
    if (path.endsWith("/runners/models")) return Response.json({ catalogs: [] });
    if (path.endsWith("repository-vm"))
      return Response.json({
        repositories: [
          {
            repository: "owner/repo",
            maxCpus: 4,
            maxMemoryGb: 8,
            pinnedCpus: 2,
            pinnedMemoryGb: 4,
            request: { resources: { cpus: 8, memory_gb: 16 }, packages: ["binutils"] },
          },
        ],
        sizes: [
          [2, 4],
          [4, 8],
          [8, 16],
        ],
      });
    if (path.endsWith("repository-rules")) {
      return Response.json({
        repositories: [
          { repository: "owner/repo", mode: body?.mode ?? "shadow", hasRules: true },
          { repository: "owner/docs", mode: "enforce", hasRules: true },
          { repository: "owner/empty", mode: "shadow", hasRules: false },
        ],
      });
    }
    if (path.endsWith("repository-descriptions")) {
      if (invalid) return Response.json({ error: "Descriptions are unavailable" }, { status: 503 });
      descriptions = descriptions.map((entry) =>
        entry.repository !== body?.repository
          ? entry
          : init.method === "PUT"
            ? { ...entry, text: body.text, source: "admin" }
            : { ...entry, text: null, source: null },
      );
      return Response.json({ repositories: descriptions });
    }
    if (accessDown)
      return Response.json({ error: "GitHub access is unavailable" }, { status: 503 });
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
function edit(index: number) {
  window.document.querySelector<HTMLButtonElement>(`[data-description-edit="${index}"]`)!.click();
}
function describe(index: number, text: string) {
  if (!window.document.querySelector(`#description-${index}`)) edit(index);
  const input = window.document.querySelector<HTMLInputElement>(`#description-${index}`)!;
  input.value = text;
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  input.form!.dispatchEvent(new window.SubmitEvent("submit", { bubbles: true, cancelable: true }));
}
const project = (index: number) =>
  window.document.querySelectorAll(".repository-description")[index]!.textContent;
test("repository descriptions show their text and who wrote it", async () => {
  await mount("repositories");
  const text = window.document.body.textContent;
  expect(text).toContain("Agents see this when they choose which repository to read.");
  expect(project(0)).toContain("Written by Paws");
  expect(project(1)).toContain("From GitHub");
  expect(window.document.querySelector("#description-1")).toBeNull();
  expect(window.document.querySelectorAll("[data-description]")).toHaveLength(0);
  edit(1);
  expect(window.document.querySelector<HTMLInputElement>("#description-1")!.value).toBe(
    "Product docs",
  );
});
test("an empty repository is one row with one Add description action", async () => {
  await mount("repositories");
  const row = window.document.querySelectorAll(".repository-description")[2]!;
  expect([...row.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
    "Add description",
    "Rules",
  ]);
  expect(row.querySelectorAll("input")).toHaveLength(0);
  expect(row.textContent).toContain("Not set; uses the workspace default");
  edit(2);
  expect(window.document.querySelector<HTMLInputElement>("#description-2")!.value).toBe("");
  window.document.querySelector<HTMLButtonElement>('[data-description-cancel="2"]')!.click();
  expect(window.document.querySelector("#description-2")).toBeNull();
  expect(window.document.querySelector('[data-description-edit="2"]')?.textContent).toBe(
    "Add description",
  );
});
test("a failed GitHub access load leaves description rows usable", async () => {
  accessDown = true;
  await mount("repositories");
  expect(window.document.body.textContent).toContain("GitHub access is unavailable");
  describe(2, "Docs site");
  await settleReactWork();
  expect(calls.at(-1)).toMatchObject({
    method: "PUT",
    body: { repository: "owner/empty", text: "Docs site" },
  });
  expect(project(2)).toContain("Docs site");
  expect(window.document.querySelector('[data-description-edit="2"]')?.textContent).toBe("Edit");
});
test("saving a description calls PUT and Let Paws write it calls DELETE", async () => {
  await mount("repositories");
  describe(0, "Handles invoices");
  await settleReactWork();
  expect(calls.at(-1)).toEqual({
    path: "/api/settings/repository-descriptions",
    method: "PUT",
    body: { repository: "owner/repo", text: "Handles invoices" },
    csrf: "test-token",
  });
  expect(project(0)).toContain("Written by an admin");
  expect(window.document.querySelector("#description-0")).toBeNull();
  edit(0);
  window.document.querySelector<HTMLButtonElement>('[data-description-clear="0"]')!.click();
  await settleReactWork();
  expect(calls.at(-1)).toMatchObject({ method: "DELETE", body: { repository: "owner/repo" } });
  expect(window.document.querySelector('[data-description-edit="0"]')?.textContent).toBe(
    "Add description",
  );
});
test("a description over 300 characters is not sent and the counter shows from 250", async () => {
  await mount("repositories");
  const before = calls.length;
  describe(2, "x".repeat(301));
  await settleReactWork();
  expect(calls.length).toBe(before);
  expect(window.document.querySelector("#description-2-error")?.textContent).toContain("300");
  expect(window.document.querySelector('[data-description-counter="2"]')?.textContent).toBe(
    "301/300",
  );
  const input = window.document.querySelector<HTMLInputElement>("#description-2")!;
  input.value = "x".repeat(249);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  expect(window.document.querySelector('[data-description-counter="2"]')?.textContent).toBe("");
});
test("a description error appears beside the field and keeps the typed text", async () => {
  await mount("repositories");
  invalid = true;
  describe(1, "Typed text");
  await settleReactWork();
  expect(window.document.querySelector("#description-1-error")?.textContent).toBe(
    "Descriptions are unavailable",
  );
  expect(window.document.querySelector<HTMLInputElement>("#description-1")!.value).toBe(
    "Typed text",
  );
});
test("members see VM values without requesting admin settings or rendering edit controls", async () => {
  await mount("repositories", false);
  expect(calls).toEqual([
    expect.objectContaining({ path: "/api/settings/repository-vm", method: "GET" }),
    expect.objectContaining({ path: "/api/settings/repository-agents", method: "GET" }),
  ]);
  const text = window.document.body.textContent;
  expect(text).toContain("Requested 8 vCPU / 16 GB");
  expect(text).toContain("Packages: binutils");
  expect(text).toContain("VM cap: 4 vCPU / 8 GB");
  expect(text).toContain("VM pin: 2 vCPU / 4 GB");
  expect(window.document.querySelector("#repositories-settings form")).toBeNull();
  expect(window.document.querySelector('[role="alert"]')).toBeNull();
});

test("the mounted page reloads both modes when the role changes", async () => {
  await mount("repositories");
  const root = window.document.querySelector("#repositories-settings")!;
  expect(root.querySelector("[data-repository-vm]")).not.toBeNull();

  calls.length = 0;
  setSettingsAdmin(false);
  await settleReactWork();
  expect(window.document.querySelector("#repositories-settings")).toBe(root);
  expect(root.querySelector("form")).toBeNull();
  expect(root.textContent).toContain("VM cap: 4 vCPU / 8 GB");
  expect(root.textContent).not.toContain("Billing service");
  expect(calls.map(({ method, path }) => [method, path])).toEqual([
    ["GET", "/api/settings/repository-vm"],
    ["GET", "/api/settings/repository-agents"],
  ]);

  setSettingsAdmin(true);
  await settleReactWork();
  expect(root.querySelector("[data-repository-vm]")).not.toBeNull();
  expect(root.textContent).toContain("Billing service");
  calls.length = 0;
  submit("access");
  await settleReactWork();
  expect(calls.filter(({ method }) => method === "PUT")).toHaveLength(1);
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

async function openRules(index: number) {
  window.document.querySelector<HTMLButtonElement>(`[data-rules-tab="${index}"]`)!.click();
  await settleReactWork();
  return window.document.querySelector(`#repository-rules-${index}`)!;
}

test("admins see the saved Rulecheck mode for the selected repository", async () => {
  await mount("repositories");
  const panel = await openRules(1);
  expect(panel.querySelector<HTMLInputElement>('[value="enforce"]')?.checked).toBe(true);
});

test("saving Fail puts the enforce mode for that repository", async () => {
  await mount("repositories");
  const form = (await openRules(0)).querySelector("form")!;
  form.querySelector<HTMLInputElement>('[value="enforce"]')!.checked = true;
  form.dispatchEvent(new window.SubmitEvent("submit", { bubbles: true, cancelable: true }));
  await settleReactWork();
  expect(calls.at(-1)).toEqual({
    path: "/api/settings/repository-rules",
    method: "PUT",
    body: { repository: "owner/repo", mode: "enforce" },
    csrf: "test-token",
  });
  expect(window.document.querySelector("#repository-rules-0")?.textContent).toContain(
    "Rule settings saved.",
  );
});

test("repositories without rules have a disabled Rulecheck mode", async () => {
  await mount("repositories");
  const panel = await openRules(2);
  expect(panel.textContent).toContain("No rules on main yet.");
  expect(panel.querySelectorAll("fieldset[disabled] input[type=radio]")).toHaveLength(2);
});

test("members do not see the repository Rules tab", async () => {
  await mount("repositories", false);
  expect(window.document.querySelector("[data-rules-tab]")).toBeNull();
  expect(calls.some(({ path }) => path.endsWith("repository-rules"))).toBe(false);
});
