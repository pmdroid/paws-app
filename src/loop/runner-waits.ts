import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runDir, type runAgent } from "../acp";
import { loadSettings, resolveAgentProfiles } from "../config";
import {
  JOB_KIND,
  RUNNER_CAPACITY_WAIT_MS,
  RUNNER_UPGRADE_WAIT_MS,
  RunnerCapacityWait,
  RunnerUpgradeWait,
  RunnerUnavailableError,
  placementWaitMs,
  resumeRetrySpreadMs,
  systemClock,
} from "../core";
import {
  accrueAwake,
  activeRunnerIdsSteps,
  afterCommit,
  getWorkItemSteps,
  hasLiveIssueVm,
  latestItemIssueVmSteps,
  markJobAwakeWait,
  releaseIssueVmSteps,
  runnerCapacityWait,
  type Db,
  type Job,
  type Q,
  type RunnerCapacityWaitState,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { journal, journalCaught } from "../journal";
import { issueVmAllowanceSteps } from "../issue-vm";
import {
  PlacementUnavailableError,
  capacityWaitReadySteps,
  itemOwnerScopeSteps,
} from "../runner-placement";
import { waitForMergeTurn, waitForRunnerSlot } from "./merge-jobs";
import type { OrchestratorOptions } from "./orchestrator";
import { PULL_REVIEW_POLL_MS } from "./pull-reviews";
import { helperProfile } from "./task-classifier";

/** The orchestrator state the runner and helper waits read. Nothing here is copied or cached. */
export type RunnerWaitState = {
  readonly store: Db;
  readonly options: OrchestratorOptions;
  /** The orchestrator's own Map of leased jobs by item id. */
  readonly leasedJobs: Map<string, Job>;
  /** Reads the field at each call: shutdown reassigns it. */
  readonly shuttingDown: () => boolean;
  readonly now: () => number;
};

export function* issueVmsOffSteps(
  state: Pick<RunnerWaitState, "options" | "now">,
  q: Q,
  itemId: string,
): Steps<boolean> {
  const { issueVm, issueVmsOn, issueVmProvidersAvailable } = state.options;
  if (!issueVm || issueVmProvidersAvailable?.() === false) return true;
  const scope = yield* itemOwnerScopeSteps(q, itemId);
  if (!scope) return false;
  const owner = {
    workspaceId: scope.workspaceId,
    memberUserId: scope.ownerUserId,
    at: state.now(),
  };
  if (issueVmsOn) return !(yield* issueVmsOn(q, owner));
  return (yield* issueVmAllowanceSteps(q, owner)) === 0;
}

export function* ownerRunnerInsteadSteps(
  state: Pick<RunnerWaitState, "options" | "now">,
  q: Q,
  itemId: string,
): Steps<boolean> {
  const preview = state.options.intakePlacement?.previewSteps;
  const item = yield* getWorkItemSteps(q, itemId);
  if (!preview || !item?.brief?.issueVmIntake || !item.sessionKey || item.state !== "queued")
    return false;
  const vm = yield* latestItemIssueVmSteps(q, itemId);
  const live = hasLiveIssueVm(vm);
  if (live && (vm!.state !== "creating" || vm!.runnerId !== null)) return false;
  try {
    const candidates = yield* preview(q, {
      sessionId: item.sessionKey,
      purpose: "helper",
      role: "implementer",
      profile: helperProfile(
        resolveAgentProfiles(loadSettings(state.options.pawsRoot)).implementer,
      ),
    });
    if (!candidates.length) return false;
  } catch (error) {
    if (!(error instanceof PlacementUnavailableError)) throw error;
    journalCaught(error, "runner-waits.ownerRunnerInstead.preview", itemId);
    return false;
  }
  if (live && !(yield* releaseIssueVmSteps(q, { id: vm!.id, now: state.now() }))) return false;
  if (live) afterCommit(q, () => journal(`issue_vm_released vm=${vm!.id} item=${itemId}`));
  return true;
}

export async function nextRunnerWait(
  state: RunnerWaitState,
  job: Job,
  caught: unknown,
): Promise<RunnerCapacityWaitState | null> {
  const error = capacityWaitIn(caught);
  if (!error) return null;
  const busy = error.runnerIds.length > 0;
  const previous = runnerCapacityWait(job.payload);
  // A busy runner is waited for without limit. Only a wait with no runner offered runs out, and
  // its clock starts when the runners stop being offered.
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

export function helperRunner(
  state: RunnerWaitState,

  item: WorkItemRecord,
  purpose: "classify" | "select_repository",
): typeof runAgent | undefined {
  if (!state.options.remoteExecution) return undefined;
  if (!item.sessionKey) throw new Error("Remote helper requires a Linear session");
  const { remoteExecution } = state.options;
  const sessionId = item.sessionKey;
  return async (input) => {
    const vm = item.brief?.issueVmIntake
      ? await state.store.run((q) => latestItemIssueVmSteps(q, item.id))
      : null;
    const vmReady = vm?.state === "awake" && !vm.operation && vm.runnerId;
    if (
      item.brief?.issueVmIntake &&
      !vmReady &&
      !(await state.store.run((q) => issueVmsOffSteps(state, q, item.id))) &&
      !(await state.store.transaction((q) => ownerRunnerInsteadSteps(state, q, item.id)))
    )
      throw new RunnerUnavailableError("Waiting for its issue VM to be created");
    return remoteExecution.agentForSession(
      sessionId,
      purpose,
      helperLaneWait(state, item.id),
      item.id,
      vmReady || undefined,
    )(input);
  };
}

/** Time a helper spends held back by a busy helper lane counts as waiting, not work. */
function helperLaneWait(
  state: RunnerWaitState,
  itemId: string,
): (waiting: boolean) => Promise<void> {
  return async (waiting) => {
    const job = state.leasedJobs.get(itemId);
    if (!job) return;
    const clock = state.options.clock ?? systemClock;
    await markJobAwakeWait(state.store, job, waiting, clock.mono(), clock.now(), "runner");
  };
}

/** Where a runner-backed run stages the agent's input files; it is no checkout. */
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

/** Records awake time up to this instant, under the item's category before the next wait. */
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
