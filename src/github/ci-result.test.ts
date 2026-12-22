import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  candidateCiResult,
  classifyCiFailure,
  CI_TEST_SHARDS,
  type CandidateCiResult,
} from "./ci-result";
import { createFakeCiRuns, type FakeCiRun } from "./fake";

const sha = "a".repeat(40);
const greenJobs = CI_TEST_SHARDS.map((name) => ({
  name,
  status: "completed",
  conclusion: "success",
}));

function receipt(conclusions: Record<string, string> = {}, omit = "") {
  return {
    sha,
    run_id: 7,
    run_attempt: 1,
    jobs: [...CI_TEST_SHARDS, "check"]
      .filter((name) => name !== omit)
      .map((name) => ({ name, conclusion: conclusions[name] ?? "success" })),
  };
}

function read(...runs: Partial<FakeCiRun>[]): Promise<CandidateCiResult> {
  const fake = createFakeCiRuns(
    runs.map((run) => ({ id: 7, head_sha: sha, head_branch: "paws-ci/PAS-1", ...run })),
  );
  return candidateCiResult({
    client: { request: async (request) => fake.respond(request) ?? { status: 404, body: {} } },
    owner: "owner",
    repo: "repo",
    sha,
    tokenProvider: { mode: "app", tokenFor: async () => "token" },
  });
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

test("a full green artifact for the SHA passes", async () => {
  expect(await read({ receipt: receipt() })).toEqual({ state: "passed", run: 7 });
});

test("all twelve tests pass while packaging is still running", async () => {
  const jobs = [...greenJobs, { name: "rpm", status: "in_progress", conclusion: null }];
  expect(await read({ status: "in_progress", run_attempt: 2, jobs })).toEqual({
    state: "passed",
    run: 7,
  });
});

test.each([
  ["one missing shard", { jobs: greenJobs.slice(1) }],
  ["an incomplete job listing", { jobs: greenJobs, jobCount: 101 }],
  ["a repeated shard name", { jobs: [...greenJobs, greenJobs[0]!] }],
  [
    "jobs from the previous attempt",
    {
      run_attempt: 2,
      jobs: greenJobs.map((job) => ({ ...job, run_attempt: 1 })),
    },
  ],
  [
    "an unfinished shard",
    {
      jobs: [{ ...greenJobs[0]!, status: "in_progress" }, ...greenJobs.slice(1)],
    },
  ],
  ...["cancelled", "failure", "skipped"].map(
    (conclusion) =>
      [
        `a ${conclusion} shard`,
        { jobs: [{ ...greenJobs[0]!, conclusion }, ...greenJobs.slice(1)] },
      ] as const,
  ),
] as const)("with %s, wait for the workflow and read its artifact", async (_, run) => {
  expect(await read({ ...run, status: "in_progress" })).toEqual({ state: "pending" });
  expect(
    await read({
      ...run,
      receipt: {
        ...receipt({ [greenJobs[0]!.name]: "failure" }),
        run_attempt: "run_attempt" in run ? run.run_attempt : 1,
      },
    }),
  ).toMatchObject({ state: "failed", run: 7, jobs: [greenJobs[0]!.name] });
});

test("no run, a run on another branch or an unfinished run is pending", async () => {
  expect(await read()).toEqual({ state: "pending" });
  expect(await read({ head_branch: "main", receipt: receipt() })).toEqual({ state: "pending" });
  expect(await read({ status: "in_progress" })).toEqual({ state: "pending" });
});

test("a queued run returns pending without fetching its jobs", async () => {
  const paths: string[] = [];
  const fake = createFakeCiRuns([
    { id: 7, head_sha: sha, head_branch: "paws-ci/PAS-1", status: "queued" },
  ]);
  const result = await candidateCiResult({
    client: {
      request: async (request) => {
        paths.push(request.path);
        return fake.respond(request) ?? { status: 404, body: {} };
      },
    },
    owner: "owner",
    repo: "repo",
    sha,
    tokenProvider: { mode: "app", tokenFor: async () => "token" },
  });
  expect(result).toEqual({ state: "pending" });
  expect(paths.some((path) => path.includes("/jobs"))).toBe(false);
});

test("a failed shard fails with its name", async () => {
  const body = receipt({ "test (postgres 2/6)": "failure", check: "failure" });
  expect(await read({ conclusion: "failure", receipt: body })).toEqual({
    state: "failed",
    run: 7,
    attempt: 1,
    jobs: ["test (postgres 2/6)"],
  });
});

test("another SHA, a missing or skipped shard, or a missing artifact is unusable", async () => {
  expect(await read({ receipt: receipt({}, "test (postgres 6/6)") })).toEqual({
    state: "unusable",
    reason: "CI did not pass test (postgres 6/6)",
  });
  for (const run of [
    { receipt: { ...receipt(), sha: "b".repeat(40) } },
    { receipt: { ...receipt(), run_attempt: 2 } },
    { receipt: receipt({ "test (4/6)": "skipped" }) },
    { receipt: { jobs: "unreadable" } },
    {},
  ])
    expect((await read(run)).state).toBe("unusable");
});

test("a receipt that lists no jobs says so instead of naming every shard", async () => {
  expect(await read({ receipt: { ...receipt(), jobs: [] } })).toEqual({
    state: "unusable",
    reason: "the ci-result artifact of CI run 7 lists no jobs",
  });
});

test("a 5xx or rate-limited read throws so the caller retries it, and a 404 is unusable", async () => {
  const at = (status: number) =>
    candidateCiResult({
      client: { request: async () => ({ status, body: { message: "busy" } }) },
      owner: "owner",
      repo: "repo",
      sha,
      tokenProvider: { mode: "app", tokenFor: async () => "token" },
    });
  for (const status of [502, 429])
    await expect(at(status)).rejects.toThrow(`GitHub HTTP ${status}`);
  expect(await at(404)).toEqual({ state: "unusable", reason: "GitHub did not list workflow runs" });
});

const step = (name: string, conclusion = "failure") => ({ name, conclusion });
const setUp = step("Set up job", "success");
const atContainers = {
  conclusion: "failure",
  steps: [setUp, step("Initialize containers"), step("Complete job", "success")],
};
const atTests = { conclusion: "failure", steps: [setUp, step("Run bun test")] };

test.each([
  [
    "every failed job stopped at Initialize containers",
    [atContainers, atContainers],
    "infrastructure",
  ],
  [
    "a job failed before it reported any step",
    [{ conclusion: "FAILURE", steps: [] }],
    "infrastructure",
  ],
  ["a failed bun test step", [atTests], "repository"],
  ["one infrastructure and one repository failure", [atContainers, atTests], "repository"],
  ["a job without steps data", [{ conclusion: "failure", steps: null }], "repository"],
  ["a cancelled job", [{ ...atContainers, conclusion: "cancelled" }], "repository"],
  ["no failed jobs", [], "repository"],
  [
    "a cleanup step ran after the setup failure",
    [{ ...atContainers, steps: [...atContainers.steps, step("Run upload-artifact", "success")] }],
    "infrastructure",
  ],
  [
    "a repository step passed before Complete job failed",
    [
      {
        conclusion: "failure",
        steps: [setUp, step("Run bun test", "success"), step("Complete job")],
      },
    ],
    "repository",
  ],
] as const)("classifyCiFailure: %s", (_name, jobs, expected) => {
  expect(classifyCiFailure(jobs)).toBe(expected);
});

test("classifyCiFailure: unreadable jobs fail safe to repository", () => {
  expect(classifyCiFailure(null)).toBe("repository");
});
