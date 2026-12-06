import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";

type Finding = { path: string; line: number; column: number; ruleId: string; remediation: string };
type Baseline = { rules?: Record<string, { paths?: Record<string, number> }> };
type TestResult = {
  testResultVersion: 1;
  outcome: "pass" | "fail" | "error";
  fixtures: { total: number; passed: number };
  mismatches: {
    ruleId: string;
    fixture: number;
    path: string;
    expected: string;
    actual: string | null;
    message: string;
  }[];
  uncoveredRuleIds: string[];
  diagnostics: string[];
};

function run(command: string, args: string[], cwd: string) {
  const ran = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (ran.error) throw ran.error;
  return ran;
}

function git(repo: string, ...args: string[]): string {
  const ran = run("git", ["-c", "core.hooksPath=/dev/null", ...args], repo);
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr.trim()}`);
  return ran.stdout;
}

function hasRules(repo: string, sha: string): boolean {
  return git(repo, "ls-tree", "--full-tree", sha, "--", ".rulecheck/rules").startsWith("040000 ");
}

function readBaseline(repo: string, sha: string): string | null {
  const listed = git(repo, "ls-tree", "--full-tree", sha, "--", ".rulecheck/baseline.json");
  return listed ? git(repo, "show", `${sha}:.rulecheck/baseline.json`) : null;
}

function rulecheck(repo: string, command: string, sha: string, ...args: string[]) {
  return run("rulecheck", [command, "--root", repo, "--commit", sha, ...args], repo);
}

function inventory(repo: string, sha: string): Map<string, unknown> {
  if (!hasRules(repo, sha)) return new Map();
  const ran = rulecheck(repo, "list", sha, "--format", "json");
  if (ran.status !== 0) throw new Error(`rulecheck list at ${sha} failed: ${ran.stderr.trim()}`);
  const rules = (JSON.parse(ran.stdout) as { rules: { id: string }[] }).rules;
  return new Map(rules.map((rule) => [rule.id, rule]));
}

export function formatTestResult(result: TestResult): string[] {
  const detail = result.mismatches.map(
    ({ ruleId, fixture, path, expected, actual, message }) =>
      `[${ruleId}] fixture ${fixture} ${path}: expected ${expected}, got ${actual} — ${message}`,
  );
  if (result.uncoveredRuleIds.length)
    detail.push(`Rules without a positive fixture: ${result.uncoveredRuleIds.join(", ")}`);
  detail.push(...result.diagnostics);
  if (result.outcome === "pass")
    detail.push(`Fixtures: ${result.fixtures.passed} of ${result.fixtures.total} passed`);
  return detail;
}

function parseTestResult(stdout: string): TestResult | null | undefined {
  try {
    return JSON.parse(stdout) as TestResult | null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

function proposed(repo: string, head: string, scratch: string) {
  if (!hasRules(repo, head)) return { failures: [], detail: ["The head has no rules."] };
  const failures: string[] = [];
  const detail: string[] = [];
  const lines = (text: string) => (text.trim() ? text.trimEnd().split("\n") : []);
  let fixtures = rulecheck(repo, "test", head, "--strict-fixtures", "--format", "json");
  const testResult = parseTestResult(fixtures.stdout);
  if (fixtures.status !== null && fixtures.status !== 0 && testResult === undefined)
    fixtures = rulecheck(repo, "test", head, "--strict-fixtures");
  if (fixtures.status !== 0)
    failures.push(`rulecheck test exited ${fixtures.status ?? fixtures.signal}`);
  if (testResult?.testResultVersion === 1) detail.push(...formatTestResult(testResult));
  else if (fixtures.status !== 0) detail.push(...lines(fixtures.stdout + fixtures.stderr));
  const args = ["--format", "json"];
  const baseline = readBaseline(repo, head);
  if (baseline !== null) {
    writeFileSync(join(scratch, "baseline.json"), baseline);
    args.push("--baseline", join(scratch, "baseline.json"), "--strict-baseline");
  }
  const checked = rulecheck(repo, "check", head, ...args);
  if (checked.status !== 0) {
    failures.push(`rulecheck check exited ${checked.status ?? checked.signal}`);
    detail.push(...lines(checked.stderr));
    const result = checked.stdout.trim() ? JSON.parse(checked.stdout) : {};
    for (const { path, line, column, ruleId, remediation } of (result.findings ?? []) as Finding[])
      detail.push(`${path}:${line}:${column}: [${ruleId}] ${remediation}`);
  }
  return { failures, detail };
}

function ruleDiff(repo: string, base: string, head: string): string[] {
  const before = inventory(repo, base);
  const after = inventory(repo, head);
  const lines: string[] = [];
  for (const [id, rule] of after) {
    if (!before.has(id)) lines.push(`ADDED ${id}`);
    else if (!isDeepStrictEqual(before.get(id), rule)) lines.push(`CHANGED ${id}`);
  }
  for (const id of before.keys()) if (!after.has(id)) lines.push(`REMOVED ${id}`);
  return lines;
}

function grownAllowances(repo: string, base: string, head: string): string[] {
  const parse = (text: string | null) => (text === null ? {} : (JSON.parse(text) as Baseline));
  const before = parse(readBaseline(repo, base)).rules ?? {};
  const after = parse(readBaseline(repo, head)).rules ?? {};
  const lines: string[] = [];
  for (const [ruleId, { paths = {} }] of Object.entries(after)) {
    for (const [path, count] of Object.entries(paths)) {
      const was = before[ruleId]?.paths?.[path] ?? 0;
      if (count > was) lines.push(`${path} [${ruleId}] ${was} → ${count}`);
    }
  }
  return lines;
}

export function formatProbeResult(result?: {
  failures: string[];
  detail?: string[];
  rules?: string[];
  allowances?: string[];
}) {
  if (!result) return { output: "This change does not touch .rulecheck.", exitCode: 0 };
  const { failures, detail = [], rules = [], allowances = [] } = result;
  return {
    exitCode: failures.length > 0 ? 1 : 0,
    output: [
      failures.length > 0
        ? `The proposed rules fail on this head: ${failures.join("; ")}.`
        : "The proposed rules pass on this head.",
      ...detail,
      "Rule changes:",
      ...rules,
      "Baseline allowances that grew:",
      ...allowances,
    ].join("\n"),
  };
}

function main(repo: string, base: string, head: string) {
  if (!git(repo, "diff", "--name-only", base, head, "--", ".rulecheck").trim())
    return formatProbeResult();
  const scratch = mkdtempSync(join(tmpdir(), "closeout-rulecheck-change-"));
  try {
    return formatProbeResult({
      ...proposed(repo, head, scratch),
      rules: ruleDiff(repo, base, head),
      allowances: grownAllowances(repo, base, head),
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function runCli(): number {
  const { base, head, repo } = parseArgs({
    options: { base: { type: "string" }, head: { type: "string" }, repo: { type: "string" } },
  }).values;
  const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
  if (!base || !head || !repo || !sha.test(base) || !sha.test(head))
    throw new Error("usage: rulecheck-change.ts --base <sha> --head <sha> --repo <checkout>");
  const { output, exitCode } = main(resolve(repo), base, head);
  console.log(output);
  return exitCode;
}

if (import.meta.main) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`The proposed rules fail on this head: ${message}`);
    process.exitCode = 1;
  }
}
