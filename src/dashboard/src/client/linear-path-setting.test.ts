import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { mountLinearPathSetting } from "./linear-path-setting";
import { unmountReactRoots } from "./react-roots";
import { clearSettingsLoads, settingsPageShown } from "./settings-loads";
import { settleReactWork } from "./settle-react";

const GLOBALS = [
  "window",
  "document",
  "Element",
  "HTMLElement",
  "HTMLSelectElement",
  "CSS",
  "requestAnimationFrame",
  "confirm",
] as const;
const host = globalThis as Record<string, unknown>;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let window: Window;
let section: HTMLElement;
let view: Record<string, unknown>;
let sent: { body: unknown; csrf: string | null }[];
let refuse: Response | null;
let agree: boolean;

beforeEach(() => {
  window = new Window();
  for (const name of GLOBALS) {
    saved.set(name, host[name]);
    host[name] =
      name === "window"
        ? window
        : name === "confirm"
          ? () => agree
          : (window as unknown as Record<string, unknown>)[name];
  }
  section = document.body.appendChild(document.createElement("section"));
  view = { mode: "builtin", pluginReady: true, watch: { compared: 0, matched: 0 } };
  sent = [];
  refuse = null;
  agree = true;
  globalThis.fetch = (async (_: string, init: RequestInit) => {
    if (init.method !== "PUT") return Response.json(view);
    const body = JSON.parse(String(init.body)) as { mode: string };
    sent.push({ body, csrf: new Headers(init.headers).get("x-paws-csrf") });
    if (refuse) return refuse;
    view = { ...view, mode: body.mode };
    return Response.json(view);
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  clearSettingsLoads();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) host[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const select = () => section.querySelector<HTMLSelectElement>("#linear-path")!;
const shows = (text: string) => waitFor(() => section.textContent!.includes(text));
const choose = (mode: string) => {
  select().value = mode;
  select().dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
};
const mount = async () => {
  settingsPageShown("integrations");
  mountLinearPathSetting(section, "csrf");
  await waitFor(() => select());
};

test("an admin sends Linear events to the plugin and back", async () => {
  await mount();
  expect(select().value).toBe("builtin");
  choose("plugin");
  await shows("Saved");
  expect(select().value).toBe("plugin");
  choose("builtin");
  await waitFor(() => sent.length === 2 && !select().disabled);
  expect(sent).toEqual([
    { body: { mode: "plugin" }, csrf: "csrf" },
    { body: { mode: "builtin" }, csrf: "csrf" },
  ]);
});

test("declining the question keeps the built-in path", async () => {
  await mount();
  agree = false;
  choose("plugin");
  expect(sent).toEqual([]);
  await waitFor(() => select().value === "builtin");
});

test("the plugin can't be chosen until it is ready, and comparing shows its result", async () => {
  view = { mode: "watch", pluginReady: false, watch: { compared: 14, matched: 12 } };
  await mount();
  await shows("12 of 14 events matched");
  await shows("The Linear plugin isn't ready.");
  expect(section.querySelector<HTMLOptionElement>('option[value="plugin"]')!.disabled).toBe(true);
});

test("a refused change shows the reason and keeps the current path", async () => {
  await mount();
  refuse = Response.json({ error: "Not ready <yet>." }, { status: 409 });
  choose("plugin");
  await shows("Not ready <yet>.");
  expect(select().value).toBe("builtin");
});
