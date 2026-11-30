import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window, type HTMLButtonElement } from "happy-dom";
import { clearSettingsLoads, settingsPageShown } from "./settings-loads";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";
import { initializeWorkspaceAudit } from "./workspace-audit";

const globals = ["window", "document", "Element", "HTMLElement", "Event"] as const;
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
  clearSettingsLoads();
  for (const key of globals) (globalThis as Record<string, unknown>)[key] = saved.get(key);
  void window.happyDOM.abort();
});

const rows = () =>
  [...window.document.querySelectorAll("[data-audit-table] tbody tr")].map((row) =>
    [...row.querySelectorAll("td")].map((cell) => cell.textContent),
  );

test("each audit row leads with the change, then person, exact time and subject", async () => {
  initializeWorkspaceAudit(window.document.body as unknown as HTMLElement);
  settingsPageShown("audit");
  await settleReactWork();
  const heading = window.document.querySelector("h2")!;
  expect(heading.textContent).toBe("Recent changes");
  expect(heading.parentElement!.querySelector('[data-audit="refresh"]')!.textContent).toBe(
    "Refresh history",
  );
  expect(
    [...window.document.querySelectorAll("[data-audit-table] th")].map((cell) => cell.textContent),
  ).toEqual(["Change", "Person", "Time", "Details"]);
  const date = new Date(at - 60_000);
  expect(rows()[0]).toEqual([
    "workspace member role changed",
    "Admin",
    date.toLocaleString(),
    "Person",
  ]);
  expect(rows()[1]![1]).toBe("u2");
  expect(window.document.querySelector("time")!.getAttribute("datetime")).toBe(date.toISOString());
  expect(requests).toEqual(["/api/workspaces/audit"]);
});

test("Load older changes appends after the entries and hides on the last page", async () => {
  initializeWorkspaceAudit(window.document.body as unknown as HTMLElement);
  settingsPageShown("audit");
  await settleReactWork();
  const older = window.document.querySelector<HTMLButtonElement>('[data-audit="older"]')!;
  expect(older.hidden).toBe(false);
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
  expect(older.hidden).toBe(true);
});
