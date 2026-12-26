import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { AgentSettings } from "../agent-settings";
import { createLimitSettings, type TimeLimitSettings } from "./limit-settings";
import { SETTINGS_PAGES, renderSettingsPage, setSettingsAdmin } from "./settings-pages";
import { unmountReactRoots } from "./react-roots";

const ENGINE = "http://127.0.0.1:8787";
const AGENTS = "/api/settings/agents";
const TIME = "/api/settings/time-limits";
const STORED: AgentSettings = {
  defaults: {
    implementer: { agent: "claude", model: null },
    reviewer: { agent: "codex", model: "gpt-5.4" },
  },
  merge: { ciFixAttempts: 3 },
  queue: { startTimeoutHours: 24, maxRunningPerOwner: null },
  revision: "r1",
};
const TIME_STORED: TimeLimitSettings = {
  configured: true,
  default: { implementationMinutes: 240 },
  unset: { implementationMinutes: 180 },
};

let window: Window;
const realFetch = globalThis.fetch;
const saved = new Map<string, unknown>();
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
let requests: { method: string; path: string; init: RequestInit }[];
let answers: Record<string, () => Response>;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const settled = async () => {
  for (let turn = 0; turn < 6; turn++) await settle();
};

beforeEach(() => {
  setSettingsAdmin(true);
  window = new Window({ url: `${ENGINE}/dashboard/workspace/limits` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  window.document.body.innerHTML = `${renderSettingsPage("limits")}<div id="page-chrome"></div>`;
  requests = [];
  answers = {};
  globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const method = init.method ?? "GET";
    requests.push({ method, path, init });
    const answer = answers[`${method} ${path}`];
    if (answer) return answer();
    const body = init.body ? JSON.parse(String(init.body)) : {};
    return Response.json({ ...(path === AGENTS ? STORED : TIME_STORED), ...body });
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
const field = (id: string) => find<HTMLInputElement>(`#${id}`)!;
const text = (selector: string) => find(selector)?.textContent ?? null;
const calls = () => requests.map(({ method, path }) => `${method} ${path}`);
const bodyOf = (call: string) =>
  JSON.parse(
    String(requests.findLast(({ method, path }) => `${method} ${path}` === call)!.init.body),
  );

async function mounted(onQueueSaved?: () => void) {
  const page = createLimitSettings(onQueueSaved);
  page.mount(find("#limit-settings"), ENGINE);
  await settled();
  requests.length = 0;
  return page;
}

function fire(target: HTMLElement, name: string) {
  target.dispatchEvent(
    new window.Event(name, { bubbles: true, cancelable: true }) as unknown as Event,
  );
}

function enter(id: string, value: string) {
  field(id).value = value;
  fire(field(id), "input");
}

async function send(event: "submit" | "reset") {
  fire(find("#limits-settings-form")!, event);
  await settled();
}

test("Queue and limits follows Storage and has one form with a Queue and a Time limits section", async () => {
  const ids = SETTINGS_PAGES.map((page) => page.id);
  expect(ids.indexOf("limits")).toBe(ids.indexOf("storage") + 1);
  await mounted();
  expect(window.document.querySelectorAll("form")).toHaveLength(1);
  expect(text("#time-default-implementation-hint")).toContain(
    "Closeout, including verify stages, and fix rounds run outside this limit.",
  );
  expect([...window.document.querySelectorAll("h2")].map((title) => title.textContent)).toEqual([
    "Queue",
    "Time limits",
  ]);
  expect(
    [...window.document.querySelectorAll(".ds-setting label[for]")].map((label) => [
      label.textContent,
      label.getAttribute("for"),
    ]),
  ).toEqual([
    ["Start timeout", "queue-start-timeout"],
    ["Running at once per person or project", "queue-owner-cap"],
    ["Implementation", "time-default-implementation"],
  ]);
});

test("each field shows the saved value with its unit beside it and the default beneath", async () => {
  await mounted();
  const row = (id: string) => [
    field(id).value,
    field(id).nextElementSibling!.textContent,
    text(`#${id}-default`),
  ];
  expect(row("queue-start-timeout")).toEqual(["24", "hours", "Default 24 hours"]);
  expect(row("queue-owner-cap")).toEqual(["", "issues", "Default no limit (empty)"]);
  expect(row("time-default-implementation")).toEqual(["240", "min", "Default 180"]);
  expect(field("queue-start-timeout").getAttribute("aria-describedby")).toBe(
    "queue-start-timeout-hint queue-start-timeout-default",
  );
  expect(find("#limit-settings")!.textContent).toContain("ask a person whether to continue");
});

test("one Save stores a changed queue and time limit, with freshly read agent profiles", async () => {
  let queueSaves = 0;
  await mounted(() => queueSaves++);
  enter("queue-start-timeout", "6");
  enter("queue-owner-cap", "2");
  enter("time-default-implementation", "90");
  await send("submit");
  expect(calls()).toEqual([`GET ${AGENTS}`, `PUT ${AGENTS}`, `PUT ${TIME}`]);
  const { merge: _merge, ...agents } = STORED;
  expect(bodyOf(`PUT ${AGENTS}`)).toEqual({
    ...agents,
    queue: { startTimeoutHours: 6, maxRunningPerOwner: 2 },
  });
  expect(bodyOf(`PUT ${TIME}`)).toEqual({ default: { implementationMinutes: 90 } });
  for (const { init } of requests.filter(({ method }) => method === "PUT"))
    expect((init.headers as Record<string, string>)["x-paws-csrf"]).toBe("token-1");
  expect(queueSaves).toBe(1);
  expect(text("#limits-feedback")).toBe("Queue and limits saved.");
  expect(field("queue-start-timeout").value).toBe("6");
});

test("Save sends only the part that changed", async () => {
  await mounted();
  await send("submit");
  expect(calls()).toEqual([]);
  expect(text("#limits-feedback")).toBe("Nothing to save.");
  enter("time-default-implementation", "90");
  expect(text("#limits-feedback")).toBe("1 unsaved change");
  await send("submit");
  expect(calls()).toEqual([`PUT ${TIME}`]);
  requests.length = 0;
  enter("queue-owner-cap", "4");
  await send("submit");
  expect(calls()).toEqual([`GET ${AGENTS}`, `PUT ${AGENTS}`]);
});

test("when one part fails, the save bar says which was saved, and Save retries only the other", async () => {
  await mounted();
  answers[`PUT ${AGENTS}`] = () =>
    Response.json({ error: "Agent settings could not be saved" }, { status: 503 });
  enter("queue-start-timeout", "6");
  enter("time-default-implementation", "90");
  await send("submit");
  expect(find("#limits-feedback")!.querySelector('[role="alert"]')!.textContent).toBe(
    "Time limits were saved. Queue settings were not saved: Agent settings could not be saved",
  );
  expect(field("queue-start-timeout").value).toBe("6");
  answers = {};
  requests.length = 0;
  await send("submit");
  expect(calls()).toEqual([`GET ${AGENTS}`, `PUT ${AGENTS}`]);
  expect(text("#limits-feedback")).toBe("Queue and limits saved.");
});

test("an edit made while a save runs stays in its field and can be saved next", async () => {
  await mounted();
  enter("time-default-implementation", "90");
  fire(find("#limits-settings-form")!, "submit");
  expect(field("limits-save").disabled).toBe(true);
  enter("queue-owner-cap", "3");
  await settled();
  expect(field("queue-owner-cap").value).toBe("3");
  requests.length = 0;
  await send("submit");
  expect(bodyOf(`PUT ${AGENTS}`).queue.maxRunningPerOwner).toBe(3);
});

test("a value out of range is marked under its field and nothing is saved", async () => {
  await mounted();
  for (const [id, wrong, right, problem] of [
    ["queue-start-timeout", ["", "0", "721", "1.5"], "6", "Enter a whole number of hours"],
    ["queue-owner-cap", ["0", "1001", "2.5"], "", "Enter a whole number from 1 to 1000"],
    ["time-default-implementation", ["", "0", "10081"], "90", "Enter whole minutes from 1"],
  ] as const) {
    for (const value of wrong) {
      enter(id, value);
      expect(text(`#${id}-error`)).toContain(problem);
      expect(find(`#${id}-error`)!.hidden).toBe(false);
      expect(field(id).getAttribute("aria-invalid")).toBe("true");
      expect(field(id).getAttribute("aria-describedby")).toContain(`${id}-error`);
      await send("submit");
      expect(text("#limits-feedback")).toBe("Not saved. Fix the marked field.");
      expect(window.document.activeElement?.id).toBe(id);
    }
    enter(id, right);
    expect(find(`#${id}-error`)!.hidden).toBe(true);
    expect(field(id).hasAttribute("aria-invalid")).toBe(false);
  }
  expect(calls()).toEqual([]);
});

test("No time limit turns the number off and saves 0; turning it back on offers the default", async () => {
  answers[`GET ${TIME}`] = () =>
    Response.json({ ...TIME_STORED, default: { implementationMinutes: 0 } });
  await mounted();
  const unlimited = () => field("time-default-implementation-unlimited");
  expect(unlimited().checked).toBe(true);
  expect(field("time-default-implementation").disabled).toBe(true);
  unlimited().checked = false;
  fire(unlimited(), "input");
  expect(field("time-default-implementation").disabled).toBe(false);
  expect(field("time-default-implementation").value).toBe("180");
  await send("submit");
  expect(bodyOf(`PUT ${TIME}`)).toEqual({ default: { implementationMinutes: 180 } });
  unlimited().checked = true;
  fire(unlimited(), "input");
  await send("submit");
  expect(bodyOf(`PUT ${TIME}`)).toEqual({ default: { implementationMinutes: 0 } });
});

test("Discard changes puts the saved values back without a request", async () => {
  await mounted();
  enter("queue-start-timeout", "0");
  enter("time-default-implementation", "90");
  await send("reset");
  expect(field("queue-start-timeout").value).toBe("24");
  expect(find("#queue-start-timeout-error")!.hidden).toBe(true);
  expect(field("time-default-implementation").value).toBe("240");
  expect(calls()).toEqual([]);
});

test("a failed queue read leaves the time limits editable, and Retry repeats only that read", async () => {
  answers[`GET ${AGENTS}`] = () => new Response("<html>Bad gateway</html>", { status: 502 });
  await mounted();
  const alert = () => find('#limit-settings [role="alert"]:not([hidden])');
  expect(alert()!.textContent).toBe("Couldn't load queue settings.Retry");
  expect(find("#queue-start-timeout")).toBeNull();
  enter("time-default-implementation", "90");
  await send("submit");
  expect(calls()).toEqual([`PUT ${TIME}`]);
  answers = {};
  requests.length = 0;
  find('[data-limits-reload="queue"]')!.click();
  await settled();
  expect(calls()).toEqual([`GET ${AGENTS}`]);
  expect(field("queue-start-timeout").value).toBe("24");
  expect(alert()).toBeNull();
});

test("a load failure keeps the server's own message and shows no save bar when nothing loaded", async () => {
  for (const path of [AGENTS, TIME])
    answers[`GET ${path}`] = () =>
      Response.json({ error: "Settings could not be read" }, { status: 503 });
  await mounted();
  expect(find("#limit-settings")!.textContent).toContain(
    "Couldn't load time limits. Settings could not be read",
  );
  expect(find("#limits-save")).toBeNull();
});

test("a section the person may not read is left out, and leaving the page drops the save bar", async () => {
  answers[`GET ${AGENTS}`] = () => Response.json({ error: "Admins only" }, { status: 403 });
  const page = await mounted();
  expect([...window.document.querySelectorAll("h2")].map((title) => title.textContent)).toEqual([
    "Time limits",
  ]);
  expect(find("#limits-save")).not.toBeNull();
  page.mount(null, ENGINE);
  expect(find("#limits-save")).toBeNull();
});
