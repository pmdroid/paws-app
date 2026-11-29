import { describe, expect, spyOn, test } from "bun:test";
import { domEnvironment, openDomEnvironment } from "./dom-environment";
import { settleReactWork } from "./settle-react";
import { renderMarkup } from "./theme";

const URL = "http://127.0.0.1:8787/dashboard";

test("closing names the test that left a pending React update and restores the globals", async () => {
  const before = (globalThis as Record<string, unknown>).document;
  const environment = openDomEnvironment(URL, ["window", "document"]);
  const root = document.createElement("div");
  setImmediate(() => renderMarkup(root, "<p>late</p>"));
  await expect(environment.close("a test that renders after it ends")).rejects.toThrow(
    '"a test that renders after it ends" left',
  );
  expect((globalThis as Record<string, unknown>).document).toBe(before);
});

test("a late repaint of a mounted root is recorded and the next environment names its test", async () => {
  const environment = openDomEnvironment(URL, ["window", "document"]);
  const root = document.createElement("div");
  renderMarkup(root, "<p>loading</p>");
  await environment.close("a late request");
  await Promise.resolve().then(() => renderMarkup(root, "<p>loaded</p>"));
  await settleReactWork();
  expect(() => openDomEnvironment(URL, ["window"])).toThrow('"a late request" left');
});

let leftOver: Element;
describe("a fixture whose last test leaves a root behind", () => {
  domEnvironment(URL, ["window", "document"]).test("its last test", async () => {
    leftOver = document.createElement("div");
  });
});

test("an update after the fixture's last check reports an error naming its test", async () => {
  const reported = spyOn(globalThis, "reportError").mockImplementation(() => {});
  renderMarkup(leftOver, "<p>late</p>");
  await settleReactWork();
  const errors = reported.mock.calls.map(([error]) => String(error));
  reported.mockRestore();
  expect(errors).toEqual([
    'Error: "its last test" left a pending React update after its DOM environment was torn down',
  ]);
});
