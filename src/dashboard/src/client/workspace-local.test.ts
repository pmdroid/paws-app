import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { localSessionResponse } from "../../../../test/local-session";
import { waitFor } from "../../../../test/wait-for";
import { unmountReactRoots } from "./react-roots";
import { renderPerformance } from "./performance";
import { setSettingsAdmin } from "./settings-pages";
import { initializeWorkspaceAccess } from "./workspace";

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
  window = new Window({ url: "http://127.0.0.1:8787/settings/integrations" });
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
  expect(text).toContain("Link GitHub to start work from your GitHub issues");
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
  expect(await initializeWorkspaceAccess(() => "account")).toBe(true);
  const button = () =>
    document.querySelector<HTMLButtonElement>('#account-settings [data-tracker="tracker"]');
  await waitFor(() => button() !== null);
  button()!.click();
  await waitFor(() => sent.length > 0);
  expect(sent).toEqual([["/api/settings/issue-sources/tracker/link", "csrf-local"]]);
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
