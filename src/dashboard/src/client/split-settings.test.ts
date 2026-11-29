import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { setSettingsAdmin } from "./settings-pages";
import { createSplitSettings, renderSplitSettings } from "./split-settings";
import { settleReactWork } from "./settle-react";

const data = { enabled: true, maxSubIssues: 2, approvalsBeforeAuto: 3, approvedSplits: 1 };
const view = { data, busy: null, error: null, saved: false };

const parse = (html: string) => {
  const doc = new Window().document;
  doc.body.innerHTML = html;
  return doc;
};

test("an admin edits the toggle and both ranges and sees the trust ramp", () => {
  const doc = parse(renderSplitSettings(view, true));
  expect(doc.querySelectorAll("input:disabled").length).toBe(0);
  expect(doc.querySelector("#split-max-sub-issues-help")?.textContent).toBe("From 1 to 5.");
  expect(doc.querySelector("#split-approvals-help")?.textContent).toBe(
    "From 0 to 10. At 0, splits are automatic as soon as splitting is on.",
  );
  expect(doc.querySelector("#split-progress")?.textContent).toBe(
    "1 approved split so far; splits are automatic after 3.",
  );
  expect(doc.querySelector("h2, h3")).toBeNull();
  const group = doc.querySelector(".settings-controls")!;
  expect(group.querySelectorAll('input[type="number"]').length).toBe(2);
  expect(group.nextElementSibling?.querySelector('button[type="submit"]')).not.toBeNull();
});

test("the next split's approval follows the toggle and the approvals against the threshold", () => {
  const next = (change: Partial<typeof data>) =>
    parse(renderSplitSettings({ ...view, data: { ...data, ...change } }, false)).querySelector(
      "#split-next strong",
    )?.textContent;
  expect(next({})).toBe("The next split needs a person's approval.");
  expect(next({ approvedSplits: 3 })).toBe("The next split runs without approval.");
  expect(next({ approvalsBeforeAuto: 0, approvedSplits: 0 })).toBe(
    "The next split runs without approval.",
  );
  expect(next({ enabled: false, approvedSplits: 3 })).toBe("Splitting is off.");
});

test("a member sees the values read-only and the route's error shows", () => {
  const doc = parse(
    renderSplitSettings(
      { ...view, error: "splits.maxSubIssues must be a whole number from 1 to 5" },
      false,
    ),
  );
  expect(doc.querySelectorAll("input:disabled").length).toBe(3);
  expect(doc.querySelector('button[type="submit"]')).toBeNull();
  expect(doc.querySelector('[role="alert"]')?.textContent).toBe(
    "splits.maxSubIssues must be a whole number from 1 to 5",
  );
});

let window: Window;
const realFetch = globalThis.fetch;
const saved = new Map<string, unknown>();
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
let bodies: unknown[];

beforeEach(() => {
  setSettingsAdmin(true);
  window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/splits" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  bodies = [];
  let stored = { enabled: true, maxSubIssues: 4, approvalsBeforeAuto: 5 };
  globalThis.fetch = (async (_url: URL | string, init: RequestInit) => {
    if (init.body) {
      stored = JSON.parse(String(init.body));
      bodies.push(stored);
    }
    return Response.json({ ...stored, approvedSplits: 1 });
  }) as typeof fetch;
});

afterEach(async () => {
  await settleReactWork();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  setSettingsAdmin(false);
  await window.happyDOM.close();
});

async function until(ready: () => boolean) {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 0));
}

test("turning splitting off and back on keeps both numbers", async () => {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  createSplitSettings().mount(root, "http://127.0.0.1:8787");
  await until(() => root.querySelector("#split-settings-form") !== null);
  const toggle = async (on: boolean) => {
    root.querySelector<HTMLInputElement>('[name="enabled"]')!.checked = on;
    root
      .querySelector("#split-settings-form")!
      .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
    await until(() => root.textContent?.includes("Saved") ?? false);
  };
  await toggle(false);
  expect(root.querySelector("#split-next strong")?.textContent).toBe("Splitting is off.");
  await toggle(true);
  expect(bodies).toEqual([
    { enabled: false, maxSubIssues: 4, approvalsBeforeAuto: 5 },
    { enabled: true, maxSubIssues: 4, approvalsBeforeAuto: 5 },
  ]);
  expect(root.querySelector<HTMLInputElement>("#split-max-sub-issues")!.value).toBe("4");
  expect(root.querySelector<HTMLInputElement>("#split-approvals")!.value).toBe("5");
  expect(root.querySelector("#split-next strong")?.textContent).toBe(
    "The next split needs a person's approval.",
  );
});
