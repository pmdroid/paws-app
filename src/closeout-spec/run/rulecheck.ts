import { journalCaught } from "../../journal";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIFF_OUTPUT_BYTES, git, spawnArgv } from "./exec";

type RulecheckFinding = {
  path: string;
  line: number;
  column: number;
  ruleId: string;
  remediation: string;
};

export type RulecheckResult = {
  outcome: "clean" | "findings" | "unjudged";
  findings: RulecheckFinding[];
  findingsOmitted?: number;
  version: string | null;
  stderrTail: string;
  reason?: string;
};

/** The check id the agent's session lists Rulecheck under, and Paws carries when it reuses it. */
export const RULECHECK_CHECK_ID = "rulecheck";

/**
 * The `carried` entry that tells the checks command Paws reuses the agent's Rulecheck result. No
 * policy check id contains `:`, so carrying a policy check named `rulecheck` never skips it.
 */
export const RULECHECK_REUSED = "paws:rulecheck";

/** The digest of main's `.rulecheck` tree a recorded Rulecheck result was judged with. */
export function rulecheckTreeDigest(
  blobs: readonly { mode: string; object: string; path: string }[],
): string | undefined {
  if (!blobs.some((blob) => blob.path.startsWith(".rulecheck/rules/"))) return undefined;
  const lines = blobs
    .map((blob) => `${blob.mode} ${blob.object.toLowerCase()} ${blob.path}\n`)
    .sort();
  return createHash("sha256").update(lines.join("")).digest("hex");
}

/** The `.rulecheck` tree digest at `commit` in a local repository; undefined without rules. */
export async function localRulecheckDigest(
  repo: string,
  commit: string,
  env: Record<string, string>,
): Promise<string | undefined> {
  const listed = await git(repo, ["ls-tree", "-r", "-z", commit, "--", ".rulecheck"], env);
  if (!listed.ok) return undefined;
  const blobs = listed.stdout
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const [meta = "", path = ""] = record.split("\t");
      const [mode = "", , object = ""] = meta.split(" ");
      return { mode, object, path };
    });
  return rulecheckTreeDigest(blobs);
}

const RULECHECK_MISSING = "Rulecheck isn't installed; pin it in mise.toml";
const TIMEOUT_SECONDS = 600;
const STDERR_TAIL_CHARS = 2_000;
const FINDINGS_KEPT = 20;
const TEXT_KEPT = 300;

export async function runRulecheck(input: {
  repo: string;
  base: string;
  head: string;
  env: Record<string, string>;
  signal?: AbortSignal;
}): Promise<RulecheckResult | undefined> {
  const { repo, base, head, env, signal } = input;
  const capture = { signal, stderrTailBytes: STDERR_TAIL_CHARS * 4 };
  const run = async (cwd: string, args: string[]): Promise<string> => {
    const ran = await git(cwd, ["-c", "core.hooksPath=/dev/null", ...args], env);
    if (!ran.ok) throw new Error(`git ${args.join(" ")}: ${ran.stderr.trim()}`);
    return ran.stdout.toString("utf8");
  };
  let version: string | null = null;
  try {
    const rules = await run(repo, ["ls-tree", "--full-tree", base, "--", ".rulecheck/rules"]);
    if (!rules.startsWith("040000 tree ")) return undefined;
    const asked = await spawnArgv(
      ["rulecheck", "--version"],
      repo,
      env,
      30,
      undefined,
      undefined,
      capture,
    );
    if (signal?.aborted) return undefined;
    if (!asked.started) return unjudged(RULECHECK_MISSING, null, asked.stderr);
    version = asked.stdout.trim().replace(/^rulecheck\s+/, "") || null;
    const baseline = await run(repo, [
      "ls-tree",
      "--full-tree",
      base,
      "--",
      ".rulecheck/baseline.json",
    ]);
    const ran = await inWorktree(repo, head, run, async (worktree) => {
      await run(worktree, ["checkout", "--no-overlay", base, "--", ".rulecheck"]);
      await run(worktree, ["add", "-A", "--", ".rulecheck"]);
      const argv = ["rulecheck", "check", "--root", worktree, "--format", "json"];
      if (baseline) argv.push("--baseline", ".rulecheck/baseline.json");
      return spawnArgv(argv, worktree, env, TIMEOUT_SECONDS, undefined, DIFF_OUTPUT_BYTES, capture);
    });
    if (signal?.aborted) return undefined;
    if (!ran.started) return unjudged(RULECHECK_MISSING, version, ran.stderr);
    if (ran.timedOut)
      return unjudged(`Rulecheck ran past ${TIMEOUT_SECONDS} seconds`, version, ran.stderr);
    if (ran.exitCode === 2)
      return unjudged("Rulecheck couldn't judge this head", version, ran.stderr);
    if (ran.exitCode !== 0 && ran.exitCode !== 1)
      return unjudged(`Rulecheck stopped with exit ${ran.exitCode}`, version, ran.stderr);
    const findings = readFindings(ran.stdout);
    if (findings === undefined)
      return unjudged("Rulecheck's JSON result could not be read", version, ran.stderr);
    return {
      outcome: ran.exitCode === 0 ? "clean" : "findings",
      findings: findings.slice(0, FINDINGS_KEPT),
      ...(findings.length > FINDINGS_KEPT
        ? { findingsOmitted: findings.length - FINDINGS_KEPT }
        : {}),
      version,
      stderrTail: tail(ran.stderr),
    };
  } catch (error) {
    journalCaught(error, "rulecheck.runRulecheck", null);
    return unjudged(error instanceof Error ? error.message : String(error), version, "");
  }
}

async function inWorktree<T>(
  repo: string,
  head: string,
  run: (cwd: string, args: string[]) => Promise<string>,
  work: (worktree: string) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "closeout-rulecheck-"));
  const worktree = join(directory, "head");
  let added = false;
  try {
    await run(repo, ["worktree", "add", "--detach", worktree, head]);
    added = true;
    return await work(worktree);
  } finally {
    try {
      if (added) await run(repo, ["worktree", "remove", "--force", worktree]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

function readFindings(stdout: string): RulecheckFinding[] | undefined {
  try {
    const parsed = JSON.parse(stdout) as { findings?: unknown };
    if (!Array.isArray(parsed.findings)) return undefined;
    return parsed.findings.map((entry: Record<string, unknown>) => ({
      path: String(entry.path ?? "").slice(0, TEXT_KEPT),
      line: Number(entry.line ?? 0),
      column: Number(entry.column ?? 0),
      ruleId: String(entry.ruleId ?? "").slice(0, TEXT_KEPT),
      remediation: String(entry.remediation ?? "").slice(0, TEXT_KEPT),
    }));
  } catch (error) {
    journalCaught(error, "rulecheck.readFindings", null);
    return undefined;
  }
}

function unjudged(reason: string, version: string | null, stderr: string): RulecheckResult {
  return { outcome: "unjudged", findings: [], version, stderrTail: tail(stderr), reason };
}

function tail(text: string): string {
  return text.trimEnd().slice(-STDERR_TAIL_CHARS);
}
