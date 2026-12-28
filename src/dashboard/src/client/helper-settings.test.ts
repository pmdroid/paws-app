import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { mountHelpers } from "./helper-settings";

const ENGINE = "http://localhost:8787";
const realFetch = globalThis.fetch;
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
const saved = new Map<string, unknown>();
let page: Window;

beforeEach(() => {
  page = new Window({ url: `${ENGINE}/dashboard/workspace/helpers` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? page : (page as unknown as Record<string, unknown>)[name];
  }
  document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await page.happyDOM.close();
});

test("a saved key never shows, and reloading a conflict clears the replacement key", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const stored = {
    revision: 1,
    enabled: true,
    configured: false,
    status: "no-key",
    model: "test",
    provider: "openai",
    limit: 3000,
    used: 12,
  };
  const calls: unknown[] = [];
  globalThis.fetch = (async (_url, init) => {
    if (init?.method === "PUT") {
      calls.push(JSON.parse(String(init.body)));
      if (calls.length === 2) {
        stored.model = "another-admin";
        return Response.json({ error: "conflict" }, { status: 409 });
      }
      Object.assign(stored, { revision: 2, configured: true, status: "ready" });
    }
    return Response.json(stored);
  }) as typeof fetch;
  mountHelpers(root, ENGINE);
  const submit = async (token: string) => {
    const field = await waitFor(() => root.querySelector<HTMLInputElement>("input#helper-key"));
    field!.value = token;
    root.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    expect(field!.value).toBe("");
  };
  await submit("fake-token");
  await waitFor(() => root.querySelector('[data-action="replace"]'));
  expect(calls[0]).toMatchObject({ revision: 1, key: "fake-token", limit: 3000 });
  expect(root.innerHTML).not.toContain("fake-token");
  root.querySelector<HTMLButtonElement>('[data-action="replace"]')!.click();
  await submit("second-token");
  await waitFor(() => root.textContent?.includes("Another admin"));
  expect(root.querySelector<HTMLInputElement>("#helper-model")?.value).toBe("another-admin");
  expect(root.querySelector("input#helper-key")).toBeNull();
});
