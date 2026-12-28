import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { gitHubEntry } from "../../../../test/dashboard-screens/code-host";
import { localSessionResponse } from "../../../../test/local-session";
import { waitFor } from "../../../../test/wait-for";
import { unmountReactRoots } from "./react-roots";
import { renderPerformance } from "./performance";
import { setSettingsAdmin } from "./settings-pages";
import { initializeWorkspaceAccess, showWorkspaceSettingsPage } from "./workspace";

const realFetch = globalThis.fetch;
const DOM_GLOBALS = [
  "window",
  "navigator",
  "Node",
  "Element",
  "Event",
  "FormData",
  "document",
  "location",
  "sessionStorage",
  "localStorage",
  "HTMLElement",
  "HTMLButtonElement",
  "HTMLFormElement",
  "HTMLInputElement",
  "HTMLSelectElement",
  "CSS",
] as const;
const saved = new Map<string, unknown>();
let window: Window;

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/workspace/integrations" });
  for (const name of DOM_GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="">';
  window.document.body.innerHTML = '<div id="workspace-access"></div>';
});

afterEach(async () => {
  setSettingsAdmin(false);
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

function answerSession(response: () => Response) {
  globalThis.fetch = (async () => response()) as unknown as typeof fetch;
}

test("a local Paws opens for its owner, offers GitHub and no sign-in", async () => {
  answerSession(() => localSessionResponse("csrf-local"));
  expect(await initializeWorkspaceAccess(() => "integrations")).toBe(true);
  const text = window.document.body.textContent;
  expect(window.document.querySelector('[data-settings-page="integrations"]')).not.toBeNull();
  expect(text).not.toContain("Sign out");
  expect(window.document.querySelector('meta[name="paws-csrf"]')!.getAttribute("content")).toBe(
    "csrf-local",
  );
});

test("a local owner saves the GitHub App in Integrations without signing in to Paws", async () => {
  const posted: unknown[] = [];
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (path !== "/api/workspaces/github-app") return localSessionResponse("csrf-local");
    if (init?.method === "POST") {
      posted.push([JSON.parse(String(init.body)), new Headers(init.headers).get("x-paws-csrf")]);
      return Response.json({ configured: true });
    }
    return Response.json({
      configured: false,
      canManage: true,
      webhookUrl: null,
      permissions: {},
      events: [],
    });
  }) as unknown as typeof fetch;
  const reload = spyOn(window.location, "reload").mockImplementation(() => {});
  const assign = spyOn(window.location, "assign").mockImplementation(() => {});
  try {
    expect(await initializeWorkspaceAccess(() => "integrations")).toBe(true);
    const toggle = () =>
      document.querySelector<HTMLButtonElement>("[data-github-app-setup-toggle]");
    await waitFor(() => toggle() !== null);
    toggle()!.click();
    const panel = document.querySelector<HTMLElement>("#workspace-github-app-setup")!;
    expect(panel.textContent).toContain("http://127.0.0.1:8787/auth/github-app/callback");
    expect(panel.textContent).toContain("http://127.0.0.1:8787/auth/github-attribution/callback");
    expect(panel.textContent).toContain("GitHub can't reach this Paws yet.");
    expect(panel.textContent).toContain("Save GitHub App");
    const credentials = {
      appId: "123",
      clientId: "Iv1.fixture",
      clientSecret: "fixture-secret",
      privateKeyPem: "fixture-key",
      webhookSecret: "fixture-webhook",
    };
    for (const [name, value] of Object.entries(credentials)) {
      panel.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)!.value =
        value;
    }
    panel.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await waitFor(() => reload.mock.calls.length > 0);
    expect(posted).toEqual([[credentials, "csrf-local"]]);
    expect(assign).not.toHaveBeenCalled();
    expect(panel.querySelector<HTMLInputElement>('[name="clientSecret"]')!.value).toBe("");
  } finally {
    reload.mockRestore();
    assign.mockRestore();
  }
});

test("the owner of a local Paws links their account in a connected issue source", async () => {
  const sent: [string, string | null][] = [];
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (init?.method === "POST") sent.push([input, new Headers(init.headers).get("x-paws-csrf")]);
    if (!input.startsWith("/api/settings/issue-sources")) return localSessionResponse("csrf-local");
    if (init?.method === "POST") return Response.json({ error: "Try again." }, { status: 503 });
    return Response.json({ sources: [{ source: "tracker", label: "Tracker", linked: false }] });
  }) as unknown as typeof fetch;
  expect(await initializeWorkspaceAccess(() => "connections")).toBe(true);
  const button = () =>
    document.querySelector<HTMLButtonElement>('#connections-settings [data-tracker="tracker"]');
  await waitFor(() => button() !== null);
  button()!.click();
  await waitFor(() => sent.length > 0);
  expect(sent).toEqual([["/api/settings/issue-sources/tracker/link", "csrf-local"]]);
});

function answerHosted(role: "admin" | "member") {
  const sent: [string, string][] = [];
  const updates = { detail: null, workspaceDefault: "standard", mirrorQuestions: true };
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      sent.push([input, String(init.body)]);
      return Response.json({ ...updates, ...JSON.parse(String(init.body)) });
    }
    if (input === "/api/auth/session")
      return Response.json({
        role,
        userId: "user-1",
        user: { name: "Aisha Khan", email: "aisha@example.com" },
        workspaceId: "w",
        workspaces: [{ id: "w", name: "Acme", role }],
        csrfToken: "c",
      });
    if (input.startsWith("/api/settings/issue-sources"))
      return Response.json({ sources: [{ source: "linear", label: "Linear", linked: true }] });
    if (input === "/api/settings/linear-session") return Response.json(updates);
    if (input === "/api/mcp-connections") return Response.json({ connections: [] });
    return Response.json({ configured: false });
  }) as unknown as typeof fetch;
  return sent;
}

const sections = (selector: string) =>
  [...document.querySelectorAll(`${selector} h2`)].map((heading) => heading.textContent);

for (const role of ["admin", "member"] as const)
  test(`Connections holds what is personal for ${role === "admin" ? "an admin" : "a member"}`, async () => {
    answerHosted(role);
    expect(await initializeWorkspaceAccess(() => "connections")).toBe(true);
    await waitFor(() => document.querySelector("#linear-updates-default") !== null);
    expect(sections("#connections-settings")).toEqual([
      "Tracker accounts",
      "Linear updates",
      "MCP connections",
    ]);
    expect(document.querySelector("#linear-updates-workspace")).toBeNull();
    expect(document.querySelector<HTMLElement>("#account-settings")!.hidden).toBe(true);
    expect(sections("#account-settings")).toEqual(
      expect.not.arrayContaining(["Tracker accounts", "MCP connections"]),
    );
    showWorkspaceSettingsPage("integrations");
    expect(document.querySelector<HTMLElement>("#connections-settings")!.hidden).toBe(true);
  });

test("an admin changes the workspace's update level on Integrations", async () => {
  const sent = answerHosted("admin");
  expect(await initializeWorkspaceAccess(() => "integrations")).toBe(true);
  const select = () => document.querySelector<HTMLSelectElement>("#linear-updates-workspace");
  await waitFor(() => select() !== null);
  expect(document.querySelector("#connections-settings #linear-updates-default")).toBeNull();
  select()!.value = "quiet";
  const form = select()!.closest("form")!;
  form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
  await waitFor(() => document.body.textContent!.includes("Linear updates saved."));
  expect(sent).toEqual([["/api/settings/linear-session", '{"workspaceDefault":"quiet"}']]);
});

test("a member's page has no workspace update level", async () => {
  answerHosted("member");
  expect(await initializeWorkspaceAccess(() => "integrations")).toBe(true);
  expect(document.querySelector('[data-settings-page="integrations"]')).toBeNull();
});

test("Connections says when there is nothing to connect yet", async () => {
  globalThis.fetch = (async (input: string) => {
    if (input !== "/api/auth/session") return Response.json({ sources: [] });
    const session = await localSessionResponse().json();
    return Response.json({ ...session, codeHostMissing: true, linearMissing: true });
  }) as unknown as typeof fetch;
  expect(await initializeWorkspaceAccess(() => "connections")).toBe(true);
  const page = document.querySelector<HTMLElement>("#connections-settings")!;
  await waitFor(() => page.textContent !== "");
  expect(page.textContent).toBe("Nothing to connect yet. Add a tracker or GitHub plugin first.");
});

test("Connections shows only the account at the code host without a tracker", async () => {
  globalThis.fetch = (async (input: string) => {
    if (input === "/api/auth/session") return localSessionResponse();
    return Response.json(
      input === "/api/settings/plugins" ? { entries: [gitHubEntry()] } : { sources: [] },
    );
  }) as unknown as typeof fetch;
  expect(await initializeWorkspaceAccess(() => "connections")).toBe(true);
  await waitFor(() => document.querySelector("[data-personal-plugin]") !== null);
  const page = document.querySelector("#connections-settings")!;
  expect(sections("#connections-settings section:not([hidden])")).toEqual(["GitHub"]);
  expect(page.textContent).toContain("Link GitHub account");
  expect(page.textContent).toContain("Open pull requests as me");
  expect(page.textContent).not.toContain("Unlink");
});

test("GitHub sign-in works without a Linear plugin and leaves its settings hidden", async () => {
  window.document.body.innerHTML = '<div id="page-content"></div>' + window.document.body.innerHTML;
  answerSession(() => Response.json({ configured: true, linearMissing: true }, { status: 401 }));
  expect(await initializeWorkspaceAccess(() => "integrations")).toBe(false);
  expect(window.document.querySelector('a[href="/auth/github"]')?.textContent).toBe(
    "Sign in with GitHub",
  );

  const session = { role: "admin", workspaceId: "w", workspaces: [], csrfToken: "c" };
  const asked: string[] = [];
  globalThis.fetch = (async (input: string) => {
    asked.push(input);
    return Response.json({ ...session, linearMissing: true });
  }) as unknown as typeof fetch;
  expect(await initializeWorkspaceAccess(() => "integrations")).toBe(true);
  expect(window.document.body.textContent).not.toContain("New client secret");
  expect(
    renderPerformance({ range: "24h", data: null, loading: false, error: "Down" }),
  ).not.toContain("Linear");
  expect(asked.filter((path) => path.includes("linear"))).toEqual([]);
});

test("a missing session route does not open the dashboard", async () => {
  answerSession(() => Response.json({ error: "Not found" }, { status: 404 }));
  expect(await initializeWorkspaceAccess(() => "integrations")).toBe(false);
});
