import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

type Result = {
  findings: {
    path: string;
    line: number;
    column: number;
    ruleId: string;
    remediation: string;
  }[];
};

function git(cwd: string, ...args: string[]): string {
  const ran = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (ran.error) throw ran.error;
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr.trim()}`);
  return ran.stdout;
}

function check(repo: string, base: string, head: string): number {
  const rules = git(repo, "ls-tree", "--full-tree", base, "--", ".rulecheck/rules");
  if (!rules.startsWith("040000 tree ")) {
    console.log("no rules on main");
    return 0;
  }
  const baseline = git(repo, "ls-tree", "--full-tree", base, "--", ".rulecheck/baseline.json");
  const directory = mkdtempSync(join(tmpdir(), "closeout-rulecheck-"));
  const worktree = join(directory, "head");
  let added = false;
  let ran;
  try {
    git(repo, "worktree", "add", "--detach", worktree, head);
    added = true;
    git(worktree, "checkout", "--no-overlay", base, "--", ".rulecheck");
    git(worktree, "add", "-A", "--", ".rulecheck");
    const args = ["check", "--root", worktree, "--format", "json"];
    if (baseline) args.push("--baseline", ".rulecheck/baseline.json");
    ran = spawnSync("rulecheck", args, {
      cwd: worktree,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    try {
      if (added) git(repo, "worktree", "remove", "--force", worktree);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  if (ran.error) throw ran.error;
  if (ran.status === 2) {
    console.log("rulecheck couldn't judge this head:");
    if (ran.stderr.trim()) console.log(ran.stderr.trimEnd());
  } else if (ran.status !== 0 && ran.status !== 1) {
    throw new Error(`rulecheck stopped with ${ran.signal ?? ran.status}: ${ran.stderr.trim()}`);
  }

  if (ran.status === 2 && !ran.stdout.trim()) return 2;
  const result = JSON.parse(ran.stdout) as Result;
  for (const { path, line, column, ruleId, remediation } of result.findings) {
    console.log(`${path}:${line}:${column}: [${ruleId}] ${remediation}`);
  }
  console.log(`rulecheck-result: ${JSON.stringify(result)}`);
  return ran.status;
}

try {
  const { base, head, repo } = parseArgs({
    options: { base: { type: "string" }, head: { type: "string" }, repo: { type: "string" } },
  }).values;
  const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
  if (!base || !head || !repo || !sha.test(base) || !sha.test(head)) {
    throw new Error("usage: rulecheck.ts --base <sha> --head <sha> --repo <checkout>");
  }
  process.exitCode = check(resolve(repo), base, head);
} catch (error) {
  console.log("rulecheck couldn't judge this head:");
  console.log(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
