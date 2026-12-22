import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createCloseoutSettings, type CloseoutSummaryEntry } from "./closeout-settings";
import { renderSettingsPage, setSettingsAdmin, WORKSPACE_PAGES } from "./settings-pages";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";

const ENGINE = "http://127.0.0.1:8787";
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
let window: Window;
let paths: string[];

async function until(ready: () => boolean) {
  for (let round = 0; round < 100 && !ready(); round++) await settleReactWork(1);
  expect(ready()).toBe(true);
}

const SUMMARY: CloseoutSummaryEntry[] = [
  {
    repository: "acme/web",
    commit: COMMIT,
    rerun: { conflict: { run: ["lint"], reviews: false }, ci: { run: "failed" } },
    checks: [
      { id: "lint", ci: "lint" },
      {
        id: "test",
        ci: "test*",
        select: {
          runner: "bun",
          always: ["test/a.test.ts"],
          full_on: ["bun.lock"],
          max_selected: 120,
        },
      },
    ],
  },
  {
    repository: "acme/api",
    commit: COMMIT,
    rerun: null,
    checks: [{ id: "test", since: ["bun", "test", "{since}"] }],
  },
  {
    repository: "acme/bad",
    commit: COMMIT,
    error: "/rerun/ci/run must be equal to one of the allowed values",
  },
];

beforeEach(() => {
  window = new Window({ url: `${ENGINE}/dashboard/workspace/closeout` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  paths = [];
  globalThis.fetch = (async (url: URL | string) => {
    paths.push(new URL(url).pathname);
    return Response.json({ repositories: SUMMARY });
  }) as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  setSettingsAdmin(false);
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
});

test("Closeout follows Repositories and only admins get its page", () => {
  const ids = WORKSPACE_PAGES.map((page) => page.id);
  expect(ids.indexOf("closeout")).toBe(ids.indexOf("repositories") + 1);
  setSettingsAdmin(false);
  expect(renderSettingsPage("closeout")).not.toContain("closeout-settings");
  setSettingsAdmin(true);
  expect(renderSettingsPage("closeout")).toContain('id="closeout-settings"');
});

const rowOf = (root: Element, label: string) =>
  [...root.querySelectorAll(".ds-setting")].find(
    (row) => row.querySelector("span")?.textContent === label,
  )!;
const controls = (root: Element, label: string) =>
  rowOf(root, label).querySelector(".ds-controls")!.textContent;
const cells = (root: Element) =>
  [...root.querySelectorAll("tbody tr")].map((row) =>
    [...row.querySelectorAll("td")].map((cell) => cell.textContent),
  );

async function mounted(repositories: CloseoutSummaryEntry[] = SUMMARY) {
  globalThis.fetch = (async (url: URL | string) => {
    paths.push(new URL(url).pathname);
    return Response.json({ repositories });
  }) as typeof fetch;
  setSettingsAdmin(true);
  document.body.innerHTML = renderSettingsPage("closeout");
  const root = document.querySelector<HTMLElement>("#closeout-settings")!;
  createCloseoutSettings().mount(root, ENGINE);
  await until(() => !root.textContent!.includes("Loading Closeout settings"));
  return root;
}

test("a repository's policy is a section of read-only rows", async () => {
  const root = await mounted();
  expect(paths).toEqual(["/api/settings/closeout-summary"]);
  expect(document.querySelector("#settings-head-actions")?.textContent).toBe("From the repository");

  const web = root.querySelector('[data-closeout-repo="acme/web"]')!;
  expect(web.querySelector("h2")?.textContent).toBe("acme/web");
  expect(controls(web, "Source")).toBe(".agents/closeout.yaml");
  expect(rowOf(web, "Source").querySelector(".ds-hint")?.textContent).toBe(
    "Commit 0123456 · open closeout.yaml on GitHub.",
  );
  expect(web.querySelector("a")?.getAttribute("href")).toBe(
    `https://github.com/acme/web/blob/${COMMIT}/.agents/closeout.yaml`,
  );
  expect(controls(web, "Re-run after a failed check")).toBe(
    "Only the check that failed on CI runs again.",
  );
  const conflict = controls(web, "Re-run after a conflict fix");
  expect(conflict).toContain("lint runs again.");
  expect(conflict).toContain("Kept from the accepted commit: test.");
  expect(conflict).toContain("Reviews are skipped when the fix is not high risk");
  expect(rowOf(web, "Checks").querySelector(".ds-hint")?.textContent).toBe(
    "Two checks. test runs a selected subset. CI runs the full suite.",
  );
  expect(cells(web)).toEqual([
    ["lint", "Always", "lint"],
    [
      "test",
      "Test file · max 120 · always test/a.test.tsFull suite when one of these changes: bun.lock",
      "test*",
    ],
  ]);
  expect(root.querySelector("details, .card, .tag, form, button")).toBeNull();
});

test("a policy without rerun rules shows one re-run row", async () => {
  const root = await mounted();
  const api = root.querySelector('[data-closeout-repo="acme/api"]')!;
  expect(
    [...api.querySelectorAll(".ds-setting > div:first-child > span")].map(
      (label) => label.textContent,
    ),
  ).toEqual(["Source", "Re-run after a failed check", "Checks"]);
  expect(controls(api, "Re-run after a failed check")).toBe("Every check runs again.");
  expect(rowOf(api, "Checks").querySelector(".ds-hint")?.textContent).toBe("One check.");
  expect(cells(api)).toEqual([["test", "Always", "—"]]);
});

test("each side of the rerun rules keeps its own default", async () => {
  const root = await mounted([
    {
      repository: "acme/ci",
      commit: COMMIT,
      rerun: { ci: { run: "failed" } },
      checks: [
        { id: "lint", ci: "lint" },
        { id: "test", ci: "test", since: ["bun", "test", "{since}"] },
      ],
    },
    {
      repository: "acme/conflict",
      commit: COMMIT,
      rerun: { conflict: { run: [], reviews: true } },
      checks: [],
    },
  ]);
  const ci = root.querySelector('[data-closeout-repo="acme/ci"]')!;
  expect(controls(ci, "Re-run after a failed check")).toBe(
    "Only the check that failed on CI runs again.For test, on what changed since the failed commit: bun test {since}",
  );
  expect(controls(ci, "Re-run after a conflict fix")).toBe("Every check runs again.");
  const conflict = root.querySelector('[data-closeout-repo="acme/conflict"]')!;
  expect(controls(conflict, "Re-run after a failed check")).toBe("Every check runs again.");
  expect(controls(conflict, "Re-run after a conflict fix")).toBe("No check runs again.");
  expect(controls(conflict, "Checks")).toBe("The policy has no command checks.");
});

test("a policy Paws can't use or hasn't read says why", async () => {
  const root = await mounted([
    SUMMARY[2]!,
    { repository: "acme/new", error: "Paws hasn't fetched this repository yet" },
  ]);
  const bad = root.querySelector('[data-closeout-error="acme/bad"]')!;
  expect(bad.querySelector('[role="status"]')?.textContent).toBe("The policy can't be used");
  expect(controls(bad, "Policy")).toContain("must be equal to one of the allowed values");
  expect(controls(bad, "Source")).toBe(".agents/closeout.yaml");
  expect(rowOf(bad, "Policy").textContent).toContain(
    "Paws applies the policy once it has read it.",
  );
  const unread = root.querySelector('[data-closeout-error="acme/new"]')!;
  expect(unread.querySelector('[role="status"]')?.textContent).toBe("Not read yet");
  expect(unread.querySelector("a")).toBeNull();
});

test("a workspace without repositories says so", async () => {
  expect((await mounted([])).textContent).toBe("No repositories are connected yet.");
});

test("a failed summary request offers its own retry", async () => {
  setSettingsAdmin(true);
  let calls = 0;
  globalThis.fetch = (async () =>
    ++calls === 1
      ? Response.json({ error: "Summary unavailable." }, { status: 503 })
      : Response.json({ repositories: SUMMARY })) as unknown as typeof fetch;
  const doc = window.document;
  doc.body.innerHTML = renderSettingsPage("closeout");
  const root = doc.querySelector("#closeout-settings") as unknown as HTMLElement;
  createCloseoutSettings().mount(root, ENGINE);
  await until(() => root.querySelector("[data-closeout-retry]") !== null);
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("Summary unavailable.");
  (root.querySelector("[data-closeout-retry]") as HTMLElement).click();
  await until(() => root.querySelectorAll("[data-closeout-repo]").length === 2);
  expect(calls).toBe(2);
});
