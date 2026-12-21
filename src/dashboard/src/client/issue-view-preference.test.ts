import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  mountIssueViewPreference,
  readIssueViewMode,
  writeIssueViewMode,
} from "./issue-view-preference";
import { render } from "./render";
import { parseRoute } from "./route";
import { searchSettings, setSettingsAdmin } from "./settings-pages";

const ENGINE = "http://localhost:4317";
const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let window: Window;

beforeEach(() => {
  window = new Window({ url: `${ENGINE}/dashboard/settings` });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: window.localStorage,
  });
  setSettingsAdmin(false);
});

afterEach(() => {
  if (storage) Object.defineProperty(globalThis, "localStorage", storage);
  else Reflect.deleteProperty(globalThis, "localStorage");
  setSettingsAdmin(true);
});

function openPersonalSettings(): HTMLSelectElement {
  const route = parseRoute("/settings");
  window.document.body.innerHTML = render({
    route,
    phase: "ready",
    engineUrl: ENGINE,
    error: null,
  }).content as string;
  const select = window.document.querySelector("#issue-view-mode") as unknown as HTMLSelectElement;
  mountIssueViewPreference(select);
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
