import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { mountSecretRotations } from "./secret-rotation";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";
import { initializeWorkspaceAccess } from "./workspace";

const GLOBALS = ["window", "document", "location", "sessionStorage", "HTMLElement", "FormData"];
const saved = new Map(GLOBALS.map((name) => [name, (globalThis as Record<string, unknown>)[name]]));
const realFetch = globalThis.fetch;
let window: Window;
let posts: unknown[];

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/integrations" });
  for (const name of GLOBALS)
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  posts = [];
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  await window.happyDOM.close();
});

function serve(role: string, answers: Response[] = []) {
  window.document.body.innerHTML = '<section id="workspace-access" hidden></section>';
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    if (init?.method === "POST") posts.push(JSON.parse(String(init.body)));
    if (init?.method === "POST") return answers.shift() ?? Response.json({ rotated: true });
    const workspaces = [{ id: "w", name: "Acme", role }];
    return String(url) === "/api/auth/session"
      ? Response.json({ role, workspaceId: "w", csrfToken: "t", workspaces })
      : Response.json({ configured: true, signedIn: false, mappings: [] });
  }) as typeof fetch;
}

const fire = (element: Element | null | undefined, type = "click") =>
  element!.dispatchEvent(new window.Event(type, { bubbles: true, cancelable: true }) as never);
const text = (selector: string) => window.document.querySelector(selector)?.textContent;

function mount(fields: { name: string; label: string; optional?: boolean }[], pendable = false) {
  const rotation = { id: "x", label: "Secret", path: "/x", fields, pendable };
  const handle = mountSecretRotations(window.document.body as never, "t", [rotation]);
  const container = handle.container;
  fire(container.querySelector("[data-rotate]"));
  return { container, handle, submit: () => fire(container.querySelector("form"), "submit") };
}

test("an admin sees Rotate for the Linear client and both webhook secrets, a member doesn't", async () => {
  serve("member");
  await initializeWorkspaceAccess(() => "integrations");
  await settleReactWork();
  expect(window.document.querySelector("[data-rotate]")).toBeNull();
  serve("admin");
  await initializeWorkspaceAccess(() => "integrations");
  await settleReactWork();
  const rows = [...window.document.querySelectorAll("[data-rotation]")];
  expect(rows.map((row) => row.getAttribute("data-rotation"))).toEqual([
    "linear-client",
    "linear-webhook",
    "github-webhook",
  ]);
  expect(rows.every((row) => row.querySelector("[data-rotate]"))).toBe(true);
});

test("a failed rotation shows its reason and keeps the stored value shown as current", async () => {
  serve("admin", [Response.json({ error: "Saving failed." }, { status: 503 })]);
  const { container, submit } = mount([
    { name: "clientSecret", label: "New client secret" },
    { name: "clientId", label: "New client ID", optional: true },
  ]);
  const inputs = [...container.querySelectorAll("input")];
  expect(inputs.map((input) => input.value)).toEqual(["", ""]);
  inputs[0]!.value = "synthetic-marker";
  submit();
  await settleReactWork();
  expect(posts).toEqual([{ clientSecret: "synthetic-marker" }]);
  expect(text("[data-rotation-result]")).toBe("Failed: Saving failed.");
  expect(text("[data-rotation-current]")).toBe("Stored encrypted in Settings");
});

test("an environment-set value names its variable and has no Rotate action", async () => {
  const error = "Set by environment variable LINEAR_WEBHOOK_SECRET; remove it to edit here";
  serve("admin", [Response.json({ error }, { status: 409 })]);
  const { container, handle, submit } = mount([]);
  submit();
  await settleReactWork();
  expect(text("[data-rotation-result]")).toBe(`Refused: ${error}`);
  expect(text("[data-env-source]")).toBe("Set by LINEAR_WEBHOOK_SECRET in the service environment");
  handle.setVariables("x", ["LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET"]);
  expect(text("[data-env-source]")).toContain("LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET");
  expect(container.querySelector("[data-rotate], form")).toBeNull();
});

test("a pending GitHub rotation shows since when and retries", async () => {
  const error = "GitHub refused the new secret. Retry.";
  serve("admin", [Response.json({ error }, { status: 502 })]);
  const { container, submit } = mount([], true);
  submit();
  await settleReactWork();
  expect(text("[data-rotation-pending]")).toMatch(/^Rotation pending since \d\d:\d\dRetry$/);
  fire(container.querySelector("[data-rotation-retry]"));
  await settleReactWork();
  expect(posts).toEqual([{}, {}]);
  expect(container.querySelector("[data-rotation-pending]")).toBeNull();
  expect(text("[data-rotation-result]")).toBe("Rotated.");
});
