import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createBriefSettings } from "./brief-settings";
import { unmountReactRoots } from "./react-roots";
import { renderSettingsPage, setSettingsAdmin } from "./settings-pages";

const ENGINE = "http://127.0.0.1:8787";
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
const realFetch = globalThis.fetch;
const saved = new Map<string, unknown>();
let window: Window;
let calls: { method: string; path: string; body: unknown }[];
let answer: (method: string, path: string) => Response;

const BRIEF = {
  template: null as string | null,
  defaultTemplate: "Built-in {{issue}}",
  placeholders: ["issue", "plan"],
};

beforeEach(() => {
  setSettingsAdmin(true);
  window = new Window({ url: `${ENGINE}/workspace/brief` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.body.innerHTML = `<div id="page-chrome"></div>${renderSettingsPage("brief")}`;
  calls = [];
  answer = () => Response.json(BRIEF);
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(url)).pathname;
    calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null });
    return answer(method, path);
  }) as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const find = <T extends HTMLElement = HTMLElement>(selector: string) =>
  window.document.querySelector(selector) as unknown as T | null;
const until = async (done: () => boolean) => {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 0));
};
const fire = (selector: string, type: string) =>
  find(selector)!.dispatchEvent(
    new window.Event(type, { bubbles: true, cancelable: true }) as never,
  );
const type = (selector: string, value: string) => {
  find<HTMLInputElement>(selector)!.value = value;
  fire(selector, "input");
};
const template = () => find<HTMLTextAreaElement>("#brief-template")!.value;
const feedback = () => find("#brief-feedback")!;

async function open() {
  createBriefSettings().mount(find("#brief-settings")!, ENGINE);
  await until(() => find("#brief-template") !== null);
  calls = [];
}

test("the save bar saves the template and names the result", async () => {
  await open();
  expect(find("#brief-save")!.getAttribute("form")).toBe("brief-settings-form");
  expect(find("#brief-settings")!.textContent).toContain("Built-in default");
  expect(find(".settings-placeholders")!.textContent).toBe("{{issue}} {{plan}}");
  type("#brief-template", "Ours {{issue}}");
  answer = () => Response.json({ ...BRIEF, template: "Ours {{issue}}" });
  fire("#brief-settings-form", "submit");
  await until(() => feedback().textContent === "Template saved.");
  expect(calls).toEqual([
    { method: "PUT", path: "/api/settings/brief", body: { template: "Ours {{issue}}" } },
  ]);
  expect(find("#brief-settings")!.textContent).toContain("Customized for this workspace");
  type("#brief-template", "Ours again");
  expect(feedback().textContent).toBe("1 unsaved change");
});

test("a refused save keeps the text and reports the error in the save bar", async () => {
  await open();
  type("#brief-template", "Broken {{nope}}");
  answer = () => Response.json({ error: "Unknown placeholder nope" }, { status: 400 });
  fire("#brief-settings-form", "submit");
  await until(() => feedback().querySelector('[role="alert"]') !== null);
  expect(feedback().textContent).toBe("Unknown placeholder nope");
  expect(template()).toBe("Broken {{nope}}");
});

test("Discard changes puts the saved template back without a request", async () => {
  await open();
  type("#brief-template", "Half written");
  fire("#brief-settings-form", "reset");
  expect(template()).toBe("Built-in {{issue}}");
  expect(calls).toEqual([]);
});

test("Reset to built-in clears the workspace template", async () => {
  answer = () => Response.json({ ...BRIEF, template: "Ours" });
  await open();
  answer = () => Response.json(BRIEF);
  fire('[data-brief="reset"]', "click");
  await until(() => feedback().textContent!.startsWith("Workspace template cleared"));
  expect(calls).toEqual([{ method: "PUT", path: "/api/settings/brief", body: { template: null } }]);
  expect(template()).toBe("Built-in {{issue}}");
  expect(find('[data-brief="reset"]')).toBeNull();
});

test("Preview renders the unsaved text for an issue and never saves it", async () => {
  await open();
  type("#brief-template", "Draft {{issue}}");
  type('[name="brief-identifier"]', "ACME-12");
  answer = () =>
    Response.json({
      total: 14,
      sections: [{ name: "Issue", characters: 14 }],
      text: "Draft ACME-12",
    });
  fire("#brief-preview-form", "submit");
  await until(() => find("#brief-preview-form pre") !== null);
  expect(calls).toEqual([
    {
      method: "POST",
      path: "/api/settings/brief/preview",
      body: { template: "Draft {{issue}}", identifier: "ACME-12" },
    },
  ]);
  expect(find("#brief-preview-form pre")!.textContent).toBe("Draft ACME-12");
  expect(find("#brief-preview-form")!.textContent).toContain("14 characters in total");
  expect(template()).toBe("Draft {{issue}}");

  answer = () => Response.json({ error: "No issue ACME-12" }, { status: 404 });
  fire("#brief-preview-form", "submit");
  await until(() => find('#brief-preview-form [role="alert"]') !== null);
  expect(find('#brief-preview-form [role="alert"]')!.textContent).toBe("No issue ACME-12");
  expect(feedback().textContent).toBe("1 unsaved change");
});

test("a failed load offers Try again and shows no save bar", async () => {
  answer = () => Response.json({ error: "Brief could not be read" }, { status: 503 });
  createBriefSettings().mount(find("#brief-settings")!, ENGINE);
  await until(() => find('#brief-settings [role="alert"]') !== null);
  expect(find('#brief-settings [role="alert"]')!.textContent).toBe("Brief could not be read");
  expect(find("#brief-save")).toBeNull();
  answer = () => Response.json(BRIEF);
  fire('[data-brief="reload"]', "click");
  await until(() => find("#brief-template") !== null);
  expect(find("#brief-save")).not.toBeNull();
});

test("a placeholder replaces the template selection without sending a request", async () => {
  await open();
  const field = find<HTMLTextAreaElement>("#brief-template")!;
  field.setSelectionRange(9, field.value.length);
  fire('[data-brief-placeholder="plan"]', "click");
  await Promise.resolve();
  expect(template()).toBe("Built-in {{plan}}");
  expect(feedback().textContent).toBe("1 unsaved change");
  expect(calls).toEqual([]);
});
