import { expect, test } from "bun:test";
import type { RepositoryRoute } from "../repository-config";
import { chooseRoute } from "./route-selection";

const rule = (name: string, paths: string[], preset = "small"): RepositoryRoute => ({
  name,
  preset,
  paths,
  maxFiles: 3,
  maxLines: 40,
  review: "full",
});
const small = { agent: "codex", model: "mini" } as const;
const presets = {
  Small: { implementer: small, reviewer: { agent: "claude", model: "opus" } as const },
  big: { implementer: { agent: "claude", model: "opus" } as const, reviewer: small },
};
const estimate = { paths: ["infra/a.yaml"], files: 1, lines: 10, confident: true };
const choose = (input: Partial<Parameters<typeof chooseRoute>[0]> = {}) =>
  chooseRoute({
    rules: [rule("docs", ["docs/**"], "big"), rule("yaml", ["**/*.yaml"]), rule("all", ["**"])],
    estimate,
    presets,
    highRiskGlobs: [],
    siblings: 0,
    ...input,
  });

test("the first fitting rule wins and names the preset's implementer", () => {
  expect(choose()).toEqual({
    rule: rule("yaml", ["**/*.yaml"]),
    profile: small,
    reasons: [
      "docs: infra/a.yaml is outside the route's paths.",
      "yaml: 1 files and 10 lines fit.",
    ],
  });
});

test.each([
  [{ estimate: undefined }, "the task has no scope estimate"],
  [{ estimate: { ...estimate, confident: false } }, "the scope estimate is not confident"],
  [{ siblings: 1 }, "the delegation has 1 other item, and the estimate covers all of them"],
  [{ rules: [] }, "no routing rules"],
  [
    { estimate: { ...estimate, paths: [".agents/paws.yaml"] }, rules: [rule("yaml", ["**"])] },
    "yaml: .agents/paws.yaml is a high-risk path.",
  ],
  [
    { highRiskGlobs: ["infra/**"], rules: [rule("yaml", ["**"])] },
    "yaml: infra/a.yaml is a high-risk path.",
  ],
  [
    { estimate: { ...estimate, lines: 41 }, rules: [rule("yaml", ["**"])] },
    "yaml: 41 lines, over max_lines 40.",
  ],
])("no route when %j", (input, reason) => {
  expect(choose(input)).toEqual({ none: reason });
});

test("an unknown preset on the first fitting rule gives no route", () => {
  expect(choose({ rules: [rule("yaml", ["**"], "tiny"), rule("all", ["**"])] })).toEqual({
    none: "`.agents/paws.yaml` routing rule yaml names no workspace preset tiny",
    unknownPreset: true,
  });
});
