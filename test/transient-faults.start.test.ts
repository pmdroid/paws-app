import { expect, test } from "bun:test";

import {
  FakeClock,
  HostDiskFullError,
  MAX_TRANSIENT_RETRIES,
  RunnerSlotsBusyError,
  USAGE_LIMIT_RETRY_MS,
  systemClock,
} from "../src/core";

import { LinearHttpError } from "../src/linear";

import { HOST_DISK_FULL_THOUGHT } from "../src/loop";
import { UsageLimitPause } from "../src/runner-backend";

import {
  timeout,
  disconnect,
  rateLimit,
  mirrorFetch,
  runWithFault,
} from "./transient-faults-support";

test.each([
  ["a request timeout", timeout],
  ["a dropped connection", disconnect],
])(
  "%s while a run starts is retried and the task still reaches Closeout",
  async (_label, error) => {
    const result = await runWithFault({ error, times: 1 });
    expect(result.state, result.detail).toBe("merge_queue");
    expect(result.errors, result.detail).toEqual([]);
    expect(result.retries, result.detail).toEqual([1]);
    expect(
      result.thoughts.some((body) => body.endsWith("Paws tries again in 1 s.")),
      result.detail,
    ).toBe(true);
    expect(result.runs, result.detail).toEqual(["implement:lost", "implement:ended"]);
    expect(result.implementations, result.detail).toBe(1);
  },
  90_000,
);

test("a full disk while a run starts retries, and the session page says it once within the hour", async () => {
  const result = await runWithFault({
    error: () => new HostDiskFullError("/tmp", 0, "fatal: No space left on device"),
    times: 2,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.retries, result.detail).toEqual([1, 2]);
  expect(
    result.thoughts.filter((body) => body === HOST_DISK_FULL_THOUGHT),
    result.detail,
  ).toEqual([HOST_DISK_FULL_THOUGHT]);
  expect(
    result.thoughts.filter((body) => body.includes("No space left on device")),
    result.detail,
  ).toEqual([]);
}, 90_000);

test("a tracker 503 while the project overview is read lets the task go on without it", async () => {
  const result = await runWithFault({
    error: () => new LinearHttpError(503, "", new Headers()),
    times: 1,
    overview: true,
  });
  expect(result.faults, result.detail).toBe(1);
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.retries, result.detail).toEqual([]);
  expect(result.errors, result.detail).toEqual([]);
  expect(result.states, result.detail).not.toContain("failed");
}, 90_000);

test("a mirror fetch that times out once during a run is retried and the run continues", async () => {
  const result = await runWithFault({
    error: mirrorFetch(
      "fatal: unable to access 'https://github.com/acme/widgets.git/': Connection timed out after 300009 milliseconds\n",
    ),
    times: 1,
    clock: new FakeClock(Date.now()),
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.states, result.detail).not.toContain("failed");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual([0]);
  expect(result.waits, result.detail).toEqual([{ delayMs: 300_000, runningJobs: 0 }]);
  expect(result.questions, result.detail).toEqual([]);
  expect(
    result.journal.some((body) => body.includes("Connection timed out")),
    result.detail,
  ).toBe(true);
  expect(result.implementations, result.detail).toBe(1);
}, 90_000);

test("a tracker rate limit while a run starts is waited out without spending a retry", async () => {
  const result = await runWithFault({ error: rateLimit, times: 1 });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual([0]);
}, 90_000);

test("an agent usage limit waits for its reset without spending retries or failing the task", async () => {
  const usageLimit = () => new UsageLimitPause("claude", systemClock.now() + 200, null, null);
  const result = await runWithFault({ error: usageLimit, times: MAX_TRANSIENT_RETRIES + 2 });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual(Array(MAX_TRANSIENT_RETRIES + 2).fill(0));
  expect(result.states, result.detail).not.toContain("failed");
  expect(result.events, result.detail).toContain("deferred");
  expect(result.events, result.detail).not.toContain("lease_expired");
}, 90_000);

test("a usage limit days away is rechecked every 15 minutes and posts one notice", async () => {
  const clock = new FakeClock(Date.now());
  const DAYS = 3 * 24 * 60 * 60_000;
  const result = await runWithFault({
    error: () => new UsageLimitPause("claude", clock.now() + DAYS, clock.now() + DAYS, null),
    times: 3,
    clock,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.waits.length, result.detail).toBeGreaterThanOrEqual(3);
  for (const wait of result.waits)
    expect(wait.delayMs, result.detail).toBeLessThanOrEqual(USAGE_LIMIT_RETRY_MS);
  expect(
    result.actions.filter((body) => body.includes("usage limit is reached")),
    result.detail,
  ).toHaveLength(1);
  expect(
    result.thoughts.filter((body) => body.includes("usage limit")),
    result.detail,
  ).toEqual([]);
}, 90_000);

test("a helper that finds every runner slot busy waits without spending retries or failing the task", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: () => new RunnerSlotsBusyError(),
    times: MAX_TRANSIENT_RETRIES + 12,
    clock,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(new Set(result.retries), result.detail).toEqual(new Set([0]));
  expect(result.states, result.detail).not.toContain("failed");
  expect(result.events, result.detail).toContain("deferred");
}, 90_000);
