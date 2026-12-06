import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { formatProbeResult, formatTestResult } from "../.agents/probes/rulecheck-change";

const probe = resolve(import.meta.dir, "../.agents/probes/rulecheck-change.ts");
const failingResult = readFileSync(
  join(import.meta.dir, "fixtures/rulecheck-test-fail.json"),
  "utf8",
);
const passingResult = readFileSync(
  join(import.meta.dir, "fixtures/rulecheck-test-pass.json"),
  "utf8",
);

const FAKE = `#!/bin/sh
command="$1"; shift
while [ "$#" -gt 0 ]; do
  case "$1" in
    --root) root="$2"; shift ;;
    --commit) commit="$2"; shift ;;
    --baseline) baseline="$2"; shift ;;
    --strict-baseline) strict=1 ;;
    --format) format="$2"; shift ;;
  esac; shift
done
case "$command" in
  test)
    if [ "$format" = json ]; then
      if [ -n "$FAKE_TEST_RESULT" ]; then
        printf '%s\n' "$FAKE_TEST_RESULT"
        exit "$FAKE_TEST_STATUS"
      fi
      echo 'unexpected argument "--format"'
      exit 2
    fi
    if [ "$FAKE_TEST_STATUS" -ne 0 ]; then
      echo "fixture x/bad.ts expected a violation"
      echo "1 fixture failed" >&2
    fi
    exit "$FAKE_TEST_STATUS" ;;
  check) [ "$strict" = 1 ] || exit 98
    git -C "$root" show "$commit:.rulecheck/baseline.json" | cmp -s "$baseline" - || exit 98
    echo '{"findings":[]}' ;;
  list) git -C "$root" show "$commit:.rulecheck/inventory.json" ;;
esac
`;

let directory: string;
let repo: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "test-rulecheck-change-"));
  repo = join(directory, "repo");
  mkdirSync(join(repo, ".rulecheck/rules"), { recursive: true });
  writeFileSync(join(directory, "rulecheck"), FAKE, { mode: 0o755 });
  git("init");
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

function git(...args: string[]) {
  const ran = Bun.spawnSync([
    "git",
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@t",
    "-C",
    repo,
    ...args,
  ]);
  if (ran.exitCode !== 0) throw new Error(ran.stderr.toString());
  return ran.stdout.toString().trim();
}

function commit(rules: string[], counts: Record<string, number>) {
  for (const id of rules) writeFileSync(join(repo, `.rulecheck/rules/${id}.rule.ts`), id);
  const inventory = { rules: rules.map((id) => ({ id, kind: "text" })) };
  writeFileSync(join(repo, ".rulecheck/inventory.json"), JSON.stringify(inventory));
  writeFileSync(
    join(repo, ".rulecheck/baseline.json"),
    JSON.stringify({ rules: { x: { paths: counts } } }),
  );
  git("add", "-A");
  git("commit", "--allow-empty", "-m", "rules");
  return git("rev-parse", "HEAD");
}

function probeOutput(base: string, head: string, testStatus = 0, testResult = "") {
  const PATH = `${directory}:${process.env.PATH}`;
  const env = {
    ...process.env,
    PATH,
    FAKE_TEST_STATUS: String(testStatus),
    FAKE_TEST_RESULT: testResult,
  };
  const argv = [process.execPath, probe, "--base", base, "--head", head, "--repo", repo];
  const ran = Bun.spawnSync(argv, { cwd: directory, env });
  return { lines: ran.stdout.toString().trimEnd().split("\n"), exitCode: ran.exitCode };
}

test("a head that adds a passing rule lists it and passes", () => {
  const base = commit(["x"], { "a.ts": 1 });
  const head = commit(["x", "y"], { "a.ts": 1 });
  const { lines, exitCode } = probeOutput(base, head, 0, passingResult);
  expect(lines.slice(0, 2)).toEqual([
    "The proposed rules pass on this head.",
    "Fixtures: 2 of 2 passed",
  ]);
  expect(lines.filter((line) => /^(ADDED|REMOVED|CHANGED) /.test(line))).toEqual(["ADDED y"]);
  expect(exitCode).toBe(0);
  const result = formatProbeResult({ failures: [], rules: ["ADDED y"] });
  expect(result.output).toContain("ADDED y");
  expect(result.exitCode).toBe(0);
});

test("a head that raises a baseline count shows the growth and passes", () => {
  const base = commit(["x"], { "a.ts": 1, "b.ts": 4 });
  const head = commit(["x"], { "a.ts": 3, "b.ts": 2, "c.ts": 1 });
  const { lines, exitCode } = probeOutput(base, head);
  expect(lines[0]).toBe("The proposed rules pass on this head.");
  const grown = lines.slice(lines.indexOf("Baseline allowances that grew:") + 1);
  expect(grown).toEqual(["a.ts [x] 1 → 3", "c.ts [x] 0 → 1"]);
  expect(exitCode).toBe(0);
});

test("legacy rulecheck retries without --format and reports the text and retry exit code", () => {
  const base = commit(["x"], { "a.ts": 1 });
  const head = commit(["x"], { "a.ts": 2 });
  const { lines, exitCode } = probeOutput(base, head, 1);
  expect(lines[0]).toBe("The proposed rules fail on this head: rulecheck test exited 1.");
  expect(lines[1]).toBe("fixture x/bad.ts expected a violation");
  expect(lines[2]).toBe("1 fixture failed");
  expect(exitCode).toBe(1);
  expect(formatProbeResult({ failures: ["rulecheck test exited 1"] }).exitCode).toBe(1);
});

test("a failing JSON result names both mismatches and the uncovered rule", () => {
  const base = commit(["x"], { "a.ts": 1 });
  const head = commit(["x"], { "a.ts": 2 });
  const { lines, exitCode } = probeOutput(base, head, 1, failingResult);
  const detail = formatTestResult(JSON.parse(failingResult));
  expect(detail).toEqual([
    "[config/no-legacy-mode] fixture 1 config/app.toml: expected a violation at 1:1, got a violation at 1:2 — config/app.toml:1:2: [config/no-legacy-mode] fixture 1 expected a violation at 1:1, found a violation at 1:2. Use a supported value. Update the rule or fixture.",
    "[config/no-old-cache] fixture 1 config/cache.toml: expected a violation at 1:1, got a violation at 1:2 — config/cache.toml:1:2: [config/no-old-cache] fixture 1 expected a violation at 1:1, found a violation at 1:2. Use a supported value. Update the rule or fixture.",
    "Rules without a positive fixture: config/no-deprecated-port",
  ]);
  expect(lines.slice(0, 4)).toEqual([
    "The proposed rules fail on this head: rulecheck test exited 1.",
    ...detail,
  ]);
  expect(exitCode).toBe(1);
});

test("JSON diagnostics each get their own line", () => {
  const result = JSON.parse(failingResult);
  result.diagnostics = ["Unable to read policy.", "Verify the policy path."];
  expect(formatTestResult(result).slice(-2)).toEqual(result.diagnostics);
});

test("a change outside .rulecheck passes", () => {
  const { output, exitCode } = formatProbeResult();
  expect(output).toBe("This change does not touch .rulecheck.");
  expect(exitCode).toBe(0);
});
