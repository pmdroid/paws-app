import { rulecheckRunner, type RulecheckResult } from "../../plugins";
import { journalCaught } from "../../journal";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DIFF_OUTPUT_BYTES, git, spawnArgv } from "./exec";

export type { RulecheckResult } from "../../plugins";

export const RULECHECK_CHECK_ID = "rulecheck";

export function rulecheckPasses(result: RulecheckResult, mode: "shadow" | "enforce"): boolean {
  return mode === "shadow" || result.outcome === "clean" || result.baselineAllowed === true;
}

export const RULECHECK_REUSED = "paws:rulecheck";

export function rulecheckTreeDigest(
  blobs: readonly { mode: string; object: string; path: string }[],
): string | undefined {
  if (!blobs.some((blob) => blob.path.startsWith(".rulecheck/rules/"))) return undefined;
  const lines = blobs
    .map((blob) => `${blob.mode} ${blob.object.toLowerCase()} ${blob.path}\n`)
    .sort();
  return createHash("sha256").update(lines.join("")).digest("hex");
}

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

const TIMEOUT_SECONDS = 600;
const STDERR_TAIL_CHARS = 2_000;
const BASELINE_PATH = ".rulecheck/baseline.json";

export async function runRulecheck(input: {
  repo: string;
  base: string;
  head: string;
  env: Record<string, string>;
  mode?: "shadow" | "enforce";
  signal?: AbortSignal;
}): Promise<RulecheckResult | undefined> {
  const { repo, base, head, env, signal } = input;
  if (head === base) return undefined;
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
      rulecheckRunner.versionArgs(),
      repo,
      env,
      30,
      undefined,
      undefined,
      capture,
    );
    if (signal?.aborted) return undefined;
    const tool = rulecheckRunner.version(asked);
    if (typeof tool !== "string") return tool;
    version = tool;
    const baselineAt = (commit: string) =>
      run(repo, ["ls-tree", "--full-tree", commit, "--", BASELINE_PATH]);
    const baseline = await baselineAt(base);
    const proposedBaseline = async (file: string): Promise<boolean> => {
      const proposed = await baselineAt(head);
      if (!/^100(644|755) blob /.test(proposed) || proposed === baseline) return false;
      const fork = (await run(repo, ["merge-base", base, head])).trim();
      if (proposed === (await baselineAt(fork))) return false;
      const content = await git(repo, ["cat-file", "blob", `${head}:${BASELINE_PATH}`], env);
      if (!content.ok) return false;
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content.stdout));
      await writeFile(file, content.stdout);
      return true;
    };
    const scanned = await inWorktree(repo, head, run, async (worktree) => {
      await run(worktree, ["checkout", "--no-overlay", base, "--", ".rulecheck"]);
      await run(worktree, ["add", "-A", "--", ".rulecheck"]);
      const check = async (file?: string) => {
        const ran = await spawnArgv(
          rulecheckRunner.args(worktree, file),
          worktree,
          env,
          TIMEOUT_SECONDS,
          undefined,
          DIFF_OUTPUT_BYTES,
          capture,
        );
        return rulecheckRunner.result(ran, tool, TIMEOUT_SECONDS);
      };
      const result = await check(baseline ? BASELINE_PATH : undefined);
      if (input.mode === "enforce" && result.outcome === "findings") {
        try {
          const file = join(dirname(worktree), "baseline.json");
          if (
            !signal?.aborted &&
            (await proposedBaseline(file)) &&
            (await check(file)).outcome === "clean"
          )
            return { ...result, baselineAllowed: true as const };
        } catch (error) {
          journalCaught(error, "rulecheck.headBaseline", null);
        }
      }
      return result;
    });
    return signal?.aborted ? undefined : scanned;
  } catch (error) {
    journalCaught(error, "rulecheck.runRulecheck", null);
    return rulecheckRunner.unjudged(
      error instanceof Error ? error.message : String(error),
      version,
      "",
    );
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
