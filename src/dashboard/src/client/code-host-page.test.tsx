import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import screens, { codeHost } from "../../../../test/dashboard-screens/code-host";
import { waitFor } from "../../../../test/wait-for";
import { mountPluginPage } from "./plugin-settings";
import { unmountReactRoots } from "./react-roots";
import { setRunningCodeHost } from "./running-code-host";
import { renderSettingsPage, setSettingsAdmin } from "./settings-pages";
import { settleReactWork } from "./settle-react";

const ENGINE = "https://paws.example.test";
const GLOBALS = [
  "window",
  "document",
  "Element",
  "Event",
  "HTMLElement",
  "HTMLInputElement",
  "requestAnimationFrame",
  "location",
  "sessionStorage",
] as const;
const host = globalThis as Record<string, unknown>;
const saved = new Map<string, PropertyDescriptor | undefined>();
const realFetch = globalThis.fetch;
const api: Record<string, unknown> = screens[0]!.api;
let window: Window;

beforeEach(() => {
  window = new Window({ url: `${ENGINE}/dashboard/workspace/plugins/code-host/github` });
  for (const name of GLOBALS) {
    saved.set(name, Object.getOwnPropertyDescriptor(host, name));
    Object.defineProperty(host, name, {
      value: name === "window" ? window : window[name],
      configurable: true,
      writable: true,
    });
  }
  globalThis.fetch = (async (url: URL | string) =>
    Response.json(api[new URL(String(url), ENGINE).pathname] ?? {})) as typeof fetch;
});

afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  setRunningCodeHost(undefined, false);
  globalThis.fetch = realFetch;
  for (const [name, value] of saved)
    if (value) Object.defineProperty(host, name, value);
    else Reflect.deleteProperty(host, name);
  saved.clear();
  await window.happyDOM.close();
});

test("the running code host's page lists its repositories", async () => {
  setSettingsAdmin(true);
  setRunningCodeHost(codeHost, false);
  document.body.innerHTML = `${renderSettingsPage("plugins", codeHost.id)}<div id="page-chrome"></div>`;
  mountPluginPage(document.querySelector<HTMLElement>("#plugin-page")!, ENGINE, () => {});
  await waitFor(() => document.querySelector("[data-repository-rows] table") !== null, {
    what: "the repositories",
  });
  expect(document.querySelector("[data-repository-rows]")?.textContent).toContain("acme/docs");
});
