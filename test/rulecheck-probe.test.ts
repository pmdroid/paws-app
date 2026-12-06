import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const probe = resolve(import.meta.dir, "../.agents/probes/rulecheck-change.ts");

test.each([0, 1, 2, null])("rulecheck probe with rulecheck status %s", (status) => {
  const directory = mkdtempSync(join(tmpdir(), "test-rulecheck-probe-"));
  const repo = join(directory, "repo");
  const bin = join(directory, "bin");

  function git(...args: string[]) {
    const ran = Bun.spawnSync(["git", "-C", repo, ...args]);
    if (ran.exitCode !== 0) throw new Error(ran.stderr.toString());
    return ran.stdout.toString().trim();
  }

  function write(path: string, value: string) {
    const file = join(repo, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  }

  function commit(message: string) {
    git("add", "-A");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", message);
    return git("rev-parse", "HEAD");
  }

  try {
    mkdirSync(repo);
    git("init");
    write("candidate.ts", "main");
    const noRules = commit("No rules");
    write(".rulecheck/rules/x.rule.ts", "main rule");
    write(".rulecheck/baseline.json", "{}");
    const main = commit("Add rules");
    write("candidate.ts", "candidate");
    write(".rulecheck/rules/x.rule.ts", "head rule");
    write(".rulecheck/rules/y.rule.ts", "extra rule");
    write(".rulecheck/baseline.json", '{"rules":{}}');
    const head = commit("Change files and rules");
    write("candidate.ts", "uncommitted");

    const findings =
      status === 1
        ? [
            {
              path: "candidate.ts",
              line: 8,
              column: 3,
              ruleId: "x",
              remediation: "Use x.",
              message: "x missing",
            },
          ]
        : [];
    const result = {
      outcome: status === 2 ? "error" : status === 1 ? "findings" : "clean",
      exitCode: status,
      tools: {},
      policy: {},
      findings,
      partial: status === 2,
    };
    mkdirSync(bin);
    writeFileSync(
      join(bin, "rulecheck"),
      `#!/bin/sh
set -eu
[ "$2" = --root ] && [ "$3" = "$PWD" ] && [ "$4" = --commit ] || exit 99
if [ "$1" = list ]; then echo '{"rules":[]}'; exit 0; fi
if [ "$1" = test ]; then [ "$5" = "$TEST_HEAD" ] && [ "$6" = --strict-fixtures ]; exit $?; fi
[ "$1" = check ] && [ "$5" = "$TEST_HEAD" ] && [ "$6" = --format ] && [ "$7" = json ] || exit 99
[ "$8" = --baseline ] && [ "$(cat "$9")" = '{"rules":{}}' ] && [ "\${10}" = --strict-baseline ] || exit 99
printf '%s\n' "$TEST_RESULT"
if [ "$TEST_STATUS" -eq 2 ]; then
  printf '%s\n' 'fixture diagnostic' >&2
fi
exit "$TEST_STATUS"
`,
      { mode: 0o755 },
    );
    const ran = Bun.spawnSync(
      [
        process.execPath,
        probe,
        "--base",
        status === null ? noRules : main,
        "--head",
        status === null ? noRules : head,
        "--repo",
        ".",
      ],
      {
        cwd: repo,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          TEST_HEAD: head,
          TEST_STATUS: String(status ?? 99),
          TEST_RESULT: JSON.stringify(result, null, 2),
        },
      },
    );

    const lines = ran.stdout.toString().trimEnd().split("\n");
    expect(lines).toEqual(
      status === null
        ? ["This change does not touch .rulecheck."]
        : [
            status === 0
              ? "The proposed rules pass on this head."
              : `The proposed rules fail on this head: rulecheck check exited ${status}.`,
            ...(status === 1 ? ["candidate.ts:8:3: [x] Use x."] : []),
            ...(status === 2 ? ["fixture diagnostic"] : []),
            "Rule changes:",
            "Baseline allowances that grew:",
          ],
    );
    expect(ran.exitCode).toBe(status === 2 ? 1 : (status ?? 0));
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(git("status", "--porcelain")).toBe("M candidate.ts");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
