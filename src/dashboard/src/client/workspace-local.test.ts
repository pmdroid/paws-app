import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { localSessionResponse } from "../../../../test/local-session";
import { unmountReactRoots } from "./react-roots";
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
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

function answerSession(response: () => Response) {
  globalThis.fetch = (async () => response()) as unknown as typeof fetch;
}

test("a local Paws opens for its owner and offers no sign-in or connections", async () => {
  answerSession(() => localSessionResponse("csrf-local"));
  expect(await initializeWorkspaceAccess(() => "integrations")).toBe(true);
  const text = window.document.body.textContent;
  expect(text).toContain("so it can't connect Linear or GitHub yet.");
  expect(text).not.toContain("Sign out");
  expect(window.document.querySelector('meta[name="paws-csrf"]')!.getAttribute("content")).toBe(
    "csrf-local",
  );
});

test("a missing session route does not open the dashboard", async () => {
  answerSession(() => Response.json({ error: "Not found" }, { status: 404 }));
  expect(await initializeWorkspaceAccess(() => "integrations")).toBe(false);
});
