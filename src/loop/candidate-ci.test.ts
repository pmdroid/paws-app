import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RepositoryUnavailableError } from "../git";
import { createCiHost, type FakeRun, hostRun } from "../../test/ci-host";
import { CI_TEST_SHARDS, candidateCiResult } from "./candidate-ci";

const head = "a".repeat(40);
const green = CI_TEST_SHARDS.map((name) => ({ name, state: "passed" as const }));
const [first, ...rest] = green;

const run = (part: Partial<FakeRun> = {}): FakeRun => ({
  id: 7,
  commit: head,
  state: "passed",
  ...part,
});

async function read(...runs: FakeRun[]) {
  const { host, repository } = createCiHost(runs);
  return candidateCiResult({ host, repository, head });
}

test("CI_TEST_SHARDS matches the test and test-postgres matrices in .github/workflows/ci.yml", () => {
  const workflow = Bun.YAML.parse(
    readFileSync(join(import.meta.dir, "../../.github/workflows/ci.yml"), "utf8"),
  ) as {
    jobs: Record<string, { name: string; strategy?: { matrix?: { shard?: number[] } } }>;
  };
  const expand = (jobId: string) => {
    const job = workflow.jobs[jobId]!;
    return (job.strategy?.matrix?.shard ?? []).map((shard) =>
      job.name
        .replace(/^\$\{\{ format\('(.*)', matrix\.shard\) \}\}$/, "$1")
        .replace(/\$\{\{ matrix\.shard \}\}|\{0\}/, String(shard)),
    );
  };
  expect(CI_TEST_SHARDS).toEqual([...expand("test"), ...expand("test-postgres")]);
});

test("all twelve test jobs pass while packaging is still running", async () => {
  const passed = run({
    state: "running",
    attempt: 2,
    jobs: [...green, { name: "rpm", state: "running" }],
  });
  expect(await read(passed)).toEqual({ state: "passed", run: hostRun(passed) });
});

test.each([
  ["a missing shard", rest],
  ["a repeated shard", [...green, first!]],
  ["a queued shard", [{ ...first!, state: "queued" as const }, ...rest]],
  ["a running shard", [{ ...first!, state: "running" as const }, ...rest]],
  ["a shard in an unknown state", [{ ...first!, state: "unknown" as const }, ...rest]],
  ["a skipped shard", [{ ...first!, state: "skipped" as const }, ...rest]],
])("%s never counts as passed", async (_name, jobs) => {
  expect(await read(run({ state: "running", jobs }))).toEqual({ state: "pending" });
  expect(await read(run({ jobs }))).toEqual({
    state: "unusable",
    reason: `CI did not pass ${first!.name}`,
  });
});

test("no run, another branch, another workflow, a pull request's run or a queued run is pending", async () => {
  expect(await read()).toEqual({ state: "pending" });
  for (const part of [
    { branch: "main" },
    { branch: null },
    { workflow: ".github/workflows/release.yml" },
    { event: "change" as const },
    { state: "queued" as const },
  ])
    expect(await read(run({ jobs: green, ...part }))).toEqual({ state: "pending" });
});

test("a failed shard is named, also when another job was cancelled", async () => {
  const failed = run({
    state: "failed",
    jobs: [
      { ...first!, state: "failed" },
      { ...rest[0]!, state: "failed", cancelled: true },
      ...rest.slice(1),
    ],
  });
  expect(await read(failed)).toEqual({
    state: "failed",
    run: hostRun(failed),
    jobs: [first!.name],
  });
});

test("a run whose failed jobs were all cancelled is interrupted", async () => {
  const cancelled = run({
    state: "failed",
    jobs: [{ ...first!, state: "failed", cancelled: true }, ...rest],
  });
  expect(await read(cancelled)).toEqual({
    state: "interrupted",
    run: hostRun(cancelled),
    reason: "CI run 7 was cancelled",
  });
});

test("the newest run counts, and an attempt that was already read is waited out", async () => {
  const old = run({ id: 9, state: "failed", jobs: [{ ...first!, state: "failed" }] });
  const newest = run({ id: 10, jobs: green });
  expect(await read(newest, old)).toMatchObject({ state: "passed", run: { run: { runId: "10" } } });
  const { host, repository, runs } = createCiHost([old]);
  const after = hostRun(old);
  expect(await candidateCiResult({ host, repository, head, after })).toEqual({ state: "pending" });
  runs[0] = { ...old, attempt: 2, state: "passed", jobs: green };
  expect(await candidateCiResult({ host, repository, head, after })).toMatchObject({
    state: "passed",
    run: { attempt: 2 },
  });
});

test("a host without runs leaves the test to Paws", async () => {
  const { host, repository } = createCiHost();
  const { checkRuns: _, ...without } = host;
  expect(await candidateCiResult({ host: without, repository, head })).toEqual({
    state: "unusable",
    reason: "the code host doesn't show CI runs",
  });
});

test("runs that can't be read are read again, wait for a limit and wait out an outage", async () => {
  const { host, repository } = createCiHost([run({ jobs: green })]);
  const { runs } = host.checkRuns;
  let reads = 0;
  const unread = (times: number, retryAt?: number) => ({
    host: {
      ...host,
      checkRuns: {
        ...host.checkRuns,
        runs: (...input: Parameters<typeof runs>) =>
          reads++ < times
            ? Promise.resolve({
                known: false as const,
                reason: "The runs can't be read.",
                ...(retryAt === undefined ? {} : { retryAt }),
              })
            : runs(...input),
      },
    },
    repository,
    head,
  });
  expect(await candidateCiResult(unread(1))).toMatchObject({ state: "passed" });
  reads = 0;
  await expect(candidateCiResult(unread(2))).rejects.toThrow(new Error("The runs can't be read."));
  reads = 0;
  await expect(candidateCiResult(unread(1, 5_000))).rejects.toMatchObject({ retryAt: 5_000 });
  const down = unread(9);
  down.host.files = {
    ...host.files,
    resolve: async () => ({ state: "unavailable", message: "The host is down." }),
  };
  reads = 0;
  await expect(candidateCiResult(down)).rejects.toBeInstanceOf(RepositoryUnavailableError);
});
