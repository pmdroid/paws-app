import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const preload = resolve(import.meta.dir, "sync-process-timeout.ts");

function runFixture(body: string, extra: { before?: string; after?: string; files?: number } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR || "/tmp", "sync-timeout-"));
  const preloads = [preload];
  if (extra.before !== undefined) {
    writeFileSync(join(dir, "before.ts"), extra.before);
    preloads.unshift(join(dir, "before.ts"));
  }
  if (extra.after !== undefined) {
    writeFileSync(join(dir, "after.ts"), extra.after);
    preloads.push(join(dir, "after.ts"));
  }
  const files = Array.from({ length: extra.files ?? 1 }, (_, index) => `./hang-${index}.test.ts`);
  for (const file of files)
    writeFileSync(join(dir, file), `import { test, expect } from "bun:test";\n${body}\n`);
  const started = Date.now();
  const result = Bun.spawnSync(
    [
      "bun",
      "test",
      ...(files.length > 1 ? ["--parallel=1"] : []),
      ...preloads.flatMap((path) => ["--preload", path]),
      ...files,
    ],
    {
      cwd: dir,
      env: { ...process.env, PAWS_TEST_SYNC_TIMEOUT_MS: "500" },
      timeout: 15_000,
    },
  );
  return {
    seconds: (Date.now() - started) / 1000,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
}

test("a synchronous child process in a test stops at the default timeout and names its command", () => {
  const { seconds, output } = runFixture(`
import { spawnSync, execFileSync } from "node:child_process";
test("node", () => { spawnSync("sleep", ["30"]); expect(() => execFileSync("sleep", ["30"])).toThrow(); });
test("bun", () => { Bun.spawnSync(["sleep", "30"]); });
`);
  expect(seconds).toBeLessThan(12);
  expect(output).toContain("2 pass");
  expect(output).toContain("synchronous process timed out after 500 ms: sleep 30");
});

test("an explicit timeout in the test still wins", () => {
  const { output } = runFixture(`
import { spawnSync } from "node:child_process";
test("explicit", () => { expect(spawnSync("sleep", ["1"], { timeout: 5_000 }).status).toBe(0); });
`);
  expect(output).toContain("1 pass");
});

test("a default import and a require of node:child_process stop at the default timeout too", () => {
  const { seconds, output } = runFixture(`
import childProcess from "node:child_process";
test("default import", () => { childProcess.spawnSync("sleep", ["30"]); });
test("require", () => { require("node:child_process").spawnSync("sleep", ["30"]); });
`);
  expect(seconds).toBeLessThan(12);
  expect(output).toContain("2 pass");
});

test("test files that share a worker do not keep each other's globals alive", () => {
  const { output } = runFixture(`test("empty", () => {});`, {
    files: 8,
    after: `import { afterAll } from "bun:test";
import { heapStats } from "bun:jsc";
afterAll(() => {
  Bun.gc(true);
  console.log("live globals " + heapStats().globalObjectCount);
});
`,
  });
  const live = [...output.matchAll(/live globals (\d+)/g)].map((match) => Number(match[1]));
  expect(live).toHaveLength(8);
  expect(Math.max(...live)).toBeLessThan(4);
});

test("loading after another module imported node:child_process fails instead of leaving it unbounded", () => {
  const { output } = runFixture(`test("empty", () => {});`, {
    before: `import { spawnSync } from "node:child_process";\nexport const early = spawnSync;\n`,
  });
  expect(output).toContain("must load before anything imports node:child_process");
  expect(output).not.toContain("1 pass");
});
