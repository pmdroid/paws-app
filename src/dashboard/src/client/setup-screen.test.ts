import { settleReactWork } from "./settle-react";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { unmountReactRoots } from "./react-roots";
import type { CodeHostGuide } from "../../../plugins";
import { initializeWorkspaceAccess } from "./workspace";

const GLOBALS = ["window", "document", "location", "sessionStorage", "HTMLElement", "Event"];
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let window: Window;

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/merging" });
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

const FORGE: CodeHostGuide = {
  id: "code-host:forge",
  label: "Forge",
  app: "Forge connection",
  hosts: ["forge.example"],
  permissionsUrl: null,
  steps: {
    connect: { title: "Connect Forge", hint: "Forge lets Paws in." },
    repositories: { title: "Choose projects", hint: "Paws works on them." },
  },
};

const session = (role: string, complete: boolean) =>
  Response.json({
    role,
    workspaceId: "w",
    csrfToken: "t",
    workspaces: [],
    codeHost: FORGE,
    setup: { repositories: complete ? 1 : 0, complete },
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

for (const incomplete of [false, true]) {
  test(`an admin can repair the GitHub App before selecting repositories (missing credentials: ${incomplete})`, async () => {
    respondConfigured(session("admin", false), incomplete);
    expect(await initializeWorkspaceAccess(() => null)).toBe(false);
    await settleReactWork();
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

test("the first setup shows the steps and the name of the running code host", async () => {
  respondConfigured(session("admin", false));
  expect(await initializeWorkspaceAccess(() => null)).toBe(false);
  await settleReactWork();
  const page = window.document.querySelector('[data-setup-screen="admin"]')!;
  expect(page.textContent).toContain("Connect Forge and choose repositories");
  const steps = [...page.querySelectorAll("[data-setup-steps] li")].map((step) => step.textContent);
  expect(steps).toHaveLength(3);
  expect(steps[0]).toContain("Sign in with GitHub");
  expect(steps[1]).toContain("Connect Forge");
  expect(steps[2]).toContain("Choose projects");
  expect(page.querySelector("#code-host-repositories")).not.toBeNull();
});
