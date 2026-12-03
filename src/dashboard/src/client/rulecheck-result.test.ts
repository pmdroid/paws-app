import { describe, expect, test } from "bun:test";
import { parseRulecheckResult } from "./rulecheck-result";

const DIGEST = `sha256:${"4929fd14".repeat(8)}`;

function output(changes: Record<string, unknown>): string {
  const document = {
    resultVersion: 1,
    command: "check",
    outcome: "pass",
    exitCode: 0,
    tools: { evaluator: "rulecheck 0.2.1", builder: null },
    policy: { version: 1, sha256: DIGEST, idPrefix: null, ruleIds: ["a", "b", "c"] },
    source: { mode: "working-tree", commit: null },
    findings: [],
    diagnostics: [],
    ...changes,
  };
  return `some probe line\nrulecheck-result: ${JSON.stringify(document)}\n`;
}

const finding = (ruleId: string, path: string, line: number) => ({
  ruleId,
  path,
  line,
  column: 3,
  byteStart: 0,
  byteEnd: 1,
  remediation: `Fix ${ruleId}.`,
  message: "ignored",
});

describe("parseRulecheckResult", () => {
  test("a passing result counts every rule as passed", () => {
    expect(parseRulecheckResult(output({}))).toEqual({
      rules: 3,
      passed: 3,
      failed: 0,
      findings: [],
      policyDigest: DIGEST,
      version: "rulecheck 0.2.1",
      error: null,
    });
  });

  test("a result with two findings lists them and counts the failing rules", () => {
    const parsed = parseRulecheckResult(
      output({
        outcome: "violation",
        exitCode: 1,
        findings: [finding("a", "src/x.ts", 8), finding("b", "src/y.ts", 12)],
      }),
    );
    expect(parsed?.rules).toBe(3);
    expect(parsed?.passed).toBe(1);
    expect(parsed?.failed).toBe(2);
    expect(parsed?.error).toBeNull();
    expect(parsed?.findings).toEqual([
      { ruleId: "a", path: "src/x.ts", line: 8, column: 3, remediation: "Fix a." },
      { ruleId: "b", path: "src/y.ts", line: 12, column: 3, remediation: "Fix b." },
    ]);
  });

  test("an exit-2 partial result carries the first diagnostic and never passes the unjudged", () => {
    const parsed = parseRulecheckResult(
      output({
        outcome: "error",
        exitCode: 2,
        partial: { reason: "evaluation-error", unevaluatedRuleIds: ["c"] },
        findings: [finding("a", "src/x.ts", 8)],
        diagnostics: [
          { ruleId: "c", message: "query failed to compile" },
          { ruleId: null, message: "second" },
        ],
      }),
    );
    expect(parsed?.error).toBe("c: query failed to compile");
    expect(parsed?.passed).toBe(1);
    expect(parsed?.failed).toBe(1);
    const stopped = parseRulecheckResult(
      output({ exitCode: 2, partial: { reason: "evaluation-error", unevaluatedRuleIds: ["c"] } }),
    );
    expect(stopped?.error).toBe("The scan stopped (evaluation-error) before 1 of 3 rules ran.");
  });

  test("a malformed line, a wrong version or no line shows the plain row", () => {
    expect(parseRulecheckResult('rulecheck-result: {"resultVersion":1,')).toBeNull();
    expect(parseRulecheckResult(output({ resultVersion: 2 }))).toBeNull();
    expect(parseRulecheckResult(output({ findings: [{ ruleId: "a" }] }))).toBeNull();
    expect(parseRulecheckResult("src/x.ts:8:3: [a] Fix a.\n")).toBeNull();
  });
});
