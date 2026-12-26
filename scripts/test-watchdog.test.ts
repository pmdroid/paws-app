import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignShards, shardArgs } from "./test-shards";
import { runningFiles, stallReport } from "./test-watchdog";

test("the stall report names each running file, its worker and how long it has run", () => {
  const directory = mkdtempSync(join(tmpdir(), "watchdog-"));
  writeFileSync(join(directory, "202"), `5000 ${join(process.cwd(), "test/later.test.ts")}\n`);
  writeFileSync(join(directory, "101"), `1000 ${join(process.cwd(), "test/stuck.test.ts")}\n`);
  const files = runningFiles(directory);
  expect(files.map((file) => file.pid)).toEqual([101, 202]);
  const report = stallReport(files, 180_000, 181_000);
  expect(report).toContain("no progress for 180 s");
  expect(report).toContain("test/stuck.test.ts (worker 101, running 180 s)");
  expect(report).toContain("test/later.test.ts (worker 202, running 176 s)");
});

test("a stall with no running file says so", () => {
  expect(stallReport([], 180_000)).toContain("(no test file is running)");
});

test.each([6, 3])("balances 20 files across %i shards", (count) => {
  const files = Array.from({ length: 20 }, (_, i) => `file-${i}.test.ts`);
  const durations = new Map(files.map((file, i) => [file, i + 1]));
  const shards = assignShards(files, durations, count);
  expect(shards.flat().sort()).toEqual([...files].sort());
  expect(assignShards([...files].reverse(), durations, count)).toEqual(shards);
  const totals = shards.map((shard) =>
    shard.reduce((total, file) => total + durations.get(file)!, 0),
  );
  expect(Math.max(...totals)).toBeLessThanOrEqual((210 / count) * 1.15);
});

test("uses the median of all recorded durations for a new file", () => {
  const durations = new Map([
    ["long.test.ts", 20],
    ["medium.test.ts", 15],
    ["short.test.ts", 1],
    ["removed.test.ts", 12],
    ["another-removed.test.ts", 8],
  ]);
  const files = ["new.test.ts", "long.test.ts", "medium.test.ts", "short.test.ts"];
  expect(assignShards(files, durations, 2)).toEqual([
    ["long.test.ts", "short.test.ts"],
    ["medium.test.ts", "new.test.ts"],
  ]);
});

test("missing and unreadable timings preserve the prior Bun invocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "watchdog-shards-"));
  const path = join(root, "main.json");
  const args = ["--parallel=4", "--balance-shard=2/3", "--timings=results.json", "./src/db/"];
  const expected = ["--parallel=4", "--shard=2/3", "--timings=results.json", "./src/db/"];
  try {
    expect(await shardArgs(args, root, path)).toEqual(expected);
    writeFileSync(path, "invalid JSON");
    expect(await shardArgs(args, root, path)).toEqual(expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Postgres setup must succeed before the watchdog starts test workers", () => {
  const directory = mkdtempSync(join(tmpdir(), "watchdog-postgres-"));
  try {
    const marker = join(directory, "started");
    const file = join(directory, "worker.test.ts");
    writeFileSync(
      file,
      `import {test} from "bun:test";
      test("worker", async () => { await Bun.write(${JSON.stringify(marker)}, "started"); });`,
    );
    const run = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "test-watchdog.ts"), "--parallel=4", file],
      {
        cwd: directory,
        env: { ...process.env, PAWS_TEST_DATABASE_URL: "postgres://[invalid" },
      },
    );
    expect(run.exitCode).not.toBe(0);
    expect(run.stderr.toString()).toContain("Postgres template");
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
