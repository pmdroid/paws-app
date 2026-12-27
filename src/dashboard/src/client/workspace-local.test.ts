import { afterEach, beforeEach, expect, test } from "bun:test";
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
    [...window.document.querySelectorAll("#account-settings button")].find(({ textContent }) =>
      textContent?.includes("Link"),
    ) as unknown as HTMLButtonElement | undefined;
  await waitFor(() => button() !== undefined);
  button()!.click();
  await waitFor(() => sent.length > 0);
  expect(sent).toEqual([["/api/settings/issue-sources/tracker/link", "csrf-local"]]);
});

test("without a Linear plugin the dashboard says so and offers no Linear settings", async () => {
  const signedOut = { error: "No Linear plugin.", linearMissing: true };
  window.document.body.innerHTML = '<div id="page-content"></div>' + window.document.body.innerHTML;
  answerSession(() => Response.json(signedOut, { status: 401 }));
  expect(await initializeWorkspaceAccess(() => "integrations")).toBe(false);
  expect(window.document.body.textContent).toContain("paws plugin install <file>");
  expect(window.document.querySelector('a[href="/auth/linear"]')).toBeNull();

  const session = { role: "admin", workspaceId: "w", workspaces: [], csrfToken: "c" };
  const asked: string[] = [];
  globalThis.fetch = (async (input: string) => {
    asked.push(input);
    return Response.json({ ...session, signIn: "linear", linearMissing: true });
  }) as unknown as typeof fetch;
  expect(await initializeWorkspaceAccess(() => "integrations")).toBe(true);
  expect(window.document.body.textContent).toContain("The Linear plugin isn't running");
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
