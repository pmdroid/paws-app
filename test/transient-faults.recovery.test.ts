import { expect, test } from "bun:test";

import { FakeClock, JOB_KIND } from "../src/core";

import { HOUR_MS, busyRunner, errorRows, runWithFault } from "./transient-faults-support";

test("a 60 minute wait for a runner slot accrues no awake time and does not bounce", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: busyRunner,
    times: Infinity,
    clock,
    untilMs: 60 * 60_000,
  });
  expect(result.awakeMs, result.detail).toBe(0);
  expect(result.waitingMs, result.detail).toBeGreaterThanOrEqual(60 * 60_000);
  expect(result.events, result.detail).not.toContain("lease_expired");
  expect(result.events, result.detail).not.toContain("recovered");
  expect(result.states, result.detail).not.toContain("recovering");
  expect(
    result.runs.filter((run) => run.startsWith("implement:")),
    result.detail,
  ).toHaveLength(1);
}, 90_000);

test("a capacity error after losing the job lease does not leave an active run", async () => {
  const result = await runWithFault({
    error: busyRunner,
    times: 1,
    clock: new FakeClock(Date.now()),
    loseJobLease: true,
  });
  expect(result.runs, result.detail).toEqual(["implement:lost"]);
  expect(result.capacityWait, result.detail).toBeUndefined();
  expect(result.implementations, result.detail).toBe(0);
}, 60_000);

test("Stop while the task waits for a busy runner pauses it", async () => {
  const clock = new FakeClock(Date.now());
  const result = await runWithFault({
    error: busyRunner,
    times: Infinity,
    clock,
    stopAtMs: 2 * HOUR_MS,
  });
  expect(result.state, result.detail).toBe("paused");
  expect(result.elapsedMs, result.detail).toBeLessThan(2 * HOUR_MS + 5 * 60_000);
  expect(
    result.jobs.filter((job) => job.startsWith(`${JOB_KIND.resume}:pending`)),
    result.detail,
  ).toEqual([]);
}, 90_000);

test("an auth error while the runner's sign-in check passes is retried and the task continues", async () => {
  const result = await runWithFault({ error: () => null, times: 0, authErrors: 1, signedIn: true });
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.retries, result.detail).toEqual([1]);
  expect(result.implementations, result.detail).toBe(2);
  expect(result.signInChecks, result.detail).toEqual(["claude"]);
  expect(result.journal, result.detail).toContain(
    "item ENG-7 retrying auth error: runner goldbox agent claude signed in",
  );
}, 90_000);

test("a fourth auth error within 15 minutes asks instead of retrying", async () => {
  const result = await runWithFault({ error: () => null, times: 0, authErrors: 4, signedIn: true });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.implementations, result.detail).toBe(4);
  expect(result.retries, result.detail).toEqual([1, 2, 3]);
  expect(result.journal.filter((line) => line.includes("retrying auth error"))).toHaveLength(3);
}, 90_000);

test.each(errorRows)(
  "%s",
  async (_, row) => {
    const result = await runWithFault(row.fault);
    expect(result.state, result.detail).toBe(row.state);
    expect(result.states, result.detail).not.toContain("failed");
    const asked = result.questions.map((question) => question.body);
    if (row.asks === null) expect(asked, result.detail).toEqual([]);
    else expect(asked, result.detail).toEqual([expect.stringMatching(row.asks)]);
    expect(result.faults, result.detail).toBe(row.faults as number);
  },
  90_000,
);
