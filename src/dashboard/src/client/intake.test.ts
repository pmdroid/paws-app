import { afterEach, beforeEach, expect, test } from "bun:test";
import { renderDoctorChecks } from "./doctor-checks";
import { renderIntakeAlerts } from "./intake";
import { setSettingsAdmin } from "./settings-pages";

beforeEach(() => setSettingsAdmin(true));
afterEach(() => setSettingsAdmin(false));

const generatedAt = "2026-10-09T22:15:00.000Z";
const alert = {
  id: "issue-provider:orbit",
  label: "Orbit",
  text: "Orbit is <quiet>",
  fix: "Turn the webhook on again.",
  lastOkAt: "2026-10-09T20:15:00.000Z",
};

test("the overview shows a tracker's warning in its own words and links to its page", () => {
  const page = renderIntakeAlerts({ generatedAt, trackerAlerts: [alert] });
  expect(page).toContain("Orbit is &lt;quiet&gt;</summary>");
  expect(page).toContain("Last confirmed delivery was 2h ago. Turn the webhook on again.");
  expect(page).toContain('href="/workspace/plugins/issue-provider/orbit">Open Orbit</a>');
});

test("a member learns that an admin has to look, without a link to a page they can't open", () => {
  setSettingsAdmin(false);
  const page = renderIntakeAlerts({ generatedAt, trackerAlerts: [alert] });
  expect(page).toContain("Orbit is &lt;quiet&gt;</summary>");
  expect(page).toContain("An admin has to check Orbit.");
  expect(page).not.toContain("Turn the webhook on again.");
  expect(page).not.toContain("/workspace/");
});

test("a warning without a time or a fix shows only its text, and no warning shows nothing", () => {
  const page = renderIntakeAlerts({
    generatedAt,
    trackerAlerts: [{ ...alert, fix: null, lastOkAt: null }],
  });
  expect(page).not.toContain("Last confirmed delivery");
  expect(page).toContain("Open Orbit");
  expect(renderIntakeAlerts({ generatedAt, trackerAlerts: [] })).toBe("");
  expect(renderIntakeAlerts({ generatedAt })).toBe("");
});

test("Health shows the same words, with what to do next to a warning too", () => {
  const plugin = { id: alert.id, label: alert.label, version: "1.0.0", checkedAt: null };
  const check = { name: "delivery", detail: alert.text, fix: alert.fix, plugin };
  for (const state of [{ ok: true, warn: true }, { ok: false }]) {
    const page = renderDoctorChecks([{ ...check, ...state }]);
    expect(page).toContain("Orbit is &lt;quiet&gt;");
    expect(page).toContain(alert.fix);
  }
});
