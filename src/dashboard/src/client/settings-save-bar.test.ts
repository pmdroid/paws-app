import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { unmountReactRoots } from "./react-roots";
import { settingsFacts, settingsNumber, settingsTable, settingsUsage } from "./settings-markup";
import { dropStaleSaveBar, paintSaveBar } from "./settings-save-bar";
import { renderMarkup } from "./theme";

const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
const saved = new Map<string, unknown>();
let window: Window;
let submits: number;
let resets: number;

const chrome = () => window.document.querySelector("#page-chrome")!;
const press = (key: string, init: Record<string, unknown> = {}) => {
  const event = new window.KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  window.document.body.dispatchEvent(event);
  return event;
};

beforeEach(() => {
  window = new Window({ url: "http://localhost/dashboard/workspace/storage" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] = name === "window" ? window : window[name];
  }
  window.document.body.innerHTML =
    '<main><form id="storage-settings-form"><input name="bucket"></form></main><div id="page-chrome"></div>';
  submits = 0;
  resets = 0;
  const form = window.document.querySelector("form")!;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submits += 1;
  });
  form.addEventListener("reset", () => {
    resets += 1;
  });
});

afterEach(async () => {
  await unmountReactRoots();
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

test("the save bar and its keys submit and reset the page's form", () => {
  paintSaveBar("storage", { busy: null, saved: "Storage settings saved." });
  paintSaveBar("storage", { busy: null, saved: "Storage settings saved." });
  expect(chrome().querySelector("#storage-save")?.getAttribute("form")).toBe(
    "storage-settings-form",
  );
  expect(chrome().querySelector("[role=status]")?.textContent).toBe("Storage settings saved.");
  expect(press("s", { metaKey: true }).defaultPrevented).toBe(true);
  press("s", { ctrlKey: true });
  expect(submits).toBe(2);
  press("Escape");
  expect(resets).toBe(1);
  press("s");
  expect(submits).toBe(2);
});

test("a busy page or an open dialog ignores the keys", () => {
  paintSaveBar("storage", { busy: "Saving…" });
  press("s", { metaKey: true });
  press("Escape");
  paintSaveBar("storage", { busy: null, error: "Bucket is required." });
  expect(chrome().querySelector("[role=alert]")?.textContent).toBe("Bucket is required.");
  window.document.body.insertAdjacentHTML("beforeend", '<div role="dialog"></div>');
  press("s", { metaKey: true });
  press("Escape");
  expect([submits, resets]).toEqual([0, 0]);
});

test("the bar leaves with its form, and only its own page removes it", () => {
  paintSaveBar("storage", { busy: null });
  paintSaveBar("telemetry", null);
  dropStaleSaveBar();
  expect(chrome().querySelector("#storage-save")).not.toBeNull();
  window.document.querySelector("main")!.innerHTML = "";
  dropStaleSaveBar();
  expect(chrome().querySelector("button")).toBeNull();
  expect(press("s", { metaKey: true }).defaultPrevented).toBe(false);
});

test("settings markup escapes text and keeps cell HTML", () => {
  const root = window.document.querySelector("main")! as unknown as Element;
  renderMarkup(
    root,
    settingsTable({
      label: "VMs",
      columns: [
        { label: "Status", hidden: true },
        { label: "Issue <1>" },
        { label: "Since", end: true },
      ],
      rows: [
        { cells: ["ok", '<a href="/issues/PAS-1">PAS-1</a>', "40m"], attributes: 'data-vm="1"' },
      ],
      empty: "None.",
    }) +
      settingsFacts([["Name", "Ada"]]) +
      settingsNumber({
        id: "cap",
        name: "cap",
        value: 4,
        unit: "issues",
        hint: "Default 4",
        min: 1,
      }) +
      settingsUsage({
        label: "December 2026",
        value: "$128.40 of $500.00",
        used: 128.4,
        limit: 500,
      }),
  );
  expect(root.querySelectorAll("th")[1]?.textContent).toBe("Issue <1>");
  expect(root.querySelector('tr[data-vm="1"] a')?.textContent).toBe("PAS-1");
  expect(root.querySelector("td:last-child")?.className).toBe("settings-cell-end");
  expect(root.querySelector("dl dt")?.textContent).toBe("Name");
  expect(root.querySelector("input")?.getAttribute("aria-describedby")).toBe("cap-default");
  expect(root.querySelector("svg")?.getAttribute("aria-label")).toBe(
    "December 2026: $128.40 of $500.00",
  );
  expect(root.querySelector(".settings-usage-fill")?.getAttribute("width")).toBe("25.68");
  expect(settingsTable({ label: "VMs", columns: [], rows: [], empty: "No issue VMs." })).toContain(
    "No issue VMs.",
  );
});
