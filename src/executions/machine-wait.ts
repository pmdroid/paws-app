import {
  getWorkItemSteps,
  hasLiveIssueVm,
  itemWorkRunSteps,
  latestItemIssueVmSteps,
  runnerAvailabilitySteps,
  runRunnerAvailabilitySteps,
  type IssueVm,
  type Q,
  type RunnerAvailability,
  type Steps,
} from "../db";

export const RUNNER_OFFLINE_MS = 60_000;

export type WorkMachine = RunnerAvailability & { issueVm?: boolean };

/* Invariant: The machine that has the checkout of this work: its own VM, or else the runner of the last turn. Null when
 * the work gets another machine, so nothing waits for the one that ran it.
 */
export function* workMachineSteps(q: Q, itemId: string): Steps<WorkMachine | null> {
  const vm = yield* latestItemIssueVmSteps(q, itemId);
  if (vm) {
    if (!hasLiveIssueVm(vm) || !vm.runnerId) return null;
    const runner = yield* runnerAvailabilitySteps(q, vm.runnerId);
    return runner && { ...runner, issueVm: true };
  }
  const item = yield* getWorkItemSteps(q, itemId);
  const runId = item && (yield* itemWorkRunSteps(q, item));
  return runId ? yield* runRunnerAvailabilitySteps(q, runId) : null;
}

/* Invariant: Why the VM of this work can't take a command yet, or null when it can or when there is none. */
export function issueVmWaitLine(vm: IssueVm | null): string | null {
  if (!vm || !hasLiveIssueVm(vm)) return null;
  switch (vm.state) {
    case "awake":
      return vm.operation === null ? null : "Waiting for its issue VM to wake";
    case "creating":
      return "Waiting for its issue VM to be created";
    case "deleting":
      return "Waiting for its old issue VM to be deleted";
    case "failed":
      return "Waiting for its issue VM to be replaced";
    case "unknown":
      return "Waiting for its issue VM to answer";
    default:
      return "Waiting for its issue VM to wake";
  }
}

export function machineWaitLine(runner: WorkMachine | null, now: number): string | null {
  if (runner === null) return null;
  const removed = runner.revoked || runner.status === "revoked";
  const offline = runner.lastSeenAt === null || runner.lastSeenAt <= now - RUNNER_OFFLINE_MS;
  if (runner.issueVm) {
    if (removed) return "Waiting: the issue VM's runner was removed.";
    if (runner.status === "paused") return "Waiting: the issue VM's runner is paused.";
    return offline ? "Waiting: the issue VM's runner is offline." : null;
  }
  if (removed) return "Waiting for a runner. The previous runner was removed.";
  if (runner.status === "paused")
    return `Waiting: runner ${runner.name} is paused. Resume it on the Runners page.`;
  return offline
    ? `Waiting: runner ${runner.name} is offline. Start it again so it reconnects.`
    : null;
}
