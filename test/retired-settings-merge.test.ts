import { expect, test } from "bun:test";
import { parseConfigToml, readMergeSettings, SETTINGS_CONVERSION } from "../src/config";

const upgrade = SETTINGS_CONVERSION.upgrade;

test("the startup upgrade drops the retired [merge] keys and keeps the others", () => {
  const stored = {
    merge: {
      order: "ci-green",
      main_moved: "overlap",
      parallel: 3,
      comment_quiet_seconds: 30,
      comment_max_wait_seconds: 600,
      lanes: ["person"],
      lane: "project",
      no_project: "lane",
      review_wait_max_seconds: 1200,
      ci_fix_attempts: 5,
      projects: { "p-paws": { lane: "repository" }, "p-web": { order: "queue" } },
      rules: [{ label: "Bug" }],
    },
    queue: { start_timeout_hours: 12 },
    splits: { enabled: false, max_sub_issues: 3, approvals_before_auto: 1 },
  };
  const upgraded = upgrade(stored);
  expect(upgraded).toEqual({
    merge: {
      order: "ci-green",
      main_moved: "overlap",
      parallel: 3,
      rules: [{ label: "Bug" }],
    },
    queue: { start_timeout_hours: 12 },
  });
  expect(upgrade(upgraded)).toEqual(upgraded);
});

test("the startup upgrade reads the GitHub merge queue order as ci-green", () => {
  const upgraded = upgrade({ merge: { order: "github-queue", main_moved: "ci" } });
  expect(upgraded).toEqual({ merge: { order: "ci-green", main_moved: "ci" } });
  expect(upgrade(upgraded)).toEqual(upgraded);
});

test("a [merge] section left empty is dropped, and a missing or odd section is left alone", () => {
  expect(upgrade({ merge: { ci_fix_attempts: 4, review_wait_max_seconds: 60 } })).toEqual({});
  expect(upgrade({ queue: { start_timeout_hours: 12 } })).toEqual({
    queue: { start_timeout_hours: 12 },
  });
  expect(upgrade({})).toEqual({});
  for (const odd of [null, "merge", 3, ["order"]])
    expect(upgrade({ merge: odd })).toEqual({ merge: odd });
});

test("the retired [merge] keys still load and are ignored", () => {
  const config = parseConfigToml(
    '[merge]\norder = "github-queue"\nci_fix_attempts = 7\nreview_wait_max_seconds = 1200\nlanes = ["team"]\nno_project = "none"\ncomment_quiet_seconds = 9999\n\n[merge.projects."p-paws"]\nlane = "issue"\n',
  );
  const settings = readMergeSettings(config);
  expect(settings.default.order).toBe("ci-green");
  expect(settings.ciFixAttempts).toBe(config.deploymentDefaults.ciFixAttempts);
  expect(settings).not.toHaveProperty("commentWait");
  expect(settings).not.toHaveProperty("lanes");
  expect(config.ignoredMergeOverrides).toBe(true);
});
