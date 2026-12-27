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
  ).toEqual(["Sign in with GitHub", "Connect the GitHub App", "Choose repositories"]);
  expect(content.querySelector('[data-setup-step="done"] .setup-step-title')?.textContent).toBe(
    "Sign in with GitHub",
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

test("the signed-out page only offers GitHub sign-in", async () => {
  respond(Response.json({ configured: true }, { status: 401 }));
  expect(await initializeWorkspaceAccess(() => null)).toBe(false);
  const panel = window.document.querySelector(".login-panel")!;
  expect(panel.textContent).toContain("Use the GitHub account a workspace admin invited.");
  expect(panel.textContent).not.toContain("Linear");
  expect(panel.querySelector("a")?.getAttribute("href")).toBe("/auth/github");
});

test("sign-in waits for GitHub credentials", async () => {
  respond(Response.json({ configured: false }, { status: 401 }));
  expect(await initializeWorkspaceAccess(() => null)).toBe(false);
  const panel = window.document.querySelector(".login-panel")!;
  expect(panel.textContent).toContain("GitHub App credentials");
  expect(panel.querySelector("a")).toBeNull();
});

function respondConfigured(response: Response, incomplete = false) {
  const requested: string[] = [];
  globalThis.fetch = (async (url: URL | string) => {
    requested.push(String(url));
    if (String(url) === "/api/auth/session") return response.clone();
    if (String(url) === "/api/workspaces/github-app")
      return Response.json({
        configured: true,
        appId: "123",
        clientId: "Iv1.fixture",
        needsPrivateKey: incomplete,
        needsWebhookSecret: incomplete,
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

for (const incomplete of [false, true]) {
  test(`an admin can repair the GitHub App before selecting repositories (missing credentials: ${incomplete})`, async () => {
    respondConfigured(session("admin", false), incomplete);
    expect(await initializeWorkspaceAccess(() => null)).toBe(false);
    await settle();
    const setup = document.querySelector("[data-setup-github]")!;
    const edit = setup.querySelector<HTMLButtonElement>("[data-github-app-setup-toggle]");
    expect(edit?.textContent).toBe("Edit GitHub App");
    edit!.click();
    const panel = setup.querySelector<HTMLElement>("#workspace-github-app-setup")!;
    expect(panel.hidden).toBe(false);
    expect(panel.querySelector<HTMLInputElement>('[name="appId"]')!.readOnly).toBe(false);
    expect(panel.querySelector<HTMLInputElement>('[name="clientId"]')!.readOnly).toBe(true);
    expect(panel.querySelector<HTMLTextAreaElement>('[name="privateKeyPem"]')!.required).toBe(
      incomplete,
    );
    expect(panel.querySelector<HTMLInputElement>('[name="webhookSecret"]')?.required).toBe(
      incomplete ? true : undefined,
    );
  });
}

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
