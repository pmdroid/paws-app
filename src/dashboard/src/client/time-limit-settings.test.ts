import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { renderSettingsPage, setSettingsAdmin } from "./settings-pages";
import {
  createTimeLimitSettings,
  renderTimeLimitSettings,
  timeLimitDraft,
  type TimeLimitSettings,
} from "./time-limit-settings";
import { unmountReactRoots } from "./react-roots";

const DEFAULTS: TimeLimitSettings = {
  configured: false,
  default: { implementationMinutes: 180, fixesMinutes: 0, closeoutMinutes: 0 },
};
const view = (data: TimeLimitSettings) => ({
  draft: timeLimitDraft(data),
  settings: data,
  busy: null,
  error: null,
  saved: false,
  fieldErrors: {},
});

test("Settings › Queue and limits holds the Time limits section", () => {
  expect(renderSettingsPage("limits")).toContain('id="time-limit-settings"');
});

test("the section shows the defaults and the not-counted state", () => {
  const html = renderTimeLimitSettings(view(DEFAULTS));
  expect(html).toContain("<h2>Time limits</h2>");
  expect(html).toContain('name="time-default-implementation" type="number"');
  expect(html).toContain('value="180"');
  for (const stage of ["fixes", "closeout"]) {
    const select = html
      .slice(html.indexOf(`name="time-default-${stage}-mode"`))
      .split("</select>")[0]!;
    expect(select).toContain('<option value="off" selected>Not counted</option>');
    expect(html).not.toContain(`name="time-default-${stage}" `);
  }
  expect(html).toContain("Fix rounds");
  expect(
    html
      .match(/data-value>[^]*?<\/span><\/summary>/g)
      ?.map((value) => value.replace(/<[^>]+>|data-value>/g, "")),
  ).toEqual(["180 min · default", "Not counted · default", "Not counted · default"]);
  expect(html).not.toContain(
    '<details id="time-default-implementation-edit" class="border-t border-border" open',
  );
  expect(html).toContain("Paws asks a person whether to continue");
  expect(html).not.toContain("project");
  expect(html).not.toContain("Workspace default");
});

let window: Window;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
let requests: { url: string; init: RequestInit }[];
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  setSettingsAdmin(true);
  window = new Window({ url: "http://127.0.0.1:8787/settings/agents" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  requests = [];
  globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    requests.push({ url: String(url), init });
    const body = init.body ? JSON.parse(String(init.body)) : DEFAULTS;
    return Response.json(init.body ? { configured: true, ...body } : body);
  }) as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

function setValue(root: HTMLElement, name: string, value: string) {
  const field = root.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
  field.value = value;
  field.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
}

test("editing and saving calls the Settings API with the right values", async () => {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.appendChild(root as never);
  createTimeLimitSettings().mount(root, "http://127.0.0.1:8787");
  await settle();
  setValue(root, "time-default-implementation", "240");
  setValue(root, "time-default-closeout-mode", "limit");
  setValue(root, "time-default-closeout", "30");
  const form = () => root.querySelector("#time-limit-form")!;
  form().dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await settle();
  const put = requests.at(-1)!;
  expect(put.url).toBe("http://127.0.0.1:8787/api/settings/time-limits");
  expect(put.init.method).toBe("PUT");
  expect((put.init.headers as Record<string, string>)["x-paws-csrf"]).toBe("token-1");
  expect(JSON.parse(String(put.init.body))).toEqual({
    default: { implementationMinutes: 240, fixesMinutes: 0, closeoutMinutes: 30 },
  });
  expect(root.innerHTML).toContain("Saved");
});

test("configured limits read as values, and choosing minutes for a stage reveals only its input", async () => {
  globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    requests.push({ url: String(url), init });
    return Response.json({
      configured: true,
      default: { implementationMinutes: 120, fixesMinutes: 0, closeoutMinutes: 0 },
    });
  }) as typeof fetch;
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.appendChild(root as never);
  createTimeLimitSettings().mount(root, "http://127.0.0.1:8787");
  await settle();
  const values = () => [...root.querySelectorAll("[data-value]")].map((node) => node.textContent);
  expect(values()).toEqual(["120 min", "Not counted", "Not counted"]);
  root.querySelector<HTMLDetailsElement>("#time-default-fixes-edit")!.open = true;
  setValue(root, "time-default-fixes-mode", "limit");
  expect(root.querySelector<HTMLDetailsElement>("#time-default-fixes-edit")!.open).toBe(true);
  expect(root.querySelector('[name="time-default-fixes"]')).not.toBeNull();
  expect(root.querySelector('[name="time-default-closeout"]')).toBeNull();
  expect(values()).toEqual(["120 min", "Not counted", "Not counted"]);
});

test("invalid minutes show the error next to the field and save nothing", async () => {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  createTimeLimitSettings().mount(root, "http://127.0.0.1:8787");
  await settle();
  setValue(root, "time-default-implementation", "0");
  root
    .querySelector("#time-limit-form")!
    .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await settle();
  expect(requests.map((request) => request.init.method)).toEqual(["GET"]);
  const input = root.querySelector('[name="time-default-implementation"]')!;
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(root.querySelector("#time-default-implementation-error")!.textContent).toBe(
    "Enter whole minutes from 1 to 10080.",
  );
  expect(root.querySelector<HTMLDetailsElement>("#time-default-implementation-edit")!.open).toBe(
    true,
  );
});
