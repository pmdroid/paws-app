import { expect, test } from "bun:test";
import { createRoot } from "react-dom/client";
import { openDomEnvironment } from "./dom-environment";

const URL = "http://127.0.0.1:8787/dashboard";

function leaveUpdatePending(environment: ReturnType<typeof openDomEnvironment>) {
  const root = environment.window.document.createElement("div");
  environment.window.document.body.append(root);
  setImmediate(() => createRoot(root as unknown as Element).render("late"));
}

test("closing names the test that left a pending React update and restores the globals", async () => {
  const before = (globalThis as Record<string, unknown>).document;
  const environment = openDomEnvironment(URL, ["window", "document"]);
  leaveUpdatePending(environment);
  await expect(environment.close("a test that renders after it ends")).rejects.toThrow(
    '"a test that renders after it ends" left a pending React update after its DOM environment was torn down',
  );
  expect((globalThis as Record<string, unknown>).document).toBe(before);
});

test("closing a settled environment passes", async () => {
  const environment = openDomEnvironment(URL, ["window", "document"]);
  await environment.close("a settled test");
});
