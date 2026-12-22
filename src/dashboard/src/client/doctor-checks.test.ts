import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createDoctorChecks, renderDoctorChecks } from "./doctor-checks";
import { settleReactWork } from "./settle-react";
import { renderMarkup } from "./theme";

const CHECKS = [
  { name: "git", ok: true, detail: "/usr/bin/git" },
  {
    name: "github-webhook",
    ok: false,
    detail: "no signed delivery",
    fix: "Enable the GitHub App webhook.",
  },
  { name: "tailscale-authkey", ok: true, detail: "no key", note: true },
];

const GLOBALS = ["window", "document", "HTMLElement", "Event"];
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let window: Window;

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/integrations" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
});

afterEach(async () => {
  await settleReactWork();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

function render(html: string): HTMLElement {
  const root = document.createElement("div");
  renderMarkup(root, html);
  return root;
}

test("a missing prerequisite is a row with its name, its fix and a failed glyph", () => {
  const root = render(renderDoctorChecks(CHECKS));
  const row = root.querySelector('[data-doctor-check="github-webhook"]')!;
  expect(root.querySelector("h2")?.textContent).toBe("Prerequisites");
  expect(row.querySelector(".ds-setting > div")?.textContent).toBe(
    "GitHub webhookEnable the GitHub App webhook.",
  );
  expect(row.querySelector(".ds-status")?.textContent).toBe("Missing · no signed delivery");
  expect(row.querySelector(".ds-glyph-human")).not.toBeNull();
  expect(row.closest("details")).toBeNull();
  expect(root.querySelector(".pill")).toBeNull();
});

test("passing checks fold behind a count and keep their notes", () => {
  const passing = render(renderDoctorChecks(CHECKS)).querySelector("details")!;
  expect(passing.open).toBe(false);
  expect(passing.querySelector("summary")?.textContent).toBe(
    "Passing checks2 checks pass, 1 with a note",
  );
  expect([...passing.querySelectorAll(".ds-status")].map((status) => status.textContent)).toEqual([
    "OK · /usr/bin/git",
    "Note · no key",
  ]);
  expect(
    [...passing.querySelectorAll("[data-doctor-check] .ds-setting span")].map(
      (name) => name.textContent,
    ),
  ).toContain("Tailscale auth key");
  expect(
    render(renderDoctorChecks([CHECKS[0]!, CHECKS[2]!])).querySelector("summary")?.textContent,
  ).toContain("All 2 checks pass, 1 with a note");
  expect(render(renderDoctorChecks([CHECKS[1]!])).querySelector("details")).toBeNull();
});

test("a failed request is an alert row", () => {
  const alert = render(renderDoctorChecks(null, "Workspace admin required.")).querySelector(
    '[role="alert"]',
  );
  expect(alert?.textContent).toBe("Workspace admin required.");
});

test("Check again in the page header reads the checks again", async () => {
  let reads = 0;
  globalThis.fetch = (async () => {
    reads++;
    return Response.json({ checks: CHECKS.slice(reads === 1 ? 0 : 2) });
  }) as unknown as typeof fetch;
  document.body.innerHTML = '<div id="settings-head-actions"></div><div id="doctor-checks"></div>';
  const root = document.querySelector<HTMLElement>("#doctor-checks")!;
  createDoctorChecks().mount(root, "http://127.0.0.1:8787");
  await settleReactWork();
  expect(root.querySelector('[data-doctor-check="github-webhook"]')).not.toBeNull();
  const again = document.querySelector<HTMLButtonElement>("#settings-head-actions button")!;
  expect(again.textContent).toBe("Check again");
  again.click();
  await settleReactWork();
  expect(reads).toBe(2);
  expect(root.querySelector('[data-doctor-check="github-webhook"]')).toBeNull();
});
