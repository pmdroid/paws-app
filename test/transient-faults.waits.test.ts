import { expect, test } from "bun:test";

import {
  FakeClock,
  MAX_TRANSIENT_RETRIES,
  RUNNER_CAPACITY_WAIT_MS,
  RunnerCapacityWait,
} from "../src/core";

import { HOUR_MS, busyRunner, runWithFault } from "./transient-faults-support";

test("a busy runner wait wrapped by agent preparation keeps the task deferred without asking", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: () =>
      new Error(`implementer preparation failed: ${busyRunner().message}`, {
        cause: busyRunner(),
      }),
    times: Infinity,
    clock,
    untilMs: 3 * HOUR_MS,
  });
  expect(["running", "recovering"], result.detail).toContain(result.state!);
  expect(new Set(result.retries), result.detail).toEqual(new Set([0]));
  expect(result.states, result.detail).not.toContain("failed");
  expect(result.states, result.detail).not.toContain("awaiting_input");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.capacityWait, result.detail).toMatchObject({ runnerIds: ["runner-1"] });
}, 90_000);

test("a wait with no runner offered still stops the task after the hour and its retries", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: () => new RunnerCapacityWait([]),
    times: Infinity,
    clock,
    // Each transient retry waits its own hour before it counts.
    untilMs: 12 * HOUR_MS,
  });
  expect(result.state, result.detail).toBe("failed");
  expect(result.elapsedMs, result.detail).toBeGreaterThanOrEqual(
    (MAX_TRANSIENT_RETRIES + 1) * RUNNER_CAPACITY_WAIT_MS,
  );
  expect(result.errors, result.detail).toEqual([
    `Stopped after ${MAX_TRANSIENT_RETRIES} retries. Waiting for a paired runner to come online`,
  ]);
}, 90_000);

test("a wait for a runner that offers the model puts the item back in the queue", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: () => new RunnerCapacityWait([], undefined, ["box: claude does not offer m"], true),
    times: Infinity,
    clock,
    untilMs: 12 * HOUR_MS,
  });
  expect(result.state, result.detail).toBe("queued");
  expect(result.states, result.detail).not.toContain("failed");
  expect(result.states, result.detail).not.toContain("awaiting_input");
  expect(result.errors, result.detail).toEqual([]);
}, 90_000);

test("a busy runner wait that outlasts the hour, then loses its runners, gets a fresh hour", async () => {
  const clock = new FakeClock(Date.now());
  const start = clock.now();
  const result = await runWithFault({
    error: () => (clock.now() - start < 2 * HOUR_MS ? busyRunner() : new RunnerCapacityWait([])),
    times: Infinity,
    clock,
    untilMs: 2 * HOUR_MS + 30 * 60_000,
  });
  expect(["running", "recovering"], result.detail).toContain(result.state!);
  expect(result.capacityWait, result.detail).toMatchObject({ runnerIds: [] });
}, 90_000);
