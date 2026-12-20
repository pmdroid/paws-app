import { expect, test } from "bun:test";
import {
  parseRepositoryConfig,
  resolveRepositoryMergeSettings,
  resolveRepositorySplitSettings,
} from "../src/repository-config";

const everyKey = `version: 1
merge:
  packages: [apps/*, packages/core]
  parallel_files: [bun.lock]
  high_risk_paths: [src/auth/**]
  review_apps: [acme-review]
  ignore_comment_bots: ["codecov[bot]"]
  ignore_comment_markers: ["<!-- preview -->"]
  suggested_findings: own_turn
  comment_quiet_seconds: 120
  comment_max_wait_seconds: 600
`;

test("a merge section with every key parses into camelCase names", () => {
  const file = parseRepositoryConfig(everyKey);
  expect(file.error).toBeUndefined();
  expect(file.merge).toEqual({
    packages: ["apps/*", "packages/core"],
    parallelFiles: ["bun.lock"],
    highRiskPaths: ["src/auth/**"],
    reviewApps: ["acme-review"],
    ignoreCommentBots: ["codecov[bot]"],
    ignoreCommentMarkers: ["<!-- preview -->"],
    suggestedFindings: "own_turn",
    commentQuietSeconds: 120,
    commentMaxWaitSeconds: 600,
  });
  expect(resolveRepositoryMergeSettings(file)).toMatchObject({
    reviewApps: ["acme-review"],
    commentWait: { quietSeconds: 120, maxWaitSeconds: 600 },
  });
});

test.each([
  ["packages: [../outside]", "/merge/packages/0 must stay in the repository"],
  ["packages: ['apps/**x']", "/merge/packages/0 must be a package root such as apps/*"],
  ["high_risk_paths: ['']", "/merge/high_risk_paths/0"],
  ["parallel_files: ['src/*.ts']", "/merge/parallel_files/0 must be an exact path without globs"],
  ["suggested_findings: always", "/merge/suggested_findings"],
  ["ignore_comment_bots: ['a b']", "/merge/ignore_comment_bots/0 must be a GitHub login"],
  ["ignore_comment_markers: ['  ']", "/merge/ignore_comment_markers/0 must not be empty"],
  ["review_apps: ['acme review']", "/merge/review_apps/0 must be a GitHub App slug"],
  ["conflict_checks: true", 'has unknown key "conflict_checks"'],
  ["comment_quiet_seconds: 3601", "/merge/comment_quiet_seconds"],
  ["comment_max_wait_seconds: 1.5", "/merge/comment_max_wait_seconds"],
])("merge %s invalidates the whole file", (line, message) => {
  const file = parseRepositoryConfig(
    `version: 1\nrulecheck: { mode: enforce }\nmerge:\n  ${line}\n`,
  );
  expect(file.error).toContain(message);
  expect(file.merge).toBeUndefined();
  expect(file.rulecheck).toBeUndefined();
});

test("a file without merge resolves to the defaults", () => {
  const defaults = resolveRepositoryMergeSettings(parseRepositoryConfig("version: 1"));
  expect(defaults).toEqual({
    packages: [],
    parallelFiles: [],
    highRiskPaths: [],
    reviewApps: [],
    ignoreCommentBots: expect.arrayContaining(["codecov[bot]", "linear[bot]"]),
    ignoreCommentMarkers: [],
    suggestedFindings: "next_turn",
    commentWait: { quietSeconds: 60, maxWaitSeconds: 300 },
  });
  expect(resolveRepositoryMergeSettings(undefined)).toEqual(defaults);
});

test("a longest comment wait below the quiet time waits the quiet time", () => {
  const file = parseRepositoryConfig(
    "version: 1\nmerge:\n  comment_quiet_seconds: 300\n  comment_max_wait_seconds: 30\n",
  );
  expect(resolveRepositoryMergeSettings(file).commentWait).toEqual({
    quietSeconds: 300,
    maxWaitSeconds: 300,
  });
});

test("issue splits default on, two sub-issues and two approvals, and read from paws.yaml", () => {
  expect(resolveRepositorySplitSettings(undefined)).toEqual({
    enabled: true,
    maxSubIssues: 2,
    approvalsBeforeAuto: 2,
  });
  const file = parseRepositoryConfig(
    "version: 1\nsplits:\n  enabled: false\n  max_sub_issues: 4\n  approvals_before_auto: 0\n",
  );
  expect(file.error).toBeUndefined();
  expect(resolveRepositorySplitSettings(file)).toEqual({
    enabled: false,
    maxSubIssues: 4,
    approvalsBeforeAuto: 0,
  });
  for (const [line, message] of [
    ["max_sub_issues: 6", "/splits/max_sub_issues"],
    ["approvals_before_auto: -1", "/splits/approvals_before_auto"],
    ["groups: 2", 'has unknown key "groups"'],
  ]) {
    const invalid = parseRepositoryConfig(`version: 1\nsplits:\n  ${line}\n`);
    expect(invalid.error).toContain(message);
    expect(resolveRepositorySplitSettings(invalid)).toEqual(
      resolveRepositorySplitSettings(undefined),
    );
  }
});
