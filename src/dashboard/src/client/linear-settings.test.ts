import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { initializeLinearSettings } from "./linear-settings";
import { unmountReactRoots } from "./react-roots";
import { clearSettingsLoads, settingsPageShown } from "./settings-loads";
import { settleReactWork } from "./settle-react";

const realFetch = globalThis.fetch;
const globals = globalThis as Record<string, unknown>;
const names = ["window", "document", "Element", "HTMLElement", "Event"] as const;
const saved = names.map((name) => globals[name]);
let window: Window;
let writes: unknown[];

beforeEach(() => {
  window = new Window({ url: "https://paws.example/dashboard/settings/account" });
  for (const name of names)
    globals[name] = name === "window" ? window : (window as unknown as typeof globals)[name];
  writes = [];
  const settings = { detail: "detailed", workspaceDefault: "standard" };
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    if (init.method === "PUT") {
      expect(new Headers(init.headers).get("x-paws-csrf")).toBe("csrf");
      const changes = JSON.parse(String(init.body));
      writes.push(changes);
      return Response.json({ ...settings, ...changes });
    }
    return Response.json(settings);
  }) as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  clearSettingsLoads();
  globalThis.fetch = realFetch;
  names.forEach((name, index) => (globals[name] = saved[index]));
  await window.happyDOM.close();
});

async function show(admin: boolean) {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  initializeLinearSettings(root, "csrf", admin);
  settingsPageShown("account");
  await settleReactWork(1);
  return root;
}

test("a member sees three levels and the workspace default without a select", async () => {
  const root = await show(false);
  expect([...root.querySelectorAll<HTMLInputElement>("input")].map((input) => input.value)).toEqual(
    ["quiet", "standard", "detailed", "default"],
  );
  expect(root.querySelector("select")).toBeNull();
});

test("an admin turns off mirroring questions to Linear", async () => {
  const root = await show(true);
  const mirror = root.querySelector<HTMLInputElement>("#linear-updates-mirror")!;
  expect(mirror.checked).toBe(true);
  mirror.checked = false;
  root.querySelector("form")!.dispatchEvent(new window.Event("submit") as unknown as Event);
  await settleReactWork(1);
  expect(writes).toEqual([{ mirrorQuestions: false }]);
});

test("a member sees no switch, and a note when questions stay in Paws", async () => {
  globalThis.fetch = (async () =>
    Response.json({
      detail: null,
      workspaceDefault: "standard",
      mirrorQuestions: false,
    })) as unknown as typeof fetch;
  const root = await show(false);
  expect(root.querySelector("#linear-updates-mirror")).toBeNull();
  expect(root.querySelector("[data-linear-mirror-off]")?.textContent).toContain(
    "not posted to the Linear session",
  );
});

test("an admin sees the current workspace default select", async () => {
  const root = await show(true);
  expect(root.querySelector<HTMLSelectElement>("select")?.value).toBe("standard");
});

test.each([
  ["quiet", "quiet"],
  ["default", null],
])("saving %s writes the member's choice", async (choice, detail) => {
  const root = await show(false);
  root.querySelector<HTMLInputElement>(`#linear-updates-${choice}`)!.checked = true;
  root
    .querySelector("form")!
    .dispatchEvent(new window.Event("submit", { cancelable: true }) as unknown as Event);
  await settleReactWork(1);
  expect(writes).toEqual([{ detail }]);
});
