import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const probe = resolve(import.meta.dir, "../.agents/probes/rulecheck-change.ts");

const FAKE = `#!/bin/sh
command="$1"; shift
while [ "$#" -gt 0 ]; do
  case "$1" in
    --root) root="$2"; shift ;;
    --commit) commit="$2"; shift ;;
    --baseline) baseline="$2"; shift ;;
    --strict-baseline) strict=1 ;;
  esac; shift
done
case "$command" in
  test) [ "$FAKE_TEST_STATUS" -eq 0 ] || echo "fixture x/bad.ts expected a violation"; exit "$FAKE_TEST_STATUS" ;;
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

function probeOutput(base: string, head: string, testStatus = 0) {
  const PATH = `${directory}:${process.env.PATH}`;
  const env = { ...process.env, PATH, FAKE_TEST_STATUS: String(testStatus) };
  const argv = [process.execPath, probe, "--base", base, "--head", head, "--repo", repo];
  const ran = Bun.spawnSync(argv, { cwd: directory, env });
  return { lines: ran.stdout.toString().trimEnd().split("\n"), exitCode: ran.exitCode };
}

test("a head that adds a rule lists it and waits for approval", () => {
  const base = commit(["x"], { "a.ts": 1 });
  const head = commit(["x", "y"], { "a.ts": 1 });
  const { lines, exitCode } = probeOutput(base, head);
  expect(lines[0]).toBe("The proposed rules pass on this head.");
  expect(lines.filter((line) => /^(ADDED|REMOVED|CHANGED) /.test(line))).toEqual(["ADDED y"]);
  expect(exitCode).toBe(1);
});

test("a head that raises a baseline count shows the growth and waits for approval", () => {
  const base = commit(["x"], { "a.ts": 1, "b.ts": 4 });
  const head = commit(["x"], { "a.ts": 3, "b.ts": 2, "c.ts": 1 });
  const { lines, exitCode } = probeOutput(base, head);
  expect(lines[0]).toBe("The proposed rules pass on this head.");
  const grown = lines.slice(lines.indexOf("Baseline allowances that grew:") + 1, -1);
  expect(grown).toEqual(["a.ts [x] 1 → 3", "c.ts [x] 0 → 1"]);
  expect(exitCode).toBe(1);
});

test("failing fixtures are named on the first line", () => {
  const base = commit(["x"], { "a.ts": 1 });
  const head = commit(["x"], { "a.ts": 2 });
  const { lines, exitCode } = probeOutput(base, head, 1);
  expect(lines[0]).toBe("The proposed rules fail on this head: rulecheck test exited 1.");
  expect(lines[1]).toBe("fixture x/bad.ts expected a violation");
  expect(exitCode).toBe(1);
});

test("a change outside .rulecheck passes", () => {
  const base = commit(["x"], { "a.ts": 1 });
  const { lines, exitCode } = probeOutput(base, commit(["x"], { "a.ts": 1 }));
  expect(lines).toEqual(["This change does not touch .rulecheck."]);
  expect(exitCode).toBe(0);
});
