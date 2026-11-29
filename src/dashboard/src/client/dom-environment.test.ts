import { expect, test } from "bun:test";
import { createRoot } from "react-dom/client";
import { openDomEnvironment } from "./dom-environment";
import { settleReactWork } from "./settle-react";

const URL = "http://127.0.0.1:8787/dashboard";

test("closing names the test that left a pending React update and restores the globals", async () => {
  const before = (globalThis as Record<string, unknown>).document;
  const environment = openDomEnvironment(URL, ["window", "document"]);
  const root = environment.window.document.createElement("div");
  setImmediate(() => createRoot(root as unknown as Element).render("late"));
  await expect(environment.close("a test that renders after it ends")).rejects.toThrow(
    '"a test that renders after it ends" left a pending React update after its DOM environment was torn down',
  );
  expect((globalThis as Record<string, unknown>).document).toBe(before);
});

test("an update after closing finishes is recorded, not thrown, and the next environment names its test", async () => {
  const environment = openDomEnvironment(URL, ["window", "document"]);
  const root = environment.window.document.createElement("div");
  await environment.close("a test whose request answers late");
  createRoot(root as unknown as Element).render("late");
  await settleReactWork();
  expect(() => openDomEnvironment(URL, ["window"])).toThrow(
    '"a test whose request answers late" left a pending React update',
  );
});
