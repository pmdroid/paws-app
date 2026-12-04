import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { workloads, type Timing, type Workload } from "./bench-closeout-sample";
import { throwawayEnvironment } from "./throwaway-environment";

export function isRegression(baseMs: number, candidateMs: number): boolean {
  const rise = candidateMs - baseMs;
  return rise > baseMs * 0.2 && rise > 60_000;
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return (values[middle]! + values[Math.floor((values.length - 1) / 2)]!) / 2;
}

async function command(args: string[], cwd: string, env = process.env) {
  const process = Bun.spawn(args, { cwd, env, stderr: "inherit" });
  const stdout = await new Response(process.stdout).text();
  const exit = await process.exited;
  if (exit !== 0) throw new Error(`${args.join(" ")} exited ${exit}\n${stdout}`);
  return stdout.trim();
}

async function runSample(repo: string, workload: Workload): Promise<Timing> {
  const { root, env } = throwawayEnvironment();
  try {
    const result = join(root, "timing.json");
    await command(
      [process.execPath, "--no-env-file", "scripts/bench-closeout-sample.ts", workload, result],
      repo,
      env,
    );
    return (await Bun.file(result).json()) as Timing;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    options: { base: { type: "string" }, samples: { type: "string", default: "5" } },
  });
  const count = Number(values.samples);
  if (!Number.isSafeInteger(count) || count < 1)
    throw new Error("--samples must be a positive integer");

  const repo = resolve(import.meta.dir, "..");
  const evidence = resolve(process.env.PAWS_EVIDENCE_DIR ?? join(repo, "proof-evidence"));
  const revision = (ref: string) =>
    command(["git", "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], repo);
  const candidate = await revision("HEAD");
  const base = values.base === undefined ? null : await revision(values.base);
  const scratch = mkdtempSync(join(tmpdir(), "paws-bench-closeout-"));
  try {
    const baseline = join(scratch, "base");
    if (base) {
      const clone = join(scratch, "repo");
      await command(["git", "clone", "--quiet", "--shared", "--no-checkout", repo, clone], repo);
      await command(["git", "worktree", "add", "--quiet", "--detach", baseline, base], clone);
      await Bun.write(
        join(baseline, "scripts/bench-closeout-sample.ts"),
        Bun.file(join(repo, "scripts/bench-closeout-sample.ts")),
      );
      const lock = await Bun.file(join(baseline, "bun.lock")).text();
      if (lock === (await Bun.file(join(repo, "bun.lock")).text())) {
        symlinkSync(join(repo, "node_modules"), join(baseline, "node_modules"), "dir");
      } else {
        const { root, env } = throwawayEnvironment();
        try {
          await command(
            [process.execPath, "--no-env-file", "install", "--frozen-lockfile"],
            baseline,
            env,
          );
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    }

    const results = [];
    const lines = [
      "# Closeout benchmark",
      "",
      `Candidate: \`${candidate}\``,
      ...(base ? [`Base: \`${base}\``] : []),
      `Samples per revision and workload: ${count}`,
      "",
      "| Workload | Dispatch to | Candidate median (s) | Base median (s) | Change (s) | Regression |",
      "| --- | --- | ---: | ---: | ---: | --- |",
    ];
    const seconds = (ms: number) => (ms / 1000).toFixed(3);
    for (const workload of workloads) {
      const samples: Timing[] = [];
      const baseSamples: Timing[] = [];
      for (let i = 0; i < count; i++) {
        console.log(`${workload}: sample ${i + 1}/${count}`);
        if (base && i % 2 === 0) baseSamples.push(await runSample(baseline, workload));
        samples.push(await runSample(repo, workload));
        if (base && i % 2 !== 0) baseSamples.push(await runSample(baseline, workload));
      }
      const metrics = (["acceptedMs", "mergedMs"] as const).map((metric) => {
        const candidateMs = median(samples.map((s) => s[metric]));
        const baseMs = base ? median(baseSamples.map((s) => s[metric])) : null;
        const changeMs = baseMs === null ? null : candidateMs - baseMs;
        const regression = baseMs !== null && isRegression(baseMs, candidateMs);
        const endpoint = metric === "acceptedMs" ? "Closeout accepted" : "merged";
        lines.push(
          `| ${workload} | ${endpoint} | ${seconds(candidateMs)} | ${baseMs === null ? "—" : seconds(baseMs)} | ${changeMs === null ? "—" : seconds(changeMs)} | ${regression ? "yes" : "—"} |`,
        );
        return { metric, candidateMs, baseMs, changeMs, regression };
      });
      results.push({ workload, samples, baseSamples, metrics });
    }
    const regression = results.some(({ metrics }) => metrics.some((m) => m.regression));
    const report = lines.join("\n") + "\n";
    await Bun.write(join(evidence, "bench-closeout.md"), report);
    await Bun.write(
      join(evidence, "bench-closeout.json"),
      JSON.stringify({ candidate, base, regression, results }, null, 2) + "\n",
    );
    console.log(report);
    return Number(regression);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exitCode = await main();
