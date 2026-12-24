import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createMcpStartRequest, startRequestLine } from "./mcp-start-request";
import { unmountReactRoots } from "./react-roots";
import { waitFor } from "../../../../test/wait-for";

const ORIGIN = "http://127.0.0.1:8787";
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event", "location"] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();
const realFetch = globalThis.fetch;
let window: Window;
let calls: { url: string; init?: RequestInit }[];
let requests: unknown;
let decideAnswer: { status: number; body: unknown };

beforeEach(() => {
  window = new Window({ url: `${ORIGIN}/dashboard/issues/PAS-1` });
  const meta = window.document.createElement("meta");
  meta.setAttribute("name", "paws-csrf");
  meta.setAttribute("content", "csrf-token");
  window.document.head.appendChild(meta);
  for (const name of GLOBALS) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "window" ? window : (window as unknown as Record<string, unknown>)[name],
    });
  }
  calls = [];
  requests = {
    startRequests: [
      { itemId: "wi1", connectionId: "g1", version: 0, requestedAt: "2026-12-21T10:00:00.000Z" },
    ],
  };
  decideAnswer = { status: 200, body: { ok: true } };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, ...(init ? { init } : {}) });
    if (url === "/api/mcp-connections/start-requests") return Response.json(requests);
    if (url === "/api/mcp-connections")
      return Response.json({ connections: [{ id: "g1", client: "Claude <b>Code</b>" }] });
    return Response.json(decideAnswer.body, { status: decideAnswer.status });
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const name of GLOBALS) {
    const descriptor = saved.get(name);
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
  }
  await window.happyDOM.close();
});

function mounted(itemId: string, reload: () => Promise<void> = async () => {}) {
  const element = window.document.createElement("div");
  element.dataset["workItem"] = itemId;
  element.hidden = true;
  window.document.body.appendChild(element);
  const root = element as unknown as HTMLElement;
  const control = createMcpStartRequest(reload);
  const loaded = control.mount(root, ORIGIN, "live");
  return { root, control, loaded };
}

test("the line names the client in quotes, or an external agent without a name", () => {
  expect(startRequestLine({ client: "Cursor" })).toBe("Start requested through “Cursor”");
  expect(startRequestLine({ client: null })).toBe("Start requested through an external agent");
});

test("a pending request shows the client's name as text, in quotes, with Start and Dismiss", async () => {
  const { root } = mounted("wi1");
  await waitFor(() => root.querySelector("[data-start-request-line]") !== null);
  const line = root.querySelector("[data-start-request-line]")!;
  expect(line.textContent).toContain("Start requested through “Claude <b>Code</b>”");
  expect(line.querySelector("b")).toBeNull();
  expect(line.querySelector("time")?.getAttribute("datetime")).toBe("2026-12-21T10:00:00.000Z");
  expect(root.hidden).toBe(false);
  const labels = [...root.querySelectorAll("button")].map((button) => button.textContent);
  expect(labels).toEqual(["Start", "Dismiss"]);
});

test("an item with no pending request shows nothing", async () => {
  const { root, loaded } = mounted("other");
  await loaded;
  expect(calls.map((call) => call.url).sort()).toEqual([
    "/api/mcp-connections",
    "/api/mcp-connections/start-requests",
  ]);
  expect(root.hidden).toBe(true);
  expect(root.querySelector("[data-start-request-line]")).toBeNull();
  expect(root.querySelector("button")).toBeNull();
});

test("Start and Dismiss post the item and decision with the CSRF token, then reload", async () => {
  for (const [label, decision] of [
    ["Start", "approve"],
    ["Dismiss", "refuse"],
  ] as const) {
    calls = [];
    let reloaded = 0;
    const { root } = mounted("wi1", async () => {
      reloaded += 1;
    });
    await waitFor(() => root.querySelectorAll("button").length === 2);
    const button = [...root.querySelectorAll("button")].find((b) => b.textContent === label)!;
    button.click();
    await waitFor(() => reloaded === 1);
    const post = calls.find((call) => call.url === "/api/mcp-connections/start-requests/decide")!;
    const init = post.init!;
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      itemId: "wi1",
      connectionId: "g1",
      version: 0,
      requestedAt: "2026-12-21T10:00:00.000Z",
      decision,
    });
    expect((init.headers as Record<string, string>)["x-paws-csrf"]).toBe("csrf-token");
    root.remove();
  }
});

test("a refused decision shows the route's message and keeps the request", async () => {
  decideAnswer = {
    status: 403,
    body: { error: "Only the member who asked or an admin can decide this start." },
  };
  const { root } = mounted("wi1");
  await waitFor(() => root.querySelectorAll("button").length === 2);
  root.querySelector<HTMLButtonElement>('[data-decision="refuse"]')!.click();
  await waitFor(
    () =>
      root.querySelector('[role="status"]')?.textContent ===
      "Only the member who asked or an admin can decide this start.",
  );
  expect(root.querySelector("[data-start-request-line]")).not.toBeNull();
});
