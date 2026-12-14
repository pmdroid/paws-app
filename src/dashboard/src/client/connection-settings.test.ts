import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createConnectionSettings } from "./connection-settings";
import { unmountReactRoots } from "./react-roots";
import { setExperimentShown, setSettingsAdmin } from "./settings-pages";

let window: Window;
const saved = new Map<string, unknown>();
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event", "confirm"] as const;
let calls: { method: string; path: string; body?: unknown }[];
let confirmations: string[];
let confirmAnswer: boolean;

const sentry = {
  id: "01SENTRY",
  provider: "sentry",
  identityKind: "provider_key",
  externalInstallationId: "inst-1",
  endpoint: "https://sentry.io",
  state: "active",
  health: "ok",
  failure: null as string | null,
};
const grant = {
  id: "01GRANT",
  connectionId: sentry.id,
  destination: "planning",
  operation: "sentry.list_issues",
  resource: "project-1",
};
const access = (grants: (typeof grant)[]) => ({
  connections: [
    sentry,
    { ...sentry, id: "01OLD", state: "expired" },
    { ...sentry, id: "01GONE", state: "disconnected" },
    { ...sentry, id: "01BAD", health: "failing", failure: "Refused." },
  ],
  grants,
  preview: [
    { destination: "planning", available: grants, waiting: [] },
    { destination: "code", available: [], waiting: grants },
  ],
});

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/connections" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window"
        ? window
        : name === "confirm"
          ? (text: string) => confirmations.push(text) > 0 && confirmAnswer
          : (window as unknown as Record<string, unknown>)[name];
  }
  [calls, confirmations, confirmAnswer] = [[], [], false];
  setSettingsAdmin(true);
  setExperimentShown("slackAgent", true);
});

afterEach(async () => {
  await unmountReactRoots();
  setExperimentShown("slackAgent", false);
  setExperimentShown("mcpServers", false);
  setSettingsAdmin(true);
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  await window.happyDOM.close();
});

async function until(ready: () => boolean) {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mounted() {
  let current = access([grant]);
  const root = window.document.createElement("div") as unknown as HTMLElement;
  createConnectionSettings(() => async (method, path, body) => {
    calls.push({ method, path, ...(body === undefined ? {} : { body }) });
    if (method === "DELETE" && path.startsWith("/api/settings/connections/access/"))
      current = access([]);
    if (method === "POST" && path === "/api/settings/connections/access") current = access([grant]);
    return current;
  }).mount(root, "http://127.0.0.1:8787");
  await until(() => root.querySelector("[data-preview]") !== null);
  return root;
}

const text = (root: HTMLElement, selector: string) =>
  root.querySelector(selector)?.textContent ?? "";
const click = (root: HTMLElement, action: string) =>
  root
    .querySelector<HTMLElement>(`[data-connections="${action}"]`)!
    .dispatchEvent(new Event("click", { bubbles: true }));

test("an admin sees connections, rules and what each destination receives", async () => {
  const root = await mounted();
  expect(calls).toEqual([{ method: "GET", path: "/api/settings/connections/access" }]);
  expect(text(root, `[data-connection-status="${sentry.id}"]`)).toBe(
    "Active · last read passed · 1 access rule",
  );
  expect(text(root, '[data-connection-status="01OLD"]')).toContain("Expired");
  expect(text(root, '[data-connection-status="01GONE"]')).toContain("Disconnected");
  expect(text(root, '[data-connection="01BAD"]')).toContain("Next: Refused.");
  expect(root.querySelector('[data-connections="disconnect:01GONE"]')).toBeNull();
  expect(text(root, "[data-providers]")).toContain("isn't available yet");
  expect(text(root, `[data-grant="${grant.id}"]`)).toContain("Planning sessions · sentry · inst-1");
  expect(text(root, '[data-preview="slack"]')).toContain("doesn't use connection reads yet");
  expect(text(root, '[data-preview="planning"]')).toContain("sentry.list_issues on project-1");
  expect(text(root, '[data-preview="code"]')).toContain("not offered until");
  expect(text(root, "[data-mcp-prerequisite]")).toContain("MCP servers are off");
  const options = (id: string) =>
    [...root.querySelector<HTMLSelectElement>(`#connections-${id}`)!.options].map((o) => o.value);
  expect(options("destination")).toEqual(["planning", "code"]);
  expect(options("connection")).toEqual(["", sentry.id, "01BAD"]);
});

test("disconnecting names the credential and does nothing when declined", async () => {
  const root = await mounted();
  click(root, `disconnect:${sentry.id}`);
  expect(confirmations[0]).toBe(
    "Disconnect sentry · inst-1 for the whole workspace? Paws deletes the stored credential. Reconnecting needs a new one. Its 1 access rule stop allowing reads at once.",
  );
  expect(calls.some((call) => call.method === "DELETE")).toBe(false);
  confirmAnswer = true;
  click(root, `disconnect:${sentry.id}`);
  await until(() => calls.some((call) => call.method === "DELETE"));
  expect(calls.find((call) => call.method === "DELETE")?.path).toBe(
    `/api/settings/connections/${sentry.id}`,
  );
});

test("legacy MCP exposure is stated while the MCP switch is on", async () => {
  setExperimentShown("mcpServers", true);
  const root = await mounted();
  expect(text(root, "[data-mcp-exposure]")).toContain("without an access rule");
});

test("removing a rule shows what remains, and adding one sends only the rule", async () => {
  const root = await mounted();
  click(root, `revoke:${grant.id}`);
  await until(() => root.querySelector("[data-grants-empty]") !== null);
  expect(text(root, '[data-preview="planning"]')).toContain("Nothing");
  const set = (id: string, value: string) =>
    (root.querySelector<HTMLInputElement>(`#connections-${id}`)!.value = value);
  set("destination", "code");
  set("connection", sentry.id);
  set("operation", "sentry.list_issues");
  set("resource", "project-1");
  root
    .querySelector("#connections-form")!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await until(() => root.querySelector(`[data-grant="${grant.id}"]`) !== null);
  expect(calls.find((call) => call.method === "POST")?.body).toEqual({
    connectionId: sentry.id,
    destination: "code",
    operation: "sentry.list_issues",
    resource: "project-1",
  });
});

test("a member gets an empty page and Paws is never asked", () => {
  setSettingsAdmin(false);
  const root = window.document.createElement("div") as unknown as HTMLElement;
  createConnectionSettings(() => async () => calls.push({ method: "", path: "" })).mount(root, "x");
  expect([root.textContent, calls.length]).toEqual(["", 0]);
});
