import { expect, test } from "bun:test";
import { runRouteValue } from "./run-route";

const route = { name: "docs", preset: "small", reasons: ["only docs"], checks: "light" };

test("a route shows its profile, also after the work was restarted", () => {
  expect(runRouteValue(route)).toBe(
    'docs (preset small)<p class="muted">only docs</p><p class="muted">Checks: profile light</p>',
  );
  expect(runRouteValue({ ...route, restarted: { on: "codex", reason: "3 files" } })).toBe(
    'docs, then restarted on codex: 3 files<p class="muted">Checks: profile light</p>',
  );
});
