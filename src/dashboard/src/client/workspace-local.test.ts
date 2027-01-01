import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { createElement } from "react";
import { codeHost, gitHubEntry } from "../../../../test/dashboard-screens/code-host";
import { linearEntry } from "../../../../test/dashboard-screens/workspace-plugins";
import { localSessionResponse } from "../../../../test/local-session";
import { waitFor } from "../../../../test/wait-for";
import { CodeHostSetupPart } from "./code-host-page";
import { unmountReactRoots } from "./react-roots";
import { renderPerformance } from "./performance";
import { setSettingsAdmin } from "./settings-pages";
import { renderMarkup } from "./theme";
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
  window = new Window({ url: "http://127.0.0.1:8787/workspace/plugins/code-host/github" });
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

test("a local Paws opens for its owner without a sign-in", async () => {
  answerSession(() => localSessionResponse("csrf-local"));
  expect(await initializeWorkspaceAccess(() => "plugins")).toBe(true);
  const text = window.document.body.textContent;
  expect(text).not.toContain("Sign out");
  expect(window.document.querySelector('meta[name="paws-csrf"]')!.getAttribute("content")).toBe(
    "csrf-local",
  );
});

test("a local owner saves the GitHub App on the GitHub page without signing in to Paws", async () => {
  const posted: unknown[] = [];
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (path !== "/api/workspaces/github-app")
      return Response.json({ ...(await localSessionResponse("csrf-local").json()), codeHost });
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
    expect(await initializeWorkspaceAccess(() => "plugins")).toBe(true);
    const page = document.createElement("div");
    document.body.append(page);
    renderMarkup(page, createElement(CodeHostSetupPart, { id: codeHost.id }));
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
      if (name === "privateKeyPem") {
        Object.defineProperty(panel.querySelector('[name="privateKeyPem"]')!, "files", {
          value: [new window.File([value], "app.pem")],
        });
        continue;
      }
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

function answerHosted(
  role: "admin" | "member",
  mcp: { connections: object[]; plugins: object[] } = { connections: [], plugins: [] },
) {
  globalThis.fetch = (async (input: string) => {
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
    if (input === "/api/settings/plugins") return Response.json({ entries: [linearEntry] });
    if (input === "/api/mcp-connections") return Response.json(mcp);
    return Response.json({ configured: false });
  }) as unknown as typeof fetch;
}

const sections = (selector: string) =>
  [...document.querySelectorAll(`${selector} h2`)].map((heading) => heading.textContent);

const UPDATES = "Updates on issues you delegate";

for (const role of ["admin", "member"] as const)
  test(`Connections holds what is personal for ${role === "admin" ? "an admin" : "a member"}`, async () => {
    answerHosted(role);
    expect(await initializeWorkspaceAccess(() => "connections")).toBe(true);
    const updates = () =>
      document.querySelector<HTMLSelectElement>(`#connections-settings [aria-label="${UPDATES}"]`);
    await waitFor(() => updates() !== null);
    expect([...updates()!.options].map((option) => option.textContent)).toEqual([
      "Use workspace default · Standard",
      "Quiet",
      "Standard",
      "Detailed",
    ]);
    expect(sections("#connections-settings")).toEqual(["Linear", "MCP connections"]);
    const page = document.querySelector("#connections-settings")!.textContent;
    expect(page).not.toContain("Mirror questions to Linear");
    expect(page).not.toContain("When Paws finishes the Linear session");
    expect(document.querySelector<HTMLElement>("#account-settings")!.hidden).toBe(true);
    expect(sections("#account-settings")).toEqual(
      expect.not.arrayContaining(["Linear", "MCP connections"]),
    );
    showWorkspaceSettingsPage("plugins");
    expect(document.querySelector<HTMLElement>("#connections-settings")!.hidden).toBe(true);
  });

const ADDRESS = "/requests/acme-access";
const NOT_INSTALLED = "The plugin that answers this client isn't installed.";

for (const { state, says, connect } of [
  { state: "running", says: null, connect: `Add http://127.0.0.1:8787${ADDRESS} as an MCP server` },
  {
    state: "off",
    says: "Acme access is turned off in this workspace, so this client gets no answers.",
    connect: "Acme access is turned off in this workspace, so no client can connect to it.",
  },
  {
    state: "settings_missing",
    says: "Acme access still needs its settings, so this client gets no answers.",
    connect: "Acme access still needs its settings, so no client can connect to it.",
  },
  { state: null, says: NOT_INSTALLED, connect: "No plugin answers clients from outside yet." },
])
  test(`Connections says why a client gets no answers: ${state ?? "not installed"}`, async () => {
    answerHosted("member", {
      connections: [
        {
          id: "laptop",
          address: ADDRESS,
          label: "Laptop",
          client: "Claude Code",
          scopes: ["paws:read"],
          repositories: null,
          createdAt: "2026-12-01T10:00:00.000Z",
          expiresAt: "2027-12-01T10:00:00.000Z",
          lastUsedAt: null,
          revokedAt: null,
          state: "active",
        },
      ],
      plugins: state ? [{ address: ADDRESS, label: "Acme access", state }] : [],
    });
    expect(await initializeWorkspaceAccess(() => "connections")).toBe(true);
    const row = () => document.querySelector<HTMLElement>('[data-connection="laptop"]');
    await waitFor(() => row() !== null);
    expect(row()!.querySelector("[data-plugin-problem]")?.textContent ?? null).toBe(says);
    expect(row()!.querySelector("[data-revoke]")).not.toBeNull();
    expect(document.querySelector("#mcp-add")!.textContent).toContain(connect);
  });

test("Connections says when there is nothing to connect yet", async () => {
  globalThis.fetch = (async (input: string) => {
    if (input !== "/api/auth/session") return Response.json({ sources: [] });
    const session = await localSessionResponse().json();
    return Response.json({ ...session, codeHostMissing: true });
  }) as unknown as typeof fetch;
  expect(await initializeWorkspaceAccess(() => "connections")).toBe(true);
  const page = document.querySelector<HTMLElement>("#connections-settings")!;
  await waitFor(() => page.textContent !== "");
  expect(page.textContent).toBe("Nothing to connect yet. Add a tracker or code host plugin first.");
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
  answerSession(() => Response.json({ configured: true }, { status: 401 }));
  expect(await initializeWorkspaceAccess(() => "plugins")).toBe(false);
  expect(window.document.querySelector('a[href="/auth/github"]')?.textContent).toBe(
    "Sign in with GitHub",
  );

  const session = { role: "admin", workspaceId: "w", workspaces: [], csrfToken: "c" };
  const asked: string[] = [];
  globalThis.fetch = (async (input: string) => {
    asked.push(input);
    return Response.json({ ...session });
  }) as unknown as typeof fetch;
  expect(await initializeWorkspaceAccess(() => "plugins")).toBe(true);
  expect(window.document.body.textContent).not.toContain("New client secret");
  expect(
    renderPerformance({ range: "24h", data: null, loading: false, error: "Down" }),
  ).not.toContain("Linear");
  expect(asked.filter((path) => path.includes("linear"))).toEqual([]);
});

test("a missing session route does not open the dashboard", async () => {
  answerSession(() => Response.json({ error: "Not found" }, { status: 404 }));
  expect(await initializeWorkspaceAccess(() => "plugins")).toBe(false);
});
