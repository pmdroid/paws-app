import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { fullStatusFixture, issueList, mergeQueueOf } from "../../test/fixtures";
import { setSettingsAdmin } from "./settings-pages";
import { settleReactWork } from "./settle-react";

beforeEach(() => setSettingsAdmin(true));

const saved = new Map<string, unknown>();

afterEach(async () => {
  await settleReactWork();
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (const [key, value] of saved) Reflect.set(globalThis, key, value);
  saved.clear();
});

function installWindow(): Window {
  const window = new Window({ url: "http://localhost/dashboard" });
  for (const key of [...Object.getOwnPropertyNames(window), "window", "IS_REACT_ACT_ENVIRONMENT"]) {
    if (["undefined", "globalThis", "Infinity", "NaN", "console"].includes(key)) continue;
    if (!saved.has(key)) saved.set(key, Reflect.get(globalThis, key));
    const value = key === "IS_REACT_ACT_ENVIRONMENT" ? true : Reflect.get(window, key);
    Reflect.set(
      globalThis,
      key,
      typeof value === "function" && /^[a-z]/.test(key) ? value.bind(window) : value,
    );
  }
  return window;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

function fakeFetch(full = fullStatusFixture()): string[] {
  const bodies: Record<string, unknown> = {
    "/api/issues": issueList(full),
    "/api/merge-queue": mergeQueueOf(full),
  };
  const requests: string[] = [];
  Reflect.set(globalThis, "fetch", async (path: string) => {
    requests.push(path);
    return { ok: true, json: async () => JSON.parse(JSON.stringify(bodies[path])) };
  });
  return requests;
}

async function mountPalette(window: Window, path = "/") {
  const container = window.document.createElement("div");
  const content = window.document.createElement("main");
  content.id = "content";
  content.tabIndex = -1;
  window.document.body.append(container, content);
  const root = createRoot(container as unknown as HTMLElement);
  const paths: string[] = [];
  const { CommandPalette } = await import("./command-palette");
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <CommandPalette onNavigate={(to) => paths.push(to)} />
      </MemoryRouter>,
    ),
  );
  const type = async (value: string) => {
    const field = window.document.querySelector('input[role="combobox"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
      setter.call(field, value);
      field.dispatchEvent(new window.KeyboardEvent("keyup", { bubbles: true }) as never);
      await settle();
    });
  };
  const press = async (target: unknown, key: string, ctrlKey = false) => {
    const event = new window.KeyboardEvent("keydown", {
      key,
      ctrlKey,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      (target as EventTarget).dispatchEvent(event as unknown as Event);
      await settle();
    });
    return event;
  };
  return { container, content, root, paths, press, type };
}

const dialogOf = (window: Window) => window.document.querySelector('[role="dialog"]');
const rowsOf = (window: Window) =>
  [...window.document.querySelectorAll('.palette-group, [role="option"]')].map((row) =>
    row.getAttribute("role") === "option" ? row.textContent : `[${row.textContent}]`,
  );

test("a page name matches its item and a typed issue id comes first", async () => {
  installWindow();
  const { paletteItems } = await import("./command-palette");
  expect(paletteItems("merge queue").map((item) => [item.group, item.title, item.path])).toEqual([
    ["Pages", "Merge queue", "/merge-queue"],
  ]);
  const [first] = paletteItems("web-412");
  expect(first).toMatchObject({
    group: "Issues",
    title: "Open issue",
    path: "/issues/web-412",
    issue: "web-412",
  });
  expect(paletteItems("").some((item) => item.issue)).toBe(false);
});

test("settings pages open in Settings and workspace pages in Workspace, for admins only", async () => {
  installWindow();
  const { paletteItems } = await import("./command-palette");
  const pages = () =>
    paletteItems("")
      .filter((item) => /^(Settings|Workspace) · /.test(item.title))
      .map((item) => [item.title, item.path]);
  expect(pages()).toContainEqual(["Settings · Your account", "/settings/account"]);
  expect(pages()).toContainEqual(["Settings · Agent accounts", "/settings/agent-accounts"]);
  expect(pages()).toContainEqual(["Workspace · Merging", "/workspace/merging"]);
  expect(pages()).toContainEqual(["Workspace · Issue VMs", "/workspace/issue-vms"]);
  for (const [title, path] of pages())
    expect(path!.startsWith(title!.startsWith("Workspace") ? "/workspace/" : "/settings/")).toBe(
      true,
    );
  setSettingsAdmin(false);
  expect(pages()).toEqual([
    ["Settings · Your account", "/settings/account"],
    ["Settings · Agent accounts", "/settings/agent-accounts"],
  ]);
  expect(pages().map(([title]) => title)).not.toContain("Workspace · Overview");
  expect(pages().map(([title]) => title)).not.toContain("Settings · Overview");
  setSettingsAdmin(true);
  const overview = pages().filter(([title]) => title!.endsWith("· Overview"));
  expect(overview).toEqual([["Workspace · Overview", "/workspace/overview"]]);
  setSettingsAdmin(false);
});

test("Ctrl K opens the palette, Down then Enter opens the second item and Escape closes", async () => {
  const window = installWindow();
  const requests = fakeFetch();
  const { paletteItems } = await import("./command-palette");
  const { container, content, root, paths, press } = await mountPalette(window);
  expect(requests).toEqual([]);
  const trigger = container.querySelector("button")!;
  expect(trigger.textContent).toContain("Ctrl K");

  const dialog = () => window.document.querySelector('[role="dialog"]');
  const combobox = () =>
    window.document.querySelector('input[role="combobox"]') as unknown as HTMLInputElement;

  expect((await press(window, "k", true)).defaultPrevented).toBe(true);
  const title = dialog()?.getAttribute("aria-labelledby");
  expect(title ? window.document.getElementById(title)?.textContent : null).toBe("Jump to");
  const input = combobox();
  expect(input.getAttribute("placeholder")).toBe(
    "Search pages, settings, issues and pull requests…",
  );
  expect(requests).toEqual(["/api/issues", "/api/merge-queue"]);
  const options = window.document.querySelectorAll('[role="option"]');
  expect(input.getAttribute("aria-activedescendant")).toBe(options[0]!.id);

  const scrolled: string[] = [];
  for (const option of options)
    Reflect.set(option, "scrollIntoView", () => scrolled.push(option.id));
  await press(input, "ArrowDown");
  expect(input.getAttribute("aria-activedescendant")).toBe(options[1]!.id);
  expect(scrolled).toEqual([options[1]!.id]);
  await press(input, "Enter");
  expect(paths).toEqual([paletteItems("")[1]!.path]);
  expect(dialog()).toBeNull();
  expect(window.document.activeElement).toBe(content);

  await act(async () => {
    trigger.click();
    await settle();
  });
  expect(dialog()).not.toBeNull();
  await press(combobox(), "Escape");
  expect(dialog()).toBeNull();
  expect(window.document.activeElement).toBe(trigger);

  const field = window.document.createElement("input");
  window.document.body.append(field);
  field.focus();
  await press(field, "k", true);
  expect(dialog()).not.toBeNull();
  await press(combobox(), "Escape");
  expect(dialog()).toBeNull();
  expect(paths).toHaveLength(1);
  expect(window.document.activeElement).toBe(trigger);
  await act(async () => root.unmount());
});

test("a query shows grouped settings, issue and pull request rows, and arrows then Enter open the chosen one", async () => {
  const window = installWindow();
  const requests = fakeFetch();
  const { root, paths, press, type } = await mountPalette(window);
  await press(window, "k", true);
  const input = window.document.querySelector('input[role="combobox"]')!;
  const rows = () => rowsOf(window);

  await type("audit");
  expect(rows()).toEqual([
    "[Settings]",
    "Workspace · Audit historySetting",
    "[Issues]",
    "ENG-104Admin export UIQueued",
    "ENG-103Signed URL deliveryAwaiting input",
    "ENG-101Export job workerIn merge queue",
    "ENG-100Retention policy enforcement jobAwaiting input",
    "ENG-99Audit event schema v2Merged",
    "[Pull requests]",
    "#474Audit event schema v2acme/platform",
  ]);
  expect(
    [...window.document.querySelectorAll('[role="option"] b')].map((match) => match.textContent),
  ).toEqual(["Audit", "Audit", "Audit"]);
  await type("schema");
  expect(rows()).toEqual([
    "[Issues]",
    "ENG-99Audit event schema v2Merged",
    "[Pull requests]",
    "#474Audit event schema v2acme/platform",
  ]);
  await type("acme/platform");
  expect(rows()).toEqual([
    "[Pull requests]",
    "#479Export job workeracme/platform",
    "#474Audit event schema v2acme/platform",
  ]);
  await type("#479");
  expect(rows()).toEqual(["[Pull requests]", "#479Export job workeracme/platform"]);
  await type("needs attention");
  expect(rows()).toEqual([
    "[Issues]",
    "ENG-103Signed URL deliveryAwaiting input",
    "ENG-100Retention policy enforcement jobAwaiting input",
  ]);
  await type("merge order");
  expect(rows()).toEqual(["[Settings]", "Workspace · Merging · Merge orderSetting"]);

  await type("audit");
  for (const key of ["ArrowDown", "ArrowDown", "ArrowUp", "ArrowUp", "ArrowUp"])
    await press(input, key);
  await press(input, "Enter");
  expect(paths).toEqual(["/issues/ENG-99"]);

  await press(window, "k", true);
  await type("zzz no match");
  expect(rows()).toEqual([]);
  expect(window.document.querySelector('[role="dialog"] [role="status"]')?.textContent).toBe(
    "No pages, settings, issues or pull requests match.",
  );
  expect(window.document.querySelector('[role="dialog"] .ds-keyboard-footer')).toBeNull();
  expect(requests).toEqual(["/api/issues", "/api/merge-queue", "/api/issues", "/api/merge-queue"]);
  await act(async () => root.unmount());
});

test("j and k move from the list, type in the field, and / returns to the field", async () => {
  const window = installWindow();
  fakeFetch();
  const { root, press } = await mountPalette(window);
  await press(window, "k", true);
  const input = window.document.querySelector('input[role="combobox"]')!;
  const list = window.document.querySelector('[role="listbox"]') as unknown as HTMLElement;
  const selected = () =>
    [...window.document.querySelectorAll('[role="option"]')].findIndex(
      (row) => row.getAttribute("aria-selected") === "true",
    );
  expect((await press(input, "j")).defaultPrevented).toBe(false);
  expect(selected()).toBe(0);
  list.focus();
  await press(list, "j");
  await press(list, "j");
  await press(list, "k");
  expect(selected()).toBe(1);
  await press(list, "/");
  expect(window.document.activeElement === input).toBe(true);
  await act(async () => root.unmount());
});

test("/ opens the palette unless the page has its own filter or a field has the focus", async () => {
  const window = installWindow();
  fakeFetch();
  const overview = await mountPalette(window);
  const field = window.document.createElement("textarea");
  window.document.body.append(field);
  await overview.press(field, "/");
  expect(dialogOf(window)).toBeNull();
  const label = window.document.createElement("label");
  label.className = "ds-filter-field";
  const filter = window.document.createElement("input");
  label.append(filter);
  window.document.body.append(label);
  await overview.press(window.document.body, "/");
  expect(dialogOf(window)).toBeNull();
  filter.disabled = true;
  expect((await overview.press(window.document.body, "/")).defaultPrevented).toBe(true);
  expect(dialogOf(window)).not.toBeNull();
  await act(async () => overview.root.unmount());

  const settings = await mountPalette(window, "/workspace/merging");
  await settings.press(window.document.body, "/");
  expect(dialogOf(window)).toBeNull();
  await act(async () => settings.root.unmount());
});

test("issues opened before are listed first, without the one on the page or any that is gone", async () => {
  const window = installWindow();
  fakeFetch();
  window.localStorage.setItem("paws.recentIssues", JSON.stringify(["ENG-103", "ENG-1", "ENG-99"]));
  const { root, press, type } = await mountPalette(window, "/issues/ENG-101");
  expect(JSON.parse(window.localStorage.getItem("paws.recentIssues")!)).toEqual([
    "ENG-101",
    "ENG-103",
    "ENG-1",
    "ENG-99",
  ]);
  await press(window, "k", true);
  expect(rowsOf(window).slice(0, 5)).toEqual([
    "[Recent]",
    "ENG-103Signed URL deliveryAwaiting input",
    "ENG-99Audit event schema v2Merged",
    "[Pages]",
    "Overviewg o",
  ]);
  await type("schema");
  expect(rowsOf(window)).not.toContain("[Recent]");
  await act(async () => root.unmount());
});

test("Ctrl Enter opens the Linear session of an issue that has one, and Paws for the rest", async () => {
  const window = installWindow();
  const full = fullStatusFixture();
  full.items.find((item) => item.id === "ENG-99")!.session = {
    id: "session-99",
    url: "https://linear.app/issue/ENG-99",
    shared: [],
  };
  fakeFetch(full);
  const opened: unknown[] = [];
  Reflect.set(globalThis.window, "open", (href: string) => opened.push(href));
  const { root, paths, press, type } = await mountPalette(window);
  const keys = () => window.document.querySelector('[role="dialog"] footer')!.textContent;
  const input = () => window.document.querySelector('input[role="combobox"]');
  await press(window, "k", true);
  await type("ENG-99");
  expect(keys()).toContain("open in Linear");
  await press(input(), "Enter", true);
  expect(opened).toEqual(["https://linear.app/issue/ENG-99"]);
  expect(paths).toEqual([]);
  expect(dialogOf(window)).toBeNull();

  await press(window, "k", true);
  await type("ENG-100");
  expect(keys()).not.toContain("Linear");
  await press(input(), "Enter", true);
  expect(paths).toEqual(["/issues/ENG-100"]);
  expect(opened).toHaveLength(1);
  await act(async () => root.unmount());
});

test("New work and Sign out appear when the page offers them and run after the palette closes", async () => {
  const window = installWindow();
  fakeFetch();
  const { root, paths, press, type } = await mountPalette(window);
  const input = () => window.document.querySelector('input[role="combobox"]');
  await press(window, "k", true);
  expect(rowsOf(window)).not.toContain("[Actions]");
  await press(input(), "Escape");

  const page = window.document.createElement("div");
  page.innerHTML =
    '<section id="new-work"><details><summary>New work</summary><input name="title"></details></section><button id="workspace-signout">Sign out</button>';
  window.document.body.append(page);
  let signedOut = 0;
  page.querySelector("button")!.addEventListener("click", () => signedOut++);
  await press(window, "k", true);
  await type("new work");
  expect(rowsOf(window)).toEqual(["[Actions]", "New work"]);
  await press(input(), "Enter");
  expect(paths).toEqual(["/issues"]);
  expect(page.querySelector("details")!.hasAttribute("open")).toBe(true);
  expect(window.document.activeElement === page.querySelector("input")).toBe(true);

  await press(window, "k", true);
  await type("sign out");
  expect(signedOut).toBe(0);
  expect(rowsOf(window)[1]).toBe("Sign out");
  await press(input(), "Enter");
  expect(signedOut).toBe(1);
  await act(async () => root.unmount());
});
