import { afterEach, expect, test } from "bun:test";
import { RUNNER_UPGRADE_WAIT_MS, RunnerCapacityWait, RunnerUpgradeWait } from "../core";
import type { Job, RunnerCapacityWaitState } from "../db";
import { tempStore } from "../../test/pglite";
import type { OrchestratorOptions } from "./orchestrator";
import { nextRunnerWait, type RunnerWaitState } from "./runner-waits";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

const at = Date.now();
const upgrading = (version: string) =>
  new RunnerUpgradeWait([{ runner: "pascal-paws-2", detail: `upgrading to ${version}` }]);

async function next(error: unknown, previous: RunnerCapacityWaitState | null) {
  const store = await tempStore();
  close = store.close;
  const state: RunnerWaitState = {
    store: store.db,
    options: {} as OrchestratorOptions,
    leasedJobs: new Map(),
    shuttingDown: () => false,
    now: () => at,
  };
  const job = { payload: previous ? { capacityWait: previous } : {} } as Job;
  return nextRunnerWait(state, job, error);
}

const since = (ms: number, version: string) => ({
  since: at - ms,
  attempt: 3,
  runnerIds: [],
  online: [],
  upgrade: true,
  reason: upgrading(version).message,
});

test("an upgrade wait keeps waiting past the hour and stores its message", async () => {
  const wait = await next(upgrading("0.1.139"), since(5 * 60 * 60_000, "0.1.139"));
  expect(wait).toMatchObject({ ...since(5 * 60 * 60_000, "0.1.139"), attempt: 4 });
});

test("an upgrade still reporting the same version after six hours stops waiting", async () => {
  expect(await next(upgrading("0.1.139"), since(RUNNER_UPGRADE_WAIT_MS, "0.1.139"))).toBeNull();
});

test("an upgrade to a new version starts a fresh six hours", async () => {
  const wait = await next(upgrading("0.1.140"), since(RUNNER_UPGRADE_WAIT_MS, "0.1.139"));
  expect(wait).toMatchObject({ since: at, attempt: 0, upgrade: true });
});

test("a runner fault wait outlasts the capacity limit and keeps its reason", async () => {
  const fault = new RunnerCapacityWait(
    [],
    undefined,
    ["A: runner can't read the agent account's skills folder"],
    false,
    [],
    undefined,
    true,
  );
  const previous = {
    since: at - 5 * 60 * 60_000,
    attempt: 3,
    runnerIds: [],
    online: [],
    runnerFault: true,
    reason: fault.message,
  };
  expect(await next(fault, previous)).toMatchObject({ ...previous, attempt: 4 });
  expect(await next(new RunnerCapacityWait([]), previous)).toMatchObject({
    since: at,
    attempt: 0,
  });
});
