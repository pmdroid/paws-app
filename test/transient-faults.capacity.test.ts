import { expect, test } from "bun:test";

import {
  FakeClock,
  JOB_KIND,
  MAX_STARTUP_RETRIES,
  RunnerCapacityWait,
  RunnerSlotsBusyError,
} from "../src/core";

import { timeout, HOUR_MS, busyRunner, runWithFault } from "./transient-faults-support";

test("15 placement attempts against a busy runner do not fail the task", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: () => new RunnerCapacityWait(["runner-1"]),
    times: 15,
    clock,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.states, result.detail).not.toContain("failed");
}, 90_000);

test("15 helper placements against a busy slot do not fail the task or spend its attempts", async () => {
  const result = await runWithFault({
    error: () => new RunnerSlotsBusyError(),
    times: 15,
    clock: new FakeClock(Date.now()),
    atClassify: true,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.states, result.detail).not.toContain("failed");
}, 90_000);

test("a failure before the agent starts that keeps coming back asks after its retries instead of leaving it stuck", async () => {
  const result = await runWithFault({ error: timeout, times: Infinity });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.retries, result.detail).toEqual([1, 2, 3]);
  expect(result.errors, result.detail).toEqual([]);
  expect(result.questions.map((question) => question.body).join("\n")).toContain(
    `Paws couldn't start the agent after ${MAX_STARTUP_RETRIES} tries: The operation timed out.`,
  );
  expect(result.implementations, result.detail).toBe(0);
  expect(
    result.jobs.filter((job) => job.startsWith(`${JOB_KIND.resume}:pending`)),
    result.detail,
  ).toEqual([]);
}, 90_000);

test("a non-transient error while the start is prepared retries, then asks", async () => {
  const result = await runWithFault({
    error: () => new Error("Linear refused the issue start"),
    times: Infinity,
  });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.retries, result.detail).toEqual([1, 2, 3]);
  expect(result.errors, result.detail).toEqual([]);
  expect(result.questions.map((question) => question.body).join("\n")).toContain(
    `Paws couldn't start the agent after ${MAX_STARTUP_RETRIES} tries: Linear refused the issue start`,
  );
}, 90_000);

test("a 10-minute retry delay holds no job worker and the task resumes after it", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: () => Object.assign(timeout(), { retryAfterMs: 10 * 60_000 }),
    times: 1,
    clock,
  });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.retries, result.detail).toEqual([1]);
  expect(result.waits, result.detail).toEqual([{ delayMs: 10 * 60_000, runningJobs: 0 }]);
  expect(result.runs, result.detail).toEqual(["implement:lost", "implement:ended"]);
}, 90_000);

test("waiting eight hours for a slot on a busy runner keeps the task deferred without failing", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: busyRunner,
    times: Infinity,
    clock,
    untilMs: 8 * HOUR_MS,
  });
  expect(["running", "recovering"], result.detail).toContain(result.state!);
  // The wait is never counted as a failed attempt.
  expect(new Set(result.retries), result.detail).toEqual(new Set([0]));
  expect(result.states, result.detail).not.toContain("failed");
  expect(result.events, result.detail).not.toContain("run_failed");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.waits.length, result.detail).toBeGreaterThan(30);
  expect(Math.max(...result.waits.map((wait) => wait.delayMs)), result.detail).toBeLessThanOrEqual(
    4 * 60_000,
  );
  expect(result.capacityWait, result.detail).toEqual({
    since: expect.any(Number),
    attempt: expect.any(Number),
    runnerIds: ["runner-1"],
    online: [],
  });
  expect(result.implementations, result.detail).toBe(0);
}, 90_000);
