import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { throwawayEnvironment } from "./throwaway-environment";

const repo = resolve(import.meta.dir, "..");
const proofs = join(repo, "test/proofs");
const evidence = resolve(process.env.PAWS_EVIDENCE_DIR ?? join(repo, "proof-evidence"));
const args = process.argv.slice(2);
const USAGE = "Usage: bun run verify:proof [--changed <base>] [--shard <index>/<count>] [name…]";

function option(flag: string): string | undefined {
  const at = args.indexOf(flag);
  if (at < 0) return undefined;
  const [, value] = args.splice(at, 2);
  if (!value) throw new Error(USAGE);
  return value;
}

const base = option("--changed");
const shard = option("--shard");
const [, shardIndex, shardCount] = shard?.match(/^([1-9]\d*)\/([1-9]\d*)$/)?.map(Number) ?? [];
if (shard && (!shardIndex || !shardCount || shardIndex > shardCount)) throw new Error(USAGE);
const named = args;
const all = readdirSync(proofs)
  .filter((file) => file.endsWith(".ts") && file !== "harness.ts")
  .map((file) => file.slice(0, -3))
  .sort();
for (const name of named) if (!all.includes(name)) throw new Error(`No proof scenario ${name}`);

type Assertion = { name: string; passed: boolean; observed: unknown };

const LOG_BUNDLE_BYTES = 64 * 1024;
const CALL_SECTIONS = ["## Linear activity", "## Linear issue changes", "## GitHub calls"];

function forLog(markdown: string): string {
  if (Buffer.byteLength(markdown) <= LOG_BUNDLE_BYTES) return markdown;
  return markdown
    .split(/\n(?=## )/)
    .map((section) => {
      const [heading = "", ...rows] = section.split("\n");
      if (!CALL_SECTIONS.includes(heading)) return section;
      const cut = rows.filter((row) => row.startsWith("- ")).length;
      return `${heading}\n- ${cut} cut to keep the log under 64 KB\n`;
    })
    .join("\n");
}

function git(...command: string[]) {
  const result = Bun.spawnSync(["git", ...command], { cwd: repo });
  if (result.exitCode !== 0) throw new Error(`git ${command.join(" ")}: ${result.stderr}`);
  return result.stdout.toString().split("\n").filter(Boolean);
}

async function covered(name: string, changed: string[]) {
  const { covers } = (await import(join(proofs, `${name}.ts`))).default as { covers: string[] };
  return covers.some((glob) => changed.some((file) => new Bun.Glob(glob).match(file)));
}

const configuredConcurrency = Number(process.env.PAWS_PROOF_CONCURRENCY);
const concurrency =
  Number.isSafeInteger(configuredConcurrency) && configuredConcurrency > 0
    ? configuredConcurrency
    : Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));
let selected = named.length > 0 ? [...new Set(named)] : all;
if (base) {
  const since = git("merge-base", base, "HEAD")[0]!;
  const changed = [
    ...git("diff", "--name-only", since),
    ...git("ls-files", "--others", "--exclude-standard"),
  ];
  const matches = await Promise.all(selected.map((name) => covered(name, changed)));
  selected = selected.filter((_, index) => matches[index]);
}
// Why: Scenarios with a shared first word are alike and take about as long, so each shard gets some of each kind.
if (shardIndex && shardCount)
  selected = selected.filter((_, index) => index % shardCount === shardIndex - 1);
console.log(
  `${selected.length > 0 ? `Proof scenarios: ${selected.join(", ")}` : "No proof scenario covers these paths"}\nEvidence: ${evidence}`,
);
mkdirSync(evidence, { recursive: true });
async function runScenario(name: string) {
  const bundle = join(evidence, `proof-${name}`);
  rmSync(`${bundle}.md`, { force: true });
  rmSync(`${bundle}.json`, { force: true });
  const { root, home, env } = throwawayEnvironment();
  const startedAt = performance.now();
  const child = Bun.spawn([process.execPath, "--no-env-file", "scripts/run-proof.ts", name], {
    cwd: repo,
    env: { ...env, PAWS_EVIDENCE_DIR: evidence },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  clearTimeout(timer);
  const seconds = Math.round((performance.now() - startedAt) / 1000);
  rmSync(home, { recursive: true, force: true });
  const markdown = existsSync(`${bundle}.md`) ? readFileSync(`${bundle}.md`, "utf8") : undefined;
  const passed = exit === 0 && markdown !== undefined;
  console.log(
    [
      `${passed ? "PASS" : "FAIL"} ${name} (${seconds} s, ${root})`,
      stdout.trimEnd(),
      stderr.trimEnd(),
      markdown === undefined ? "" : forLog(markdown),
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return { passed, unbundled: exit === 0 && markdown === undefined };
}
const queue = selected.entries();
const results: Awaited<ReturnType<typeof runScenario>>[] = [];
await Promise.all(
  Array.from({ length: Math.min(concurrency, selected.length) }, async () => {
    for (const [index, name] of queue) results[index] = await runScenario(name);
  }),
);
const failed = selected.filter((_, index) => !results[index]!.passed);
for (const [index, name] of selected.entries()) {
  const result = results[index]!;
  if (result.passed) continue;
  if (result.unbundled) {
    console.error(`FAIL ${name}: no proof bundle`);
    continue;
  }
  const bundle = join(evidence, `proof-${name}.json`);
  const { assertions = [] } = existsSync(bundle)
    ? (JSON.parse(readFileSync(bundle, "utf8")) as { assertions?: Assertion[] })
    : {};
  const missed = assertions.filter((entry) => !entry.passed);
  console.error(
    `FAIL ${name}${missed.length === 0 ? ": the scenario stopped before its result" : ""}`,
  );
  for (const entry of missed)
    console.error(`  ${entry.name}: ${JSON.stringify(entry.observed)?.slice(0, 500)}`);
}
process.exitCode = failed.length > 0 ? 1 : 0;
