import { afterEach, beforeEach, expect, test } from "bun:test";
import { setWorkspaceReader } from "./workspace-identity";
import { Window } from "happy-dom";
import {
  initializeIssueViewPreference,
  readIssueViewMode,
  writeIssueViewMode,
} from "./issue-view-preference";
import { unmountReactRoots } from "./react-roots";
import { clearSettingsLoads, settingsPageShown } from "./settings-loads";
import { searchSettings, setSettingsAdmin } from "./settings-pages";

const ENGINE = "http://localhost:4317";
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
const globals = globalThis as Record<string, unknown>;
const saved = GLOBALS.map((name) => globals[name]);
const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let window: Window;

beforeEach(() => {
  window = new Window({ url: `${ENGINE}/dashboard/settings` });
  for (const name of GLOBALS)
    globals[name] = name === "window" ? window : (window as unknown as typeof globals)[name];
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: window.localStorage,
  });
  setSettingsAdmin(false);
});

afterEach(async () => {
  await unmountReactRoots();
  clearSettingsLoads();
  GLOBALS.forEach((name, index) => (globals[name] = saved[index]));
  if (storage) Object.defineProperty(globalThis, "localStorage", storage);
  else Reflect.deleteProperty(globalThis, "localStorage");
  setSettingsAdmin(true);
});

function openPersonalSettings(): HTMLSelectElement {
  window.document.body.innerHTML = "<main></main>";
  initializeIssueViewPreference(window.document.querySelector("main") as unknown as HTMLElement);
  settingsPageShown("account");
  const select = window.document.querySelector("#issue-view-mode") as unknown as HTMLSelectElement;
  return select;
}

function choose(select: HTMLSelectElement, value: "simple" | "detailed"): void {
  select.value = value;
  select.dispatchEvent(new window.Event("change") as unknown as Event);
}

test("members can find and change the issue detail view in personal Settings", () => {
  expect(searchSettings("issue detail view")).toEqual([
    { id: "account", name: "Your account", section: "Issue detail view" },
  ]);
  const select = openPersonalSettings();
  expect(select.labels?.[0]?.textContent).toBe("Issue detail view");
  expect(
    window.document.getElementById(select.getAttribute("aria-describedby")!)?.textContent,
  ).toContain("Saved in this browser only.");
  expect(select.closest("details")).toBeNull();
  expect(select.value).toBe("simple");

  choose(select, "detailed");
  expect(readIssueViewMode()).toBe("detailed");
  const reopened = openPersonalSettings();
  expect(reopened.value).toBe("detailed");

  choose(reopened, "simple");
  expect(readIssueViewMode()).toBe("simple");
  expect(openPersonalSettings().value).toBe("simple");
});

test("invalid or unavailable local storage does not block the issue page", () => {
  window.localStorage.setItem("paws.issueViewMode", "old-mode");
  expect(readIssueViewMode()).toBe("simple");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new Error("Storage blocked");
    },
  });
  expect(readIssueViewMode()).toBe("simple");
  const select = openPersonalSettings();
  choose(select, "detailed");
  expect(select.value).toBe("simple");
  expect(window.document.querySelector("#issue-view-mode-feedback")?.textContent).toContain(
    "could not save",
  );
});

test("the issue page's view toggle saves the choice so a reload keeps it", () => {
  expect(writeIssueViewMode("detailed")).toBe(true);
  expect(readIssueViewMode()).toBe("detailed");
  expect(window.localStorage.getItem("paws.issueViewMode")).toBe("detailed");
  writeIssueViewMode("simple");
  expect(readIssueViewMode()).toBe("simple");
});

test("coming back to Your account shows a choice made on the issue page", () => {
  const select = openPersonalSettings();
  settingsPageShown(null);
  writeIssueViewMode("detailed");
  settingsPageShown("account");
  expect(select.value).toBe("detailed");
});

test("standalone opens the detailed page until a viewer picks Simple", () => {
  setWorkspaceReader("workspace", true);
  try {
    expect(readIssueViewMode()).toBe("detailed");
    expect(writeIssueViewMode("simple")).toBe(true);
    expect(readIssueViewMode()).toBe("simple");
  } finally {
    setWorkspaceReader("");
  }
});
