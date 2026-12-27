import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Timings = { version: 1; files: Record<string, number> };

export function median(values: Iterable<number>): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? sorted[middle - 1]! / 2 + sorted[middle]! / 2 : sorted[middle]!;
}

export async function mergeTimings(paths: string[]): Promise<Timings> {
  const samples = new Map<string, number[]>();
  for (const path of paths) {
    const timing: Timings = await Bun.file(path).json();
    if (timing.version !== 1) throw new Error(`Unsupported timings version in ${path}`);
    if (!timing.files || typeof timing.files !== "object" || Array.isArray(timing.files)) {
      throw new Error(`Invalid files in ${path}`);
    }
    for (const [file, duration] of Object.entries(timing.files)) {
      if (!Number.isFinite(duration) || duration < 0) {
        throw new Error(`Invalid duration for ${file} in ${path}`);
      }
      const durations = samples.get(file) ?? [];
      durations.push(duration);
      samples.set(file, durations);
    }
  }
  const files = Object.fromEntries(
    [...samples.keys()].sort().map((file) => [file, median(samples.get(file)!)]),
  );
  return { version: 1, files };
}

async function downloadRun(databaseId: number, destination: string) {
  const proc = Bun.spawn(
    [
      "gh",
      "run",
      "download",
      String(databaseId),
      "--pattern",
      "test-timings-*",
      "--dir",
      destination,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (exitCode !== 0) {
    const error = stderr.trim();
    if (
      error !== "no valid artifacts found to download" &&
      error !== "no artifact matches any of the names or patterns provided"
    ) {
      throw new Error(`gh run download ${databaseId} failed: ${error}`);
    }
    console.warn(`Run ${databaseId} has no retained timing artifacts`);
    return {
      defaultPaths: [] as string[],
      postgresPaths: [] as string[],
      allPaths: [] as string[],
    };
  }
  const defaultPaths: string[] = [];
  const postgresPaths: string[] = [];
  const allPaths: string[] = [];
  for (const path of new Bun.Glob("test-timings-*/test-timings.json").scanSync(destination)) {
    const full = join(destination, path);
    allPaths.push(full);
    if (path.startsWith("test-timings-postgres-")) postgresPaths.push(full);
    else if (path.startsWith("test-timings-default-")) defaultPaths.push(full);
  }
  return { defaultPaths, postgresPaths, allPaths };
}

async function main(count: number) {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error("Usage: bun scripts/test-timings.ts [positive run count]");
  }
  const list = Bun.spawnSync([
    "gh",
    "run",
    "list",
    "--workflow",
    "ci.yml",
    "--branch",
    "main",
    "--status",
    "success",
    "--limit",
    String(count),
    "--json",
    "databaseId",
  ]);
  if (list.exitCode !== 0) throw new Error(`gh run list failed: ${list.stderr.toString().trim()}`);
  const runs: { databaseId: number }[] = JSON.parse(list.stdout.toString());
  const directory = mkdtempSync(join(tmpdir(), "paws-test-timings-"));
  try {
    const downloaded = await Promise.all(
      runs.map(({ databaseId }) => downloadRun(databaseId, join(directory, String(databaseId)))),
    );
    const defaultPaths = downloaded.flatMap((entry) => entry.defaultPaths);
    const postgresPaths = downloaded.flatMap((entry) => entry.postgresPaths);
    const allPaths = downloaded.flatMap((entry) => entry.allPaths);
    const timings = await mergeTimings(defaultPaths.length > 0 ? defaultPaths : allPaths);
    if (Object.keys(timings.files).length === 0) throw new Error("No CI file timings found");
    const postgresTimings = postgresPaths.length > 0 ? await mergeTimings(postgresPaths) : timings;
    const output = join(import.meta.dir, "test-timings");
    mkdirSync(output, { recursive: true });
    await Bun.write(join(output, "main.json"), JSON.stringify(timings, null, 2) + "\n");
    await Bun.write(join(output, "postgres.json"), JSON.stringify(postgresTimings, null, 2) + "\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) await main(Number(process.argv[2] ?? 5));
