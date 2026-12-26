import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { unmountReactRoots } from "./react-roots";
import { initializeWorkspaceAccess, showWorkspaceSettingsPage } from "./workspace";

const GLOBALS = ["window", "document", "location", "sessionStorage", "HTMLElement", "Event"];
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let window: Window;

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/dashboard/settings/merging" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.body.innerHTML =
    '<div id="top"></div><div id="banner"></div><div id="page-content"></div><section id="workspace-access" hidden></section>';
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

function respond(response: Response) {
  globalThis.fetch = (async (url: URL | string) =>
    String(url) === "/api/auth/session"
      ? response.clone()
      : Response.json({ error: "unavailable" }, { status: 503 })) as typeof fetch;
}

const session = (role: string, complete: boolean) =>
  Response.json({
    role,
    workspaceId: "w",
    csrfToken: "t",
    workspaces: [],
    setup: { repositories: complete ? 1 : 0, complete },
  });

test("an admin of an unfinished setup sees only the setup steps with the Integrations GitHub component", async () => {
  respond(session("admin", false));
  expect(await initializeWorkspaceAccess(() => null)).toBe(false);
  const content = window.document.querySelector("#page-content")!;
  expect(
    [...content.querySelectorAll("[data-setup-step] .setup-step-title")].map((b) => b.textContent),
  ).toEqual(["Connect Linear", "Connect the GitHub App", "Choose repositories"]);
  expect(content.querySelector('[data-setup-step="done"] .setup-step-title')?.textContent).toBe(
    "Connect Linear",
  );
  expect(content.querySelector('[data-setup-step="next"] .setup-step-hint')?.textContent).toBe(
    "Paws's GitHub App must be installed on the organization or account whose repositories it will work on. Installing it needs an owner of that organization; connecting it here needs only read access to those repositories.",
  );
  expect(content.querySelector("[data-setup-github] #workspace-github-integration")).not.toBeNull();
  expect(window.document.querySelector("#top")!.hasAttribute("hidden")).toBe(true);
  expect(window.document.querySelector("#workspace-access")!.hasAttribute("hidden")).toBe(true);
});

test("a member of an unfinished setup sees only the waiting message and sign-out", async () => {
  respond(session("member", false));
  expect(await initializeWorkspaceAccess(() => null)).toBe(false);
  const content = window.document.querySelector("#page-content")!;
  expect(content.querySelector("p")?.textContent).toBe(
    "An admin is still setting up Paws. You'll be able to use it once GitHub is connected.",
  );
  expect(content.querySelector("[data-setup-signout]")?.textContent).toBe("Sign out");
  expect(content.querySelector("[data-setup-step], #workspace-github-integration")).toBeNull();
});

test("a finished setup opens the dashboard", async () => {
  respond(session("member", true));
  expect(await initializeWorkspaceAccess(() => null)).toBe(true);
  expect(window.document.querySelector("[data-setup-screen]")).toBeNull();
});

test("the sign-in page states both roles before sign-in", async () => {
  respond(Response.json({ configured: true }, { status: 401 }));
  expect(await initializeWorkspaceAccess(() => null)).toBe(false);
  expect(window.document.querySelector("#page-content")?.textContent).toContain(
    "To set up Paws you need to be an admin of your Linear workspace. Paws's GitHub App must be installed on the GitHub organization or account whose repositories it will work on; installing it needs an owner of that organization. After setup, other people only need to sign in with Linear.",
  );
});

function respondConfigured(response: Response) {
  const requested: string[] = [];
  globalThis.fetch = (async (url: URL | string) => {
    requested.push(String(url));
    if (String(url) === "/api/auth/session") return response.clone();
    if (String(url) === "/api/workspaces/github-app")
      return Response.json({
        configured: true,
        canManage: true,
        webhookUrl: "",
        permissions: {},
        events: [],
      });
    return Response.json({ error: "unavailable" }, { status: 503 });
  }) as typeof fetch;
  return requested;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a configured GitHub App loads repository setup on the setup screen", async () => {
  const requested = respondConfigured(session("admin", false));
  expect(await initializeWorkspaceAccess(() => null)).toBe(false);
  await settle();
  expect(requested).toContain("/api/workspaces/github-connect");
});

test("a configured GitHub App checks GitHub only once Integrations is shown", async () => {
  const requested = respondConfigured(session("admin", true));
  expect(await initializeWorkspaceAccess(() => null)).toBe(true);
  await settle();
  expect(requested).not.toContain("/api/workspaces/github-app");
  expect(requested).not.toContain("/api/workspaces/github-connect");
  showWorkspaceSettingsPage("integrations");
  await settle();
  expect(requested).toContain("/api/workspaces/github-app");
  expect(requested).toContain("/api/workspaces/github-connect");
});

test("a configured GitHub App checks GitHub at once when Integrations is already shown", async () => {
  const requested = respondConfigured(session("admin", true));
  expect(await initializeWorkspaceAccess(() => "integrations")).toBe(true);
  await settle();
  expect(requested).toContain("/api/workspaces/github-connect");
});

test("an admin setting up Paws without Linear sees the GitHub sign-in steps", async () => {
  respond(
    Response.json({
      role: "admin",
      workspaceId: "w",
      csrfToken: "t",
      workspaces: [],
      signIn: "github",
      setup: { repositories: 0, complete: false },
    }),
  );
  expect(await initializeWorkspaceAccess(() => null)).toBe(false);
  const content = window.document.querySelector("#page-content")!;
  expect(
    [...content.querySelectorAll("[data-setup-step] .setup-step-title")].map((b) => b.textContent),
  ).toEqual(["Sign in with GitHub", "Connect the GitHub App", "Choose repositories"]);
  expect(content.textContent).not.toContain("Linear");
});

test("a workspace without Linear leaves out the Linear account, connection and updates", async () => {
  globalThis.fetch = (async (url: URL | string) =>
    String(url) === "/api/auth/session"
      ? Response.json({
          role: "admin",
          workspaceId: "w",
          csrfToken: "t",
          user: { name: "Ada", email: "ada@example.com" },
          workspaces: [{ id: "w", name: "Paws", role: "admin" }],
          signIn: "github",
          setup: { repositories: 1, complete: true },
        })
      : Response.json({ error: "unavailable" }, { status: 503 })) as typeof fetch;
  expect(await initializeWorkspaceAccess(() => null)).toBe(true);
  const root = window.document.querySelector("#workspace-access")!;
  expect(root.querySelector('[data-settings-page="account"] .adm-profile h2')?.textContent).toBe(
    "Signed in with GitHub",
  );
  expect(root.querySelector("#linear-updates-title")).toBeNull();
  expect([...root.querySelectorAll("h2")].map((h) => h.textContent)).not.toContain("Linear");
});

test("a Linear workspace keeps the Linear account and connection", async () => {
  globalThis.fetch = (async (url: URL | string) =>
    String(url) === "/api/auth/session"
      ? Response.json({
          role: "admin",
          workspaceId: "w",
          csrfToken: "t",
          workspaces: [{ id: "w", name: "Acme", role: "admin" }],
          signIn: "linear",
          setup: { repositories: 1, complete: true },
        })
      : Response.json({ error: "unavailable" }, { status: 503 })) as typeof fetch;
  expect(await initializeWorkspaceAccess(() => null)).toBe(true);
  const root = window.document.querySelector("#workspace-access")!;
  expect(root.querySelector('[data-settings-page="account"] .adm-profile h2')?.textContent).toBe(
    "Signed in with Linear",
  );
  expect([...root.querySelectorAll("h2")].map((h) => h.textContent)).toContain("Linear");
});

test("the steps move on to repositories once GitHub is signed in", async () => {
  globalThis.fetch = (async (url: URL | string) => {
    if (String(url) === "/api/auth/session") return session("admin", false);
    if (String(url) === "/api/workspaces/github-app") return Response.json({ configured: true });
    if (String(url) === "/api/workspaces/github-connect")
      return Response.json({ status: "needs_repositories", canManage: true });
    return Response.json({
      signedIn: true,
      login: "octo",
      installations: [{ id: "1", account: "acme" }],
      installationId: "1",
      repositories: [{ repository: "acme/app", private: true }],
      teams: [{ id: "team", name: "Team", key: "TEAM" }],
      mappings: [],
    });
  }) as typeof fetch;
  expect(await initializeWorkspaceAccess(() => null)).toBe(false);
  await settle();
  const content = window.document.querySelector("#page-content")!;
  expect(
    [...content.querySelectorAll("[data-setup-step]")].map((step) =>
      step.getAttribute("data-setup-step"),
    ),
  ).toEqual(["done", "done", "next"]);
  expect(content.querySelector('[aria-current="step"] .setup-step-title')?.textContent).toBe(
    "Choose repositories",
  );
});

test("GitHub sign-in never mentions Linear", async () => {
  respond(Response.json({ configured: true, signIn: "github" }, { status: 401 }));
  expect(await initializeWorkspaceAccess(() => null)).toBe(false);
  const panel = window.document.querySelector(".login-panel")!;
  expect(panel.textContent).not.toContain("Linear");
  expect(panel.querySelector("a")?.getAttribute("href")).toBe("/auth/github");
});
