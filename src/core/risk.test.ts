import { describe, expect, test } from "bun:test";
import {
  classifyRisk,
  classifyRuleFiles,
  highRiskGlobError,
  loadedRuleFiles,
  RULE_FILE_PATHS,
  riskLine,
} from "./risk";

const PAWS_APP = [
  "src/auth/**",
  "src/credentials/**",
  "src/runner-control/**",
  "src/db/migrations.ts",
  ".github/workflows/**",
  ".agents/closeout.yaml",
  ".agents/skills/review-paws/**",
  "src/closeout-spec/**",
];

describe("classifyRisk", () => {
  test("a candidate that changes no high-risk path is normal", () => {
    expect(classifyRisk(["docs/smoke-test.md", "src/loop/brief.ts"], PAWS_APP)).toEqual({
      tier: "normal",
      paths: [],
    });
  });

  test("a candidate with no changed paths or no globs is normal", () => {
    expect(classifyRisk([], PAWS_APP).tier).toBe("normal");
    expect(classifyRisk(["src/auth/session.ts"], []).tier).toBe("normal");
  });

  test("a changed path under a high-risk directory makes the candidate high", () => {
    expect(
      classifyRisk(["README.md", "src/auth/session.ts", "src/auth/deep/token.ts"], PAWS_APP),
    ).toEqual({ tier: "high", paths: ["src/auth/deep/token.ts", "src/auth/session.ts"] });
  });

  test("dot directories and single files match", () => {
    expect(
      classifyRisk([".github/workflows/ci.yml", "src/db/migrations.ts"], PAWS_APP).paths,
    ).toEqual([".github/workflows/ci.yml", "src/db/migrations.ts"]);
  });

  test("a glob matches the whole path, not a prefix or a sibling", () => {
    expect(
      classifyRisk(["src/authx/a.ts", "src/db/migrations.test.ts", "lib/src/auth/a.ts"], PAWS_APP)
        .tier,
    ).toBe("normal");
  });

  test("a negated or escaping glob never matches", () => {
    expect(classifyRisk(["src/loop/brief.ts"], ["!src/auth/**", "../**"]).tier).toBe("normal");
  });

  test("a path listed twice is reported once", () => {
    expect(classifyRisk(["src/auth/a.ts", "src/auth/a.ts"], PAWS_APP).paths).toEqual([
      "src/auth/a.ts",
    ]);
  });
});

describe("classifyRuleFiles", () => {
  const ALL = [".agents/**", ".paws/**", ".rulecheck/**"] as const;
  const CONFIG = ".agents/paws.yaml";

  test.each([".agents/closeout.yaml", ".paws/settings", ".rulecheck/rules/a.rule.ts"])(
    "%s needs a person when main asks for its folder",
    (path) => {
      expect(classifyRuleFiles([path, "src/x.ts"], ALL, null)).toEqual({
        tier: "high",
        paths: [path],
        matches: [{ path, lists: ["built-in"] }],
      });
    },
  );

  test("only the folders main asks about count", () => {
    expect(
      classifyRuleFiles([".rulecheck/a.rule.ts", CONFIG], [".agents/**", ".paws/**"], null).paths,
    ).toEqual([CONFIG]);
    expect(classifyRuleFiles([".agents/closeout.yaml", "src/x.ts"], [], null)).toEqual({
      tier: "normal",
      paths: [],
      matches: [],
    });
  });

  test("a change to the choice asks, whatever main says about its folder", () => {
    expect(classifyRuleFiles([CONFIG], [], CONFIG).matches).toEqual([
      { path: CONFIG, lists: ["rule-files"] },
    ]);
    expect(classifyRuleFiles([CONFIG], ALL, CONFIG).matches).toEqual([
      { path: CONFIG, lists: ["built-in", "rule-files"] },
    ]);
  });
});

describe("rule files in any folder", () => {
  test("a rule folder counts at every depth, and a name that only looks like one doesn't", () => {
    const deep = ["apps/web/.agents/checks.yaml", "a/b/.paws/x", "a/.rulecheck/rules/b.ts"];
    const other = ["apps/web/.agentsx/a", "docs/agents/a.md", "apps/.agents"];
    expect(classifyRisk([...deep, ...other, ".paws/x"], RULE_FILE_PATHS).paths).toEqual(
      [...deep, ".paws/x"].sort(),
    );
  });

  test("what the policy loads from elsewhere counts, a skill with its whole folder", () => {
    const files = [".agents/closeout.yaml", "ci/[a]/checks.yaml", "skills/review/SKILL.md"];
    const loaded = loadedRuleFiles(files);
    expect(loaded).toEqual([...files.slice(1), "skills/review/**"]);
    const changed = ["ci/[a]/checks.yaml", "ci/b/checks.yaml", "skills/review/new.md", "src/a.ts"];
    expect(classifyRisk(changed, loaded).paths).toEqual([changed[0]!, changed[2]!]);
  });
});

describe("highRiskGlobError", () => {
  test("accepts repository globs and refuses the rest", () => {
    expect(highRiskGlobError("src/auth/**")).toBeNull();
    expect(highRiskGlobError("")).not.toBeNull();
    expect(highRiskGlobError("!src/**")).not.toBeNull();
    expect(highRiskGlobError("/src/**")).not.toBeNull();
    expect(highRiskGlobError("src/../x")).not.toBeNull();
    expect(highRiskGlobError("src\\auth")).not.toBeNull();
  });
});

describe("riskLine", () => {
  test("names the tier and the matched paths", () => {
    expect(riskLine({ tier: "high", paths: ["src/auth/session.ts"] })).toBe(
      "Risk: high — `src/auth/session.ts`",
    );
    expect(riskLine({ tier: "normal", paths: [] })).toBe(
      "Risk: normal — no high-risk path changed",
    );
    expect(riskLine(null)).toStartWith("Risk: unknown");
  });

  test("lists at most twenty paths", () => {
    const paths = Array.from({ length: 23 }, (_, index) => `src/auth/${index}.ts`);
    expect(riskLine({ tier: "high", paths })).toEndWith("and 3 more");
  });
});
