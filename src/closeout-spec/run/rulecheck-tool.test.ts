import { expect, test } from "bun:test";
import { rulecheckRunner as runner } from "./rulecheck-tool";

const command = {
  started: true,
  exitCode: 0,
  timedOut: false,
  truncated: false,
  stdout: JSON.stringify({ findings: [] }),
  stderr: "",
};
const finding = {
  path: "src/a.ts",
  ruleId: "R",
  line: 3,
  column: 1,
  severity: "P2" as const,
  remediation: "Use waitFor.",
};

test("asks Rulecheck for its version and for JSON findings, also with a proposed baseline", () => {
  expect(runner.versionArgs()).toEqual(["rulecheck", "--version"]);
  expect(runner.version({ ...command, stdout: "rulecheck 0.4.0\n" })).toBe("0.4.0");
  expect(runner.args("a b")).toEqual(["rulecheck", "check", "--root", "a b", "--format", "json"]);
  expect(runner.args("a b", "new baseline")).toEqual([
    ...runner.args("a b"),
    "--baseline",
    "new baseline",
  ]);
  expect(runner.result(command, "0.4.0", 600).outcome).toBe("clean");
});

test("missing, cancelled, timed out, unreadable and contradictory reports cannot pass", () => {
  for (const failure of [
    { started: false },
    { exitCode: null },
    { timedOut: true },
    { truncated: true },
    { stdout: "" },
    { stdout: "{}" },
    { stdout: JSON.stringify({ resultVersion: 2, findings: [] }) },
    { stdout: JSON.stringify({ exitCode: 2, findings: [] }) },
    { stdout: JSON.stringify({ outcome: "error", findings: [] }) },
    { stdout: "{bad" },
    { exitCode: 2 },
    { exitCode: 1 },
    { stdout: JSON.stringify({ findings: [finding] }) },
    { exitCode: 1, stdout: JSON.stringify({ findings: [{ ...finding, line: -1 }] }) },
  ])
    expect(runner.result({ ...command, ...failure }, "0.4.0", 600).outcome).toBe("unjudged");
  for (const failure of [
    { started: false },
    { exitCode: 1 },
    { stdout: "" },
    { truncated: true },
    { timedOut: true },
  ])
    expect(runner.version({ ...command, ...failure })).toMatchObject({ outcome: "unjudged" });
});

test("preserves severity and remediation, caps findings, fields and diagnostics", () => {
  const findings = [
    finding,
    ...Array.from({ length: 22 }, () => ({ ...finding, remediation: "x".repeat(400) })),
  ];
  const result = runner.result(
    { ...command, exitCode: 1, stdout: JSON.stringify({ findings }), stderr: "z".repeat(3000) },
    "0.4.0",
    600,
  );
  expect(result).toMatchObject({ outcome: "findings", findingsOmitted: 3, version: "0.4.0" });
  expect(result.findings).toHaveLength(20);
  expect(result.findings[0]).toEqual(finding);
  expect(runner.remediation(result.findings[0]!)).toBe("src/a.ts:3:1 [R] Use waitFor.");
  expect(result.findings[1]?.remediation).toHaveLength(300);
  expect(result.stderrTail).toHaveLength(2000);
  expect(runner.output(result)).toContain("3 more findings.");
});
