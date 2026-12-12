import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createMcpServerSettings } from "./mcp-server-settings";
import { unmountReactRoots } from "./react-roots";

let window: Window;
const saved = new Map<string, unknown>();
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
let calls: { method: string; path: string; body?: unknown }[];

const SECRET = "sntrys_secret_value";
const tool = (name: string, description: string, hint = {}) => ({ name, description, ...hint });
const sentry = {
  ...{ id: "sentry", name: "Sentry", url: "https://mcp.sentry.dev/mcp", enabled: true },
  ...{ headerNames: ["Authorization"], headers: { Authorization: "set" }, slackChannel: false },
  ...{ allowedTools: ["find_issues"], readOnlyTools: [] },
  catalog: {
    fetchedAt: Date.UTC(2026, 11, 1),
    tools: [
      tool("find_issues", "Search issues", { readOnlyHint: true }),
      tool("update_issue", "Change an issue", { destructiveHint: true }),
      tool("get_trace", "Read a trace"),
      tool("very_long_tool", "", { readOnlyHint: true }),
    ],
  },
  skipped: [{ tool: "very_long_tool", reason: "Its name is longer than 40 characters." }],
};

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/mcp-servers" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  calls = [];
});

afterEach(async () => {
  await unmountReactRoots();
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

async function until(ready: () => boolean) {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mounted(fail = false) {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  createMcpServerSettings(() => async (method, path, body) => {
    calls.push({ method, path, ...(body === undefined ? {} : { body }) });
    if (fail && method === "PUT") throw new Error("Paws refused the change.");
    return method === "GET"
      ? { servers: [sentry] }
      : { ...sentry, ...(body as object), headers: sentry.headers };
  }).mount(root, "http://127.0.0.1:8787");
  await until(() => root.querySelector('[data-mcp-server="sentry"]') !== null);
  return root;
}

const click = (root: HTMLElement, action: string) =>
  root.querySelector<HTMLElement>(`[data-mcp="${action}"]`)!.click();
function tick(root: HTMLElement, id: string, on = true) {
  const input = root.querySelector<HTMLInputElement>(`#${id}`)!;
  input.checked = on;
  input.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
}
async function save(root: HTMLElement) {
  expect(root.querySelector('form#mcp-form button[type="submit"]')).not.toBeNull();
  root
    .querySelector("form#mcp-form")!
    .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await until(() => root.textContent?.includes("Saved Sentry.") ?? false);
  return calls.at(-1)!;
}

test("the list shows the URL, allowed tools, fetch time and Slack switch", async () => {
  const root = await mounted();
  const card = root.querySelector('[data-mcp-server="sentry"]')!.textContent;
  expect(card).toContain("https://mcp.sentry.dev/mcp");
  expect(card).toContain("1 tool allowed · Tools fetched 12/1/2026");
  expect(root.querySelector<HTMLInputElement>("#mcp-slack-sentry")!.checked).toBe(false);
  tick(root, "mcp-slack-sentry");
  await until(() => calls.length === 2);
  expect(calls[1]).toMatchObject({
    method: "PUT",
    path: "/api/settings/mcp-servers/sentry",
    body: { slackChannel: true, headers: {}, allowedTools: ["find_issues"] },
  });
});

test("a failed Slack switch save puts the switch back", async () => {
  const root = await mounted(true);
  tick(root, "mcp-slack-sentry");
  await until(() => root.textContent?.includes("Paws refused the change.") ?? false);
  expect(root.querySelector<HTMLInputElement>("#mcp-slack-sentry")!.checked).toBe(false);
});

test("header values are never rendered, and a replaced value is sent only on save", async () => {
  const root = await mounted();
  click(root, "edit:sentry");
  expect(root.querySelector("[data-mcp-header-status]")!.textContent).toBe("Set");
  expect(root.querySelector("#mcp-secret-0")).toBeNull();
  click(root, "replace:0");
  root.querySelector<HTMLInputElement>("#mcp-secret-0")!.value = SECRET;
  click(root, "add-header");
  expect(root.querySelector<HTMLInputElement>("#mcp-secret-0")!.value).toBe(SECRET);
  expect(root.innerHTML).not.toContain(SECRET);
  click(root, "drop:1");
  const sent = await save(root);
  expect(sent.body).toMatchObject({ headers: { Authorization: SECRET } });
  expect(root.innerHTML).not.toContain(SECRET);
  click(root, "edit:sentry");
  click(root, "clear:0");
  expect(root.querySelector("[data-mcp-header-status]")!.textContent).toBe("Cleared when you save");
  expect((await save(root)).body).toMatchObject({ headers: { Authorization: "" } });
});

test("a destructive tool can't be ticked, an unannotated one needs the read-only confirmation, and save sends the allowlist", async () => {
  const root = await mounted();
  click(root, "edit:sentry");
  const box = (index: number) => root.querySelector<HTMLInputElement>(`#mcp-tool-${index}`)!;
  expect(box(0).checked).toBe(true);
  expect(box(1).disabled).toBe(true);
  expect(root.querySelector('[data-mcp-tool="update_issue"]')!.textContent).toContain(
    "Not read-only",
  );
  expect(box(2).disabled).toBe(true);
  expect(root.querySelector('[data-mcp-tool="very_long_tool"]')!.textContent).toContain(
    "Not offered: Its name is longer than 40 characters.",
  );
  tick(root, "mcp-tool-1");
  tick(root, "mcp-confirm-2");
  expect(box(2).disabled).toBe(false);
  tick(root, "mcp-tool-2");
  expect((await save(root)).body).toEqual({
    name: "Sentry",
    url: "https://mcp.sentry.dev/mcp",
    headerNames: ["Authorization"],
    headers: {},
    allowedTools: ["find_issues", "get_trace"],
    readOnlyTools: ["get_trace"],
    slackChannel: false,
    enabled: true,
  });
});

test("Fetch tools refreshes a stored server and saves a new one first", async () => {
  const root = await mounted();
  click(root, "edit:sentry");
  click(root, "fetch");
  await until(() => root.textContent?.includes("Fetched 4 tools.") ?? false);
  expect(calls.at(-1)).toEqual({
    method: "POST",
    path: "/api/settings/mcp-servers/sentry/refresh",
  });
  click(root, "cancel");
  click(root, "add");
  for (const [id, value] of [
    ["mcp-name", "Datadog"],
    ["mcp-id", "datadog"],
    ["mcp-url", "https://mcp.datadoghq.com/mcp"],
    ["mcp-header-0", "DD-API-KEY"],
    ["mcp-secret-0", "dd-key"],
  ])
    root.querySelector<HTMLInputElement>(`#${id}`)!.value = value!;
  click(root, "fetch");
  await until(() => root.textContent?.includes("and saved the server") ?? false);
  expect(calls.at(-1)).toMatchObject({
    method: "PUT",
    path: "/api/settings/mcp-servers/datadog",
    body: { name: "Datadog", headerNames: ["DD-API-KEY"], headers: { "DD-API-KEY": "dd-key" } },
  });
});
