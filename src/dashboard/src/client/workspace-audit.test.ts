import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window, type HTMLButtonElement } from "happy-dom";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";
import { initializeWorkspaceAccess } from "./workspace";
import { createAuditSettings } from "./workspace-audit";

const globals = [
  "window",
  "document",
  "location",
  "sessionStorage",
  "Element",
  "HTMLElement",
  "Event",
] as const;
const saved = new Map<string, unknown>();
const originalFetch = globalThis.fetch;
let window: Window;
let requests: string[];
const at = Date.UTC(2026, 10, 29, 5, 30);
const entry = (id: number, actorName: string | null, actorId: string | null, subject: string) => ({
  ...{ id, actorId, actorName, action: "workspace.member.role_changed", subject },
  createdAt: at - id * 60_000,
});

beforeEach(() => {
  window = new Window({ url: "http://localhost/dashboard/workspace/audit" });
  for (const key of globals) {
    saved.set(key, (globalThis as Record<string, unknown>)[key]);
    (globalThis as Record<string, unknown>)[key] = key === "window" ? window : window[key];
  }
  requests = [];
  globalThis.fetch = (async (url: string) => {
    if (url === "/api/auth/session")
      return Response.json({ userId: "u1", role: "admin", workspaceId: "w", workspaces: [] });
    requests.push(url);
    return Response.json(
      url.includes("before=")
        ? { entries: [entry(3, null, null, "github-integration")], nextBefore: null }
        : {
            entries: [entry(1, "Admin", "u1", "Person"), entry(2, null, "u2", "workspace")],
            nextBefore: 2,
          },
    );
  }) as typeof fetch;
});
afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = originalFetch;
  for (const key of globals) (globalThis as Record<string, unknown>)[key] = saved.get(key);
  void window.happyDOM.abort();
});

const rows = () =>
  [...window.document.querySelectorAll("[data-audit-table] tbody tr")].map((row) =>
    [...row.querySelectorAll("td")].map((cell) => cell.textContent),
  );

async function open() {
  await initializeWorkspaceAccess(() => "audit");
  window.document.body.innerHTML =
    '<div id="settings-head-actions"></div><div id="audit-settings"></div>';
  createAuditSettings().mount(
    window.document.querySelector("#audit-settings") as unknown as HTMLElement,
  );
  await settleReactWork();
}

test("each audit row leads with the change, then person, exact time and subject", async () => {
  await open();
  expect(window.document.querySelector("#settings-head-actions button")!.textContent).toBe(
    "Refresh history",
  );
  expect(
    [...window.document.querySelectorAll("[data-audit-table] th")].map((cell) => cell.textContent),
  ).toEqual(["Change", "Person", "Time", "Details"]);
  const date = new Date(at - 60_000);
  expect(rows()[0]).toEqual([
    "workspace member role changed",
    "Admin",
    window.document.querySelector("time")!.textContent,
    "Person",
  ]);
  expect(window.document.querySelector("time")!.title).toBe(date.toLocaleString());
  expect(rows()[1]![1]).toBe("u2");
  expect(window.document.querySelector("time")!.getAttribute("datetime")).toBe(date.toISOString());
  expect(requests).toEqual(["/api/workspaces/audit"]);
});

test("Load older changes appends after the entries and hides on the last page", async () => {
  await open();
  const older = window.document.querySelector<HTMLButtonElement>('[data-audit="older"]')!;
  expect(
    window.document.querySelector("[data-audit-table]")!.nextElementSibling!.contains(older),
  ).toBe(true);
  older.click();
  await settleReactWork();
  expect(requests).toEqual(["/api/workspaces/audit", "/api/workspaces/audit?before=2"]);
  expect(rows().map((row) => [row[1], row[3]])).toEqual([
    ["Admin", "Person"],
    ["u2", "workspace"],
    ["Paws", "github-integration"],
  ]);
  expect(window.document.querySelector('[data-audit="older"]')).toBeNull();
});

test("a refused reader sees no changes, and Refresh history tries again", async () => {
  await open();
  const answer = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 403 })) as unknown as typeof fetch;
  const refresh = () =>
    window.document.querySelector<HTMLButtonElement>("#settings-head-actions button")!;
  refresh().click();
  await settleReactWork();
  expect(rows()).toEqual([]);
  expect(window.document.querySelector('[role="status"]')!.textContent).toContain(
    "Workspace administration is required.",
  );
  globalThis.fetch = answer;
  refresh().click();
  await settleReactWork();
  expect(rows()).toHaveLength(2);
});

test("searching loaded audit history filters the export and preserves pagination", async () => {
  await open();
  const field = window.document.querySelector("input")!;
  field.value = "PERSON";
  field.dispatchEvent(new window.Event("input", { bubbles: true }));
  expect(rows().map((row) => row[3])).toEqual(["Person"]);
  field.value = "unknown";
  field.dispatchEvent(new window.Event("input", { bubbles: true }));
  expect(rows()).toEqual([]);
  expect(window.document.querySelector<HTMLButtonElement>("#audit-export")!.disabled).toBe(true);
  expect(window.document.querySelector("#audit-older")).not.toBeNull();
  expect(requests).toEqual(["/api/workspaces/audit"]);
});
