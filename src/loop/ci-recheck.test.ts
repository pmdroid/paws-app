import { ciPattern } from "../closeout-spec";
import { expect, test } from "bun:test";
import { isTransient } from "../core";
import {
  CI_TEST_SHARDS,
  GitHubHttpError,
  GitHubTokenError,
  fakeMergeReadiness,
  fakeRequiredChecks,
  readPullCi,
  type CandidateCiResult,
  type FakeCheckContext,
  type GitHubClient,
  type PullMergeable,
} from "../github";
import {
  CI_RECHECK_BACKSTOP_MS,
  CI_RECHECK_WAIT_MS,
  ciForRecheck,
  conflictsAt,
  fromGreenCi,
  testFromCandidateCi,
  type CiMapping,
} from "./ci-recheck";

const HEAD = "a".repeat(40);
const RUNS = "https://github.com/pmdroid/paws-app/actions/runs";
const CHECK_JOB = "lint, format, types, test, dashboard build";
const MAPPINGS: CiMapping[] = [
  { id: "lint", ci: CHECK_JOB },
  { id: "test", ci: "test (*)" },
];

const job = (name: string, conclusion: string | null, id: number): FakeCheckContext => ({
  name,
  conclusion,
  detailsUrl: `${RUNS}/77/job/${id}`,
});

/** The GitHub fake answering each readiness read with the next of `polls`. */
function github(polls: FakeCheckContext[][]): { client: GitHubClient; reads: () => number } {
  let reads = 0;
  return {
    reads: () => reads,
    client: {
      async request(request) {
        if (request.path !== "/graphql") {
          const required = fakeRequiredChecks(request);
          if (required) return required;
          return { status: 404, body: {} };
        }
        const body = fakeMergeReadiness(HEAD);
        body.data.repository.object.statusCheckRollup.contexts.nodes =
          polls[Math.min(reads, polls.length - 1)]!;
        reads += 1;
        return { status: 200, body };
      },
    },
  };
}

function recheck(
  client: GitHubClient,
  sleeps: number[] = [],
  mappings = MAPPINGS,
  mergeable?: (PullMergeable | null)[],
) {
  const waits: string[] = [];
  let now = 0;
  let polls = 0;
  return {
    waits,
    result: ciForRecheck({
      mappings,
      ...(mergeable
        ? {
            conflicts: async () =>
              conflictsAt(mergeable[Math.min(polls++, mergeable.length - 1)]!, HEAD),
          }
        : {}),
      read: () =>
        readPullCi({
          client,
          owner: "pmdroid",
          repo: "paws-app",
          prNumber: 7,
          head: HEAD,
          tokenProvider: { mode: "app", tokenFor: async () => "synthetic-token" },
        }),
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      now: () => now,
      pollMs: 1_000,
      maxWaitMs: 5_000,
      onWait: (message) => waits.push(message),
    }),
  };
}

test("green CI gives each mapped check its run and conclusions; an unmapped check runs", async () => {
  const fake = github([
    [
      job("test (0/4)", "SUCCESS", 1),
      job("test (1/4)", "SUCCESS", 2),
      job(CHECK_JOB, "SUCCESS", 3),
      job("deploy preview", "SUCCESS", 4),
    ],
  ]);
  expect(await recheck(fake.client).result).toEqual({
    kind: "check",
    fromCi: [
      {
        id: "lint",
        run: `${RUNS}/77`,
        checks: [{ name: CHECK_JOB, conclusion: "success", url: `${RUNS}/77/job/3` }],
      },
      {
        id: "test",
        run: `${RUNS}/77`,
        checks: [
          { name: "test (0/4)", conclusion: "success", url: `${RUNS}/77/job/1` },
          { name: "test (1/4)", conclusion: "success", url: `${RUNS}/77/job/2` },
        ],
      },
    ],
  });
  expect(fake.reads()).toBe(1);
});

test("pending CI is waited for rather than running the checks", async () => {
  const fake = github([
    [job("test (0/4)", null, 1), job(CHECK_JOB, null, 3)],
    [job("test (0/4)", "SUCCESS", 1), job(CHECK_JOB, null, 3)],
    [job("test (0/4)", "SUCCESS", 1), job(CHECK_JOB, "SUCCESS", 3)],
  ]);
  const sleeps: number[] = [];
  const read = recheck(fake.client, sleeps);
  const result = await read.result;
  expect(result.kind).toBe("check");
  expect(result.kind === "check" && result.fromCi.map((entry) => entry.id)).toEqual([
    "lint",
    "test",
  ]);
  expect(sleeps).toEqual([1_000, 1_000]);
  expect(read.waits).toEqual([
    `Waiting for checks: ${CHECK_JOB}, test (0/4).`,
    `Waiting for checks: ${CHECK_JOB}.`,
  ]);
});

test("CI still pending at the deadline runs the checks", async () => {
  const fake = github([[job("test (0/4)", null, 1)]]);
  expect(await recheck(fake.client).result).toEqual({ kind: "check", fromCi: [] });
  expect(fake.reads()).toBe(6);
});

function waiting(client: GitHubClient, delivery?: number) {
  const sleeps: number[] = [];
  const deliveryWaits: number[] = [];
  let now = 0;
  const result = ciForRecheck({
    mappings: MAPPINGS,
    read: () =>
      readPullCi({
        client,
        owner: "pmdroid",
        repo: "paws-app",
        prNumber: 7,
        head: HEAD,
        tokenProvider: { mode: "app", tokenFor: async () => "synthetic-token" },
      }),
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    waitForDelivery: async (ms) => {
      deliveryWaits.push(ms);
      now += Math.min(ms, delivery ?? ms);
    },
    now: () => now,
  });
  return { result, sleeps, deliveryWaits, elapsed: () => now };
}

test("with no deliveries, a 45-minute wait reads CI at most 4 times", async () => {
  const fake = github([[job("test (0/4)", null, 1)]]);
  const wait = waiting(fake.client);
  expect(await wait.result).toEqual({ kind: "check", fromCi: [] });
  expect(fake.reads()).toBeLessThanOrEqual(4);
  expect(wait.elapsed()).toBe(CI_RECHECK_WAIT_MS);
  expect(wait.sleeps).toEqual([]);
});

test("a delivery wakes the wait and CI is read at once", async () => {
  const fake = github([
    [job("test (0/4)", null, 1), job(CHECK_JOB, null, 3)],
    [job("test (0/4)", "SUCCESS", 1), job(CHECK_JOB, "SUCCESS", 3)],
  ]);
  const wait = waiting(fake.client, 60_000);
  expect((await wait.result).kind).toBe("check");
  expect(fake.reads()).toBe(2);
  expect(wait.deliveryWaits).toEqual([CI_RECHECK_BACKSTOP_MS]);
  expect(wait.elapsed()).toBe(60_000);
});

test("a rate-limited read waits until GitHub's reset before reading again", async () => {
  const resetAt = 20 * 60_000;
  const green = github([[job("test (0/4)", "SUCCESS", 1), job(CHECK_JOB, "SUCCESS", 3)]]);
  let limited = false;
  const client: GitHubClient = {
    async request(request) {
      if (request.path === "/graphql" && !limited) {
        limited = true;
        throw new GitHubHttpError({
          status: 403,
          body: { message: "API rate limit exceeded" },
          rateLimitResetAt: resetAt,
        });
      }
      return green.client.request(request);
    },
  };
  const wait = waiting(client);
  expect((await wait.result).kind).toBe("check");
  expect(wait.sleeps).toEqual([resetAt]);
  expect(wait.deliveryWaits).toEqual([]);
  expect(green.reads()).toBe(1);
});

test("red CI goes to the CI fix", async () => {
  const fake = github([[job("test (0/4)", "FAILURE", 1), job(CHECK_JOB, null, 3)]]);
  expect(await recheck(fake.client).result).toEqual({
    kind: "ci-failed",
    checks: [
      expect.objectContaining({ name: "test (0/4)", url: `${RUNS}/77/job/1`, failsOnBase: false }),
    ],
  });
});

const pullAt = (merges: PullMergeable["merges"], head = HEAD): PullMergeable => ({
  head,
  open: true,
  merges,
});

test("a conflicting pull request goes back for the conflict without reading CI or sleeping", async () => {
  const fake = github([[job("test (0/4)", null, 1)]]);
  const sleeps: number[] = [];
  const read = recheck(fake.client, sleeps, MAPPINGS, [pullAt("conflict")]);
  expect(await read.result).toEqual({ kind: "conflict" });
  expect(sleeps).toEqual([]);
  expect(fake.reads()).toBe(0);
});

test("a clean, unknown or unreadable pull request keeps waiting for CI", async () => {
  for (const mergeable of [pullAt("clean"), pullAt("unknown"), null, pullAt("conflict", "b")]) {
    const fake = github([
      [job("test (0/4)", null, 1), job(CHECK_JOB, null, 3)],
      [job("test (0/4)", "SUCCESS", 1), job(CHECK_JOB, "SUCCESS", 3)],
    ]);
    const sleeps: number[] = [];
    const result = await recheck(fake.client, sleeps, MAPPINGS, [mergeable]).result;
    expect(result.kind === "check" && result.fromCi.map((entry) => entry.id)).toEqual([
      "lint",
      "test",
    ]);
    expect(sleeps).toEqual([1_000]);
  }
});

test("a pull request that starts conflicting during the wait goes back on the next poll", async () => {
  const fake = github([[job("test (0/4)", null, 1)]]);
  const sleeps: number[] = [];
  const mergeable = [pullAt("clean"), pullAt("unknown"), pullAt("conflict")];
  const read = recheck(fake.client, sleeps, MAPPINGS, mergeable);
  expect(await read.result).toEqual({ kind: "conflict" });
  expect(sleeps).toEqual([1_000, 1_000]);
  expect(fake.reads()).toBe(2);
});

test("a policy without ci mappings reads nothing", async () => {
  const fake = github([[job("test (0/4)", "SUCCESS", 1)]]);
  expect(await recheck(fake.client, [], []).result).toEqual({ kind: "check", fromCi: [] });
  expect(fake.reads()).toBe(0);
});

test("a mapping with no match or a skipped match is not taken from CI", () => {
  expect(
    fromGreenCi(MAPPINGS, [
      { name: "test (0/4)", conclusion: "SUCCESS", url: null },
      { name: "test (1/4)", conclusion: "SKIPPED", url: null },
    ]),
  ).toEqual([]);
});

test("a ci pattern matches the whole name, with * as any text", () => {
  expect(ciPattern("test (*)").test("test (2/4)")).toBe(true);
  expect(ciPattern("test (*)").test("e2e test (2/4)")).toBe(false);
  expect(ciPattern(CHECK_JOB).test(CHECK_JOB)).toBe(true);
  expect(ciPattern("lint").test("lint, format")).toBe(false);
});

test("candidate CI passes or fails test, or leaves it to run locally when unusable or late", async () => {
  const sleeps: number[] = [];
  const wait = (...results: CandidateCiResult[]) =>
    testFromCandidateCi({
      id: "test",
      head: "5d3f8c73",
      read: async () => results.shift() ?? { state: "pending" },
      runUrl: (id) => `${RUNS}/${id}`,
      sleep: async (ms) => void sleeps.push(ms),
      now: () => sleeps.reduce((sum, ms) => sum + ms, 0),
    });
  const passed = await wait({ state: "pending" }, { state: "passed", run: 9 });
  expect(passed).toMatchObject({ kind: "ci", ci: { id: "test", run: `${RUNS}/9` } });
  expect(passed.kind === "ci" && passed.ci.checks.length).toBe(CI_TEST_SHARDS.length);
  expect(await wait({ state: "failed", run: 9, attempt: 2, jobs: ["test (1/6)"] })).toEqual({
    kind: "ci",
    ci: {
      id: "test",
      run: `${RUNS}/9/attempts/2`,
      checks: [{ name: "test (1/6)", conclusion: "failure", url: `${RUNS}/9/attempts/2` }],
    },
  });
  const unusable = { state: "unusable" as const, reason: "CI run 9 was cancelled" };
  expect(await wait(unusable)).toEqual({ kind: "local", reason: unusable.reason });
  sleeps.length = 0;
  expect(await wait()).toEqual({ kind: "local", reason: "CI did not finish in time" });
  expect(sleeps.length * 30_000).toBe(CI_RECHECK_WAIT_MS);
});

test("a transient read error waits for CI, and a deferring runner asks instead of running test locally", async () => {
  const sleeps: number[] = [];
  let currentChecks = 0;
  const wait = (deferred: boolean, ...reads: (CandidateCiResult | Error)[]) =>
    testFromCandidateCi({
      id: "test",
      head: "5d3f8c73",
      deferred,
      assertCurrent: async () => void currentChecks++,
      read: async () => {
        const next = reads.shift() ?? { state: "pending" };
        if (next instanceof Error) throw next;
        return next;
      },
      runUrl: (id) => `${RUNS}/${id}`,
      sleep: async (ms) => void sleeps.push(ms),
      now: () => sleeps.reduce((sum, ms) => sum + ms, 0),
    });
  const limited = new GitHubHttpError({ status: 429, body: { message: "Too many requests" } });
  for (const deferred of [false, true])
    expect(await wait(deferred, limited, { state: "passed", run: 9 })).toMatchObject({
      kind: "ci",
      ci: { id: "test", run: `${RUNS}/9` },
    });
  expect(currentChecks).toBe(4);
  sleeps.length = 0;
  expect(await wait(false, ...Array.from({ length: 91 }, () => limited))).toEqual({
    kind: "local",
    reason: `CI could not be read: ${limited.message}`,
    unread: true,
  });
  expect(await wait(false, new Error("Bad credentials"))).toEqual({
    kind: "local",
    reason: "Bad credentials",
  });
  const unreported = {
    kind: "unreported" as const,
    reason: "CI didn't report test for 5d3f8c7 within 45 min; push again or retry",
  };
  sleeps.length = 0;
  expect(await wait(true)).toEqual(unreported);
  expect(sleeps.length * 30_000).toBe(CI_RECHECK_WAIT_MS);
  for (const status of [401, 404]) {
    const cause = new GitHubTokenError("Installation unavailable", { status, body: null });
    const failure = await wait(true, cause).catch((error: unknown) => error);
    expect(failure).toMatchObject({ cause });
    expect(isTransient(failure)).toBe(true);
  }
});

test("candidate CI polling waits until GitHub's rate-limit reset instead of polling every 30 s", async () => {
  const sleeps: number[] = [];
  let now = 1_000;
  let calls = 0;
  const result = await testFromCandidateCi({
    id: "test",
    head: "5d3f8c73",
    read: async () => {
      calls += 1;
      if (calls === 1)
        throw new GitHubHttpError({
          status: 403,
          body: { message: "API rate limit exceeded" },
          rateLimitResetAt: now + 10 * 60_000,
        });
      return { state: "passed", run: 9 };
    },
    runUrl: (id) => `${RUNS}/${id}`,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    now: () => now,
  });
  expect(result).toMatchObject({ kind: "ci", ci: { id: "test", run: `${RUNS}/9` } });
  expect(sleeps).toEqual([10 * 60_000]);

  sleeps.length = 0;
  now = 1_000;
  const capped = await testFromCandidateCi({
    id: "test",
    head: "5d3f8c73",
    maxWaitMs: 5 * 60_000,
    read: async () => {
      throw new GitHubHttpError({
        status: 429,
        body: { message: "Too many requests" },
        rateLimitResetAt: now + 20 * 60_000,
      });
    },
    runUrl: (id) => `${RUNS}/${id}`,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    now: () => now,
  });
  expect(capped).toEqual({
    kind: "local",
    reason: "CI could not be read: GitHub HTTP 429: Too many requests",
    unread: true,
  });
  expect(sleeps).toEqual([5 * 60_000]);
});
