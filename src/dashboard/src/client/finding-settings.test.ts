import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { FindingGroupsResponse } from "../finding-groups";
import type { FindingView } from "../findings";
import { createFindings } from "./findings";
import { matchRoute } from "./route";
import { SETTINGS_PAGES, renderSettingsPage } from "./settings-pages";
import { unmountReactRoots } from "./react-roots";

const ENGINE = "http://127.0.0.1:8787";
const GLOBALS = [
  "window",
  "document",
  "location",
  "history",
  "HTMLInputElement",
  "FormData",
  "Event",
] as const;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
let window: Window;
let requests: { method: string; path: string; body: unknown }[];
let groups: FindingGroupsResponse;
let findings: FindingView[];
let searches: string[];

beforeEach(() => {
  window = new Window({ url: `${ENGINE}/dashboard/findings` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  requests = [];
  findings = [];
  searches = [];
  groups = {
    groups: [],
    lastRun: {
      id: "run-1",
      startedAt: Date.UTC(2026, 10, 12, 6, 0),
      finishedAt: Date.UTC(2026, 10, 12, 6, 1),
      status: "completed",
      tokens: 10,
      groupCount: 0,
      error: null,
    },
    canRun: true,
    canChange: true,
    enabled: true,
  };
  globalThis.fetch = (async (url: URL | string, init: RequestInit = {}) => {
    const target = new URL(String(url));
    const body = init.body ? JSON.parse(String(init.body)) : null;
    requests.push({ method: init.method ?? "GET", path: target.pathname, body });
    if (target.pathname === "/api/settings/findings") {
      if (!body) return Response.json({ grouping: groups.enabled, groupingTime: "06:00" });
      if (body.groupingTime)
        return Response.json({ grouping: groups.enabled, groupingTime: body.groupingTime });
      groups = { ...groups, enabled: body.grouping };
      return Response.json({ grouping: body.grouping, groupingTime: "06:00" });
    }
    if (target.pathname === "/api/finding-groups") return Response.json(groups);
    searches.push(target.search);
    return Response.json({
      findings,
      total: findings.length,
      counts: { P0: 0, P1: findings.length, P2: 0, P3: 0 },
      repositories: ["acme/platform"],
      reviews: [],
    });
  }) as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

async function mount(page = createFindings()): Promise<HTMLElement> {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.appendChild(root as never);
  page.mount(root, ENGINE, "live");
  await settle();
  await settle();
  return root;
}

const grouping = (root: HTMLElement) =>
  root.querySelector<HTMLInputElement>('[name="finding-grouping"]')!;

const tally = (root: HTMLElement) =>
  root.querySelector(".wp-schedule .findings-tally")?.textContent;

test("the Findings page shows the grouping switch and saves through the settings API", async () => {
  const root = await mount();
  expect(tally(root)).toBe("Grouping daily at 06:00 UTC ·");
  const schedule = root.querySelector('[popover][id="findings-grouping"]')!;
  expect(root.querySelector('[popovertarget="findings-grouping"]')?.textContent).toBe("Change");
  expect(schedule.contains(grouping(root))).toBe(true);
  expect(root.textContent).toContain("Group similar findings once a day");
  expect(root.textContent).toContain("Last run 2026-11-12 06:00 UTC");
  expect(grouping(root).checked).toBe(true);
  expect(grouping(root).disabled).toBe(false);
  grouping(root).checked = false;
  grouping(root).dispatchEvent(new window.Event("change", { bubbles: true }) as never);
  await settle();
  await settle();
  expect(requests.find((r) => r.method === "POST")).toEqual({
    method: "POST",
    path: "/api/settings/findings",
    body: { grouping: false },
  });
  expect(grouping(root).checked).toBe(false);
  expect(tally(root)).toBe("Grouping off ·");
  expect(root.textContent).toContain("Daily grouping is off.");
});

test("a member sees the grouping state read-only", async () => {
  groups = { ...groups, canRun: false, canChange: false };
  const root = await mount();
  expect(tally(root)).toBe("Grouping daily · set by workspace admins");
  expect(root.querySelector('[name="finding-grouping"]')).toBeNull();
  expect(root.querySelector('[popovertarget="findings-grouping"]')).toBeNull();
});

test("Settings no longer lists Findings and its old path opens the Findings page", () => {
  expect(SETTINGS_PAGES.map((page) => page.id)).not.toContain("findings");
  expect(renderSettingsPage("agents")).not.toContain("/settings/findings");
  expect(matchRoute("/settings/findings")).toEqual({ view: "findings" });
});

test("grouping time loads and saves independently of the grouping switch", async () => {
  const root = await mount();
  const input = root.querySelector<HTMLInputElement>('[name="groupingTime"]')!;
  expect(input.value).toBe("06:00");
  input.value = "13:45";
  input.closest("form")!.dispatchEvent(new window.Event("submit", { bubbles: true }) as never);
  await settle();
  await settle();
  expect(requests.find((r) => r.method === "PUT")?.body).toEqual({ groupingTime: "13:45" });
  expect(root.textContent).toContain("Grouping time saved.");
});

test("members do not request the admin-only settings route", async () => {
  groups = { ...groups, canRun: false, canChange: false };
  const root = await mount();
  expect(root.querySelector('[name="groupingTime"]')).toBeNull();
  expect(requests.some((request) => request.path === "/api/settings/findings")).toBe(false);
});

function finding(id: number): FindingView {
  return {
    id,
    repository: "acme/platform",
    path: `src/file-${id}.ts`,
    lines: "1",
    severity: "P1",
    review: "independent-review",
    text: "Finding text",
    bugClass: "",
    why: "pre-existing",
    firstSeenAt: "2026-11-10T06:00:00.000Z",
    lastSeenAt: "2026-11-12T06:00:00.000Z",
    itemCount: 1,
    items: [],
    status: "open",
    statusBy: null,
    statusAt: null,
    statusReason: null,
    filedIssue: null,
  };
}

test("j and k move between findings, enter opens one and f goes to the filters", async () => {
  findings = [finding(1), finding(2)];
  const page = createFindings();
  const root = await mount(page);
  const selected = () => root.querySelector('[data-findings-open][data-selected="true"]')?.id;
  expect(page.key("Enter")).toBe(false);
  expect(page.key("j")).toBe(true);
  expect(selected()).toBe("finding-1");
  page.key("j");
  page.key("j");
  expect(selected()).toBe("finding-2");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("src/file-2.ts:1");
  expect(page.key("Enter")).toBe(false);
  (document.activeElement as HTMLElement).click();
  expect(root.querySelector('[data-finding-preview="finding-2"]')).not.toBeNull();
  (document.activeElement as HTMLElement).blur();
  expect(page.key("Enter")).toBe(true);
  expect(root.querySelector('[data-finding-preview="finding-2"]')).not.toBeNull();
  page.key("k");
  expect(selected()).toBe("finding-1");
  expect(page.key("f")).toBe(true);
  expect(document.activeElement?.textContent).toBe("Open");
  expect(page.key("x")).toBe(false);
});

test("New work uses the selected finding, repository and path", async () => {
  findings = [finding(1), finding(2)];
  const drafts: unknown[] = [];
  const page = createFindings({
    saved: [],
    reuse(fields) {
      drafts.push(fields);
    },
  });
  const root = await mount(page);
  root.querySelector<HTMLButtonElement>("#finding-2")!.click();
  root.querySelector<HTMLButtonElement>("[data-finding-work]")!.click();
  expect(drafts).toEqual([
    {
      title: "Finding text",
      repository: "acme/platform",
      brief: "src/file-2.ts:1\nFinding text",
      mode: "code",
      acceptanceCriteria: "",
    },
  ]);
});
test("a chosen filter goes into the address and the request", async () => {
  const root = await mount();
  root
    .querySelector<HTMLButtonElement>('[data-findings-pick="repository"][value="acme/platform"]')!
    .click();
  await settle();
  root.querySelector<HTMLButtonElement>('[data-findings-pick="status"][value="all"]')!.click();
  await settle();
  const path = root.querySelector<HTMLFormElement>("[data-findings-path]")!;
  path.querySelector<HTMLInputElement>('[name="path"]')!.value = "src/";
  path.dispatchEvent(new window.Event("submit", { bubbles: true }) as never);
  await settle();
  expect(searches.at(-1)).toBe("?repository=acme%2Fplatform&status=all&path=src%2F");
  expect(window.location.search).toBe(searches.at(-1)!);
  root.querySelector<HTMLButtonElement>('[data-findings-pick="repository"][value=""]')!.click();
  await settle();
  expect(searches.at(-1)).toBe("?status=all&path=src%2F");
});

test("following a finding from a group opens it among all findings", async () => {
  findings = [finding(1), finding(2)];
  groups = {
    ...groups,
    groups: [
      {
        id: "g1",
        workspaceId: "ws",
        repository: "acme/platform",
        teamId: "team",
        title: "One fix",
        summary: "Fix both",
        scope: "src",
        suggestedIssue: null,
        memberIds: [2],
        createdAt: 1,
        runId: "run-1",
        status: "open",
        statusReason: null,
        filedIssue: null,
        action: null,
        findings: [finding(2)],
      },
    ],
  };
  const root = await mount();
  root.querySelector<HTMLButtonElement>('[data-findings-mode="groups"]')!.click();
  root.querySelector<HTMLButtonElement>('[data-findings-open="group-g1"]')!.click();
  root.querySelector<HTMLAnchorElement>('[data-group-finding="2"]')!.click();
  await settle();
  await settle();
  expect(searches.at(-1)).toBe("?status=all");
  expect(root.querySelector('[data-finding-preview="finding-2"]')).not.toBeNull();
});
