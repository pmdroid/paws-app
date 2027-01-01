import { ciPattern } from "../closeout-spec";
import { expect, test } from "bun:test";
import type { ChangeState, HostCheck, Known } from "../plugins";
import { createCiHost, hostCheck } from "../../test/ci-host";
import { readChangeCi } from "./change-ci";
import {
  CI_RECHECK_BACKSTOP_MS,
  CI_RECHECK_WAIT_MS,
  ciForRecheck,
  fromGreenCi,
  type CiMapping,
} from "./ci-recheck";

const HEAD = "a".repeat(40);
const RUNS = "https://ci.example/runs";
const CHECK_JOB = "lint, format, types, test, dashboard build";
const MAPPINGS: CiMapping[] = [
  { id: "lint", ci: CHECK_JOB },
  { id: "test", ci: "test (*)" },
];

const job = (name: string, state: HostCheck["state"], id: number): HostCheck =>
  hostCheck(name, state, {
    url: `${RUNS}/77/job/${id}`,
    run: { runId: "77", jobId: String(id) },
  });

type Poll = "old head" | readonly HostCheck[] | Extract<Known<never>, { known: false }>;
type Merges = ChangeState["merges"];
const clean: Merges = { known: true, value: "clean" };
const conflict: Merges = { known: true, value: "conflict" };

function ciHost(polls: Poll[], merges: Merges[] = [clean]) {
  const { host, remote, repository } = createCiHost([{ id: 77, commit: HEAD }]);
  remote.branches.set("paws/contract", HEAD);
  const opened = host.changes.open({
    repository,
    branch: "paws/contract",
    expectedHead: HEAD,
    base: "main",
    title: "Change",
    body: "",
  });
  let reads = 0;
  return {
    reads: () => reads,
    runs: async () => {
      const runs = await host.checkRuns.runs(repository, HEAD);
      return runs.known ? runs.value : [];
    },
    async read() {
      await opened;
      const poll = polls[Math.min(reads, polls.length - 1)]!;
      const at = merges[Math.min(reads, merges.length - 1)]!;
      reads += 1;
      return readChangeCi(
        {
          ...host,
          async state(...input) {
            const read = await host.state(...input);
            if (read.outcome !== "ready") return read;
            if (poll === "old head") return { outcome: "head_moved", head: "b".repeat(40) };
            const checks = "known" in poll ? poll : ({ known: true, value: poll } as const);
            return { ...read, state: { ...read.state, checks, merges: at } };
          },
        },
        { repository, number: 1 },
        HEAD,
        0,
      );
    },
  };
}

function recheck(host: ReturnType<typeof ciHost>, sleeps: number[] = [], mappings = MAPPINGS) {
  const waits: string[] = [];
  let now = 0;
  return {
    waits,
    result: ciForRecheck({
      mappings,
      read: host.read,
      runs: host.runs,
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
  const fake = ciHost([
    [
      job("test (0/4)", "passed", 1),
      job("test (1/4)", "passed", 2),
      job(CHECK_JOB, "passed", 3),
      job("deploy preview", "passed", 4),
    ],
  ]);
  expect(await recheck(fake).result).toEqual({
    kind: "check",
    fromCi: [
      {
        id: "lint",
        run: `${RUNS}/77/attempts/1`,
        checks: [{ name: CHECK_JOB, conclusion: "success", url: `${RUNS}/77/job/3` }],
      },
      {
        id: "test",
        run: `${RUNS}/77/attempts/1`,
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
  const fake = ciHost([
    [job("test (0/4)", "running", 1), job(CHECK_JOB, "running", 3)],
    [job("test (0/4)", "passed", 1), job(CHECK_JOB, "running", 3)],
    [job("test (0/4)", "passed", 1), job(CHECK_JOB, "passed", 3)],
  ]);
  const sleeps: number[] = [];
  const read = recheck(fake, sleeps);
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
  const fake = ciHost([[job("test (0/4)", "running", 1)]]);
  expect(await recheck(fake).result).toEqual({ kind: "check", fromCi: [] });
  expect(fake.reads()).toBe(6);
});

function waiting(host: ReturnType<typeof ciHost>, delivery?: number) {
  const sleeps: number[] = [];
  const deliveryWaits: number[] = [];
  let now = 0;
  const result = ciForRecheck({
    mappings: MAPPINGS,
    read: host.read,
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
  const fake = ciHost([[job("test (0/4)", "running", 1)]]);
  const wait = waiting(fake);
  expect(await wait.result).toEqual({ kind: "check", fromCi: [] });
  expect(fake.reads()).toBeLessThanOrEqual(4);
  expect(wait.elapsed()).toBe(CI_RECHECK_WAIT_MS);
  expect(wait.sleeps).toEqual([]);
});

test("a delivery wakes the wait and CI is read at once", async () => {
  const fake = ciHost([
    [job("test (0/4)", "running", 1), job(CHECK_JOB, "running", 3)],
    [job("test (0/4)", "passed", 1), job(CHECK_JOB, "passed", 3)],
  ]);
  const wait = waiting(fake, 60_000);
  expect((await wait.result).kind).toBe("check");
  expect(fake.reads()).toBe(2);
  expect(wait.deliveryWaits).toEqual([CI_RECHECK_BACKSTOP_MS]);
  expect(wait.elapsed()).toBe(60_000);
});

test("a read that hits a limit waits until the host answers again", async () => {
  const resetAt = 20 * 60_000;
  const fake = ciHost([
    { known: false, reason: "Too many requests.", retryAt: resetAt },
    [job("test (0/4)", "passed", 1), job(CHECK_JOB, "passed", 3)],
  ]);
  const wait = waiting(fake);
  expect((await wait.result).kind).toBe("check");
  expect(wait.sleeps).toEqual([resetAt]);
  expect(wait.deliveryWaits).toEqual([]);
  expect(fake.reads()).toBe(2);
});

test("a pull request that still shows its old head is read again for a moment", async () => {
  const green = [job("test (0/4)", "passed", 1), job(CHECK_JOB, "passed", 3)];
  const late = ciHost(["old head", "old head", green]);
  const result = await waiting(late).result;
  expect(result.kind === "check" && result.fromCi.map(({ id }) => id)).toEqual(["lint", "test"]);
  expect(late.reads()).toBe(3);

  const moved = ciHost(["old head"]);
  const wait = waiting(moved);
  expect(await wait.result).toEqual({ kind: "check", fromCi: [] });
  expect(wait.sleeps).toEqual([2_000, 2_000, 2_000, 2_000, 2_000]);
});

test("red CI goes to the CI fix", async () => {
  const fake = ciHost([[job("test (0/4)", "failed", 1), job(CHECK_JOB, "running", 3)]]);
  expect(await recheck(fake).result).toEqual({
    kind: "ci-failed",
    checks: [
      expect.objectContaining({ name: "test (0/4)", url: `${RUNS}/77/job/1`, failsOnBase: false }),
    ],
  });
});

test("a conflicting pull request goes back for the conflict without sleeping", async () => {
  const fake = ciHost([[job("test (0/4)", "running", 1)]], [conflict]);
  const sleeps: number[] = [];
  expect(await recheck(fake, sleeps).result).toEqual({ kind: "conflict" });
  expect(sleeps).toEqual([]);
  expect(fake.reads()).toBe(1);
});

test("a clean pull request, or one that can't be read, keeps waiting for CI", async () => {
  for (const merges of [clean, { known: false, reason: "The host is still checking." } as const]) {
    const fake = ciHost(
      [
        [job("test (0/4)", "running", 1), job(CHECK_JOB, "running", 3)],
        [job("test (0/4)", "passed", 1), job(CHECK_JOB, "passed", 3)],
      ],
      [merges],
    );
    const sleeps: number[] = [];
    const result = await recheck(fake, sleeps).result;
    expect(result.kind === "check" && result.fromCi.map((entry) => entry.id)).toEqual([
      "lint",
      "test",
    ]);
    expect(sleeps).toEqual([1_000]);
  }
});

test("a pull request that starts conflicting during the wait goes back on the next poll", async () => {
  const fake = ciHost([[job("test (0/4)", "running", 1)]], [clean, clean, conflict]);
  const sleeps: number[] = [];
  expect(await recheck(fake, sleeps).result).toEqual({ kind: "conflict" });
  expect(sleeps).toEqual([1_000, 1_000]);
  expect(fake.reads()).toBe(3);
});

test("a policy without ci mappings reads nothing", async () => {
  const fake = ciHost([[job("test (0/4)", "passed", 1)]]);
  expect(await recheck(fake, [], []).result).toEqual({ kind: "check", fromCi: [] });
  expect(fake.reads()).toBe(0);
});

test("a mapping with no match or a skipped match is not taken from CI", () => {
  expect(
    fromGreenCi(MAPPINGS, [hostCheck("test (0/4)", "passed"), hostCheck("test (1/4)", "skipped")]),
  ).toEqual([]);
});

test("a ci pattern matches the whole name, with * as any text", () => {
  expect(ciPattern("test (*)").test("test (2/4)")).toBe(true);
  expect(ciPattern("test (*)").test("e2e test (2/4)")).toBe(false);
  expect(ciPattern(CHECK_JOB).test(CHECK_JOB)).toBe(true);
  expect(ciPattern("lint").test("lint, format")).toBe(false);
});
