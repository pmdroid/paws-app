import { expect, test } from "bun:test";
import { parseRepositoryConfig, resolveRepositoryMergeSettings } from "../src/repository-config";

const everyKey = `version: 1
merge:
  packages: [apps/*, packages/core]
  parallel_files: [bun.lock]
  high_risk_paths: [src/auth/**]
  review_apps: [acme-review]
  ignore_comment_bots: ["codecov[bot]"]
  ignore_comment_markers: ["<!-- preview -->"]
  suggested_findings: own_turn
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
  });
  expect(resolveRepositoryMergeSettings(file)).toMatchObject(file.merge!);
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
  });
  expect(resolveRepositoryMergeSettings(undefined)).toEqual(defaults);
});
