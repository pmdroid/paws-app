import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { settingsPageShown } from "./settings-loads";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";
import { initializeWorkspaceAttribution } from "./workspace-attribution";

const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let window: Window;

beforeEach(() => {
  window = new Window({ url: "https://paws.example/dashboard/settings/account" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
});

afterEach(async () => {
  await unmountReactRoots();
  settingsPageShown(null);
  globalThis.fetch = realFetch;
  for (const name of GLOBALS) (globalThis as Record<string, unknown>)[name] = saved.get(name);
  await window.happyDOM.close();
});

async function shown(body: unknown) {
  globalThis.fetch = (async () => Response.json(body)) as unknown as typeof fetch;
  const root = window.document.createElement("div") as unknown as HTMLElement;
  initializeWorkspaceAttribution(root, "csrf");
  settingsPageShown("account");
  const status = root.querySelector<HTMLElement>('[role="status"]')!;
  for (let round = 0; round < 100 && status.textContent?.startsWith("Loading"); round++)
    await settleReactWork(1);
  return {
    status: status.textContent,
    hint: root.querySelector(".ds-setting .ds-hint")!.textContent,
    form: root.querySelector<HTMLFormElement>("form")!,
    connect: root.querySelector<HTMLButtonElement>('button[type="submit"]')!,
    consent: root.querySelector<HTMLInputElement>('input[name="consent"]')!,
    refresh: root.querySelector<HTMLButtonElement>("[data-refresh]")!,
    revoke: root.querySelector<HTMLButtonElement>("[data-revoke]")!,
  };
}

test("unavailable linking shows the prerequisite and Refresh attribution, not the consent form", async () => {
  const view = await shown({ configured: false, identity: null });
  expect(view.status).toBe("The Paws operator has not configured the GitHub App on this server.");
  expect(view.hint).toContain("Default: off until the Paws operator configures the GitHub App.");
  expect(view.form.hidden).toBe(true);
  expect(view.refresh.hidden).toBe(false);
  expect(view.revoke.hidden).toBe(true);
});

test("available linking requires explicit consent before Link GitHub identity", async () => {
  const view = await shown({ configured: true, identity: null });
  expect(view.status).toBe("Not linked.");
  expect(view.hint).toBe("Link GitHub to credit you on commits and pull requests.");
  expect(view.form.hidden).toBe(false);
  expect(view.refresh.hidden).toBe(true);
  expect(view.consent.required).toBe(true);
  expect(view.connect.disabled).toBe(true);
  view.consent.checked = true;
  view.consent.dispatchEvent(new window.Event("change") as unknown as Event);
  expect(view.connect.disabled).toBe(false);
});

test("a linked identity keeps Revoke attribution consent and Refresh attribution", async () => {
  const view = await shown({ configured: true, identity: { login: "ada" } });
  expect(view.status).toContain("@ada");
  expect(view.form.hidden).toBe(true);
  expect(view.revoke.hidden).toBe(false);
  expect(view.refresh.hidden).toBe(false);
});
