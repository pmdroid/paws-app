import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runDir } from "../acp";
import {
  JOB_KIND,
  RUNNER_CAPACITY_WAIT_MS,
  RUNNER_UPGRADE_WAIT_MS,
  RunnerCapacityWait,
  RunnerUpgradeWait,
  placementWaitMs,
  resumeRetrySpreadMs,
  systemClock,
} from "../core";
import {
  accrueAwake,
  activeRunnerIdsSteps,
  getWorkItemSteps,
  markJobAwakeWait,
  runnerCapacityWait,
  type Db,
  type Job,
  type RunnerCapacityWaitState,
} from "../db";
import { capacityWaitReadySteps } from "../runner-placement";
import { waitForMergeTurn, waitForRunnerSlot } from "./merge-jobs";
import type { OrchestratorOptions } from "./orchestrator";
import { PULL_REVIEW_POLL_MS } from "./pull-reviews";

export type RunnerWaitState = {
  readonly store: Db;
  readonly options: OrchestratorOptions;
  readonly leasedJobs: Map<string, Job>;
  readonly shuttingDown: () => boolean;
  readonly now: () => number;
};

export async function nextRunnerWait(
  state: RunnerWaitState,
  job: Job,
  caught: unknown,
): Promise<RunnerCapacityWaitState | null> {
  const error = capacityWaitIn(caught);
  if (!error) return null;
  const busy = error.runnerIds.length > 0;
  const previous = runnerCapacityWait(job.payload);
  const upgrade = error instanceof RunnerUpgradeWait;
  const kept =
    previous &&
    previous.runnerIds.length > 0 === busy &&
    Boolean(previous.runnerFault) === error.runnerFault;
  const waited = kept && (!upgrade || previous.reason === error.message) ? previous : null;
  if (
    !busy &&
    !error.modelWait &&
    !error.runnerFault &&
    waited &&
    state.now() - waited.since >= waitLimitMs(upgrade)
  )
    return null;
  return {
    since: waited?.since ?? state.now(),
    attempt: waited ? waited.attempt + 1 : 0,
    runnerIds: error.runnerIds,
    ...(error.modelProbe ? { modelProbe: error.modelProbe } : {}),
    ...(error.accountLimits.length ? { accountLimits: error.accountLimits } : {}),
    online: waited?.online ?? (await state.store.run((q) => activeRunnerIdsSteps(q, state.now()))),
    ...(error.holdMs === undefined ? {} : { holdMs: error.holdMs }),
    ...(error.modelWait || upgrade || error.runnerFault ? { reason: error.message } : {}),
    ...(upgrade ? { upgrade } : {}),
    ...(error.runnerFault ? { runnerFault: true } : {}),
  };
}

const waitLimitMs = (upgrade?: boolean) =>
  upgrade ? RUNNER_UPGRADE_WAIT_MS : RUNNER_CAPACITY_WAIT_MS;

export function runnerWaitMs(
  state: RunnerWaitState,
  wait: RunnerCapacityWaitState,
  recoveringResume = false,
): number {
  const baseMs = placementWaitMs(wait.attempt, state.options.placementPollMs);
  return recoveringResume ? baseMs - resumeRetrySpreadMs(baseMs, state.options.random) : baseMs;
}

export async function waitingForConversation(
  state: RunnerWaitState,

  job: Job,
  context: { isCurrent(): Promise<boolean> },
): Promise<boolean> {
  const itemId = readString(job.payload, "itemId");
  const talk = itemId === null ? null : await state.options.conversations?.();
  if (!talk || (await talk.open(itemId!)).length === 0 || !(await context.isCurrent()))
    return false;
  await waitForMergeTurn(state.store, job, state.now(), PULL_REVIEW_POLL_MS);
  return true;
}

export async function waitingForRunnerSlot(
  state: RunnerWaitState,
  job: Job,
  beforePark?: () => Promise<Job>,
): Promise<boolean> {
  const waited = runnerCapacityWait(job.payload);
  const itemId = readString(job.payload, "itemId");
  const item = itemId === null ? null : await state.store.run((q) => getWorkItemSteps(q, itemId));
  if (
    !waited ||
    !item ||
    item.cancelRequested ||
    !["queued", "running", "recovering", "verifying", "merge_queue"].includes(item.state) ||
    state.shuttingDown() ||
    (waited.runnerIds.length === 0 &&
      !waited.runnerFault &&
      state.now() - waited.since >= waitLimitMs(waited.upgrade)) ||
    state.now() - waited.since >= (waited.holdMs ?? Infinity)
  )
    return false;
  const runId = item.currentRunId ?? "";
  const now = state.now();
  if (
    await state.store.run((q) =>
      capacityWaitReadySteps(q, runId, waited, now, state.options.accountChecks),
    )
  )
    return false;
  const next = { ...waited, attempt: waited.attempt + 1 };
  job = (await beforePark?.()) ?? job;
  const delayMs = runnerWaitMs(state, next, job.queue === JOB_KIND.resume);
  await waitForRunnerSlot(state.store, job, state.now(), delayMs, next);
  return true;
}

export function runnerWorkspace(state: RunnerWaitState, runId: string): string {
  const path = join(runDir(state.options.pawsRoot, runId), "workspace");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

export async function waitWithoutAwake(
  state: RunnerWaitState,

  itemId: string,
  reason: "ci" | "runner" | "backoff",
  ms: number,
  signal?: AbortSignal,
  sleep?: (ms: number) => Promise<void>,
): Promise<void> {
  const clock = state.options.clock ?? systemClock;
  const job = state.leasedJobs.get(itemId);
  if (job) await markJobAwakeWait(state.store, job, true, clock.mono(), clock.now(), reason);
  try {
    if (sleep) await sleep(ms);
    else await delay(ms, undefined, signal ? { signal } : {});
  } finally {
    if (job) await markJobAwakeWait(state.store, job, false, clock.mono(), clock.now(), reason);
  }
}

export async function settleItemAwake(
  state: Pick<RunnerWaitState, "store" | "options">,
  itemId: string,
): Promise<void> {
  const clock = state.options.clock ?? systemClock;
  await accrueAwake(state.store, itemId, clock.mono(), clock.now());
}

export function readString(payload: unknown, key: string): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function capacityWaitIn(error: unknown): RunnerCapacityWait | null {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current instanceof RunnerCapacityWait) return current;
    current = current.cause;
  }
  return null;
}
