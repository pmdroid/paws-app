import {
  afterCommit,
  agentListSteps,
  closeIssueVmAwakeSteps,
  moveIssueVmSteps,
  runnerHostVersionSteps,
  runnerWorkSettledSteps,
  runPlacementCommandSteps,
  runnerOccupancySteps,
  type Q,
  errorText,
  getWorkItemSteps,
  issueVmWasAwakeSteps,
  itemOpenRunnerWorkRunsSteps,
  itemRunnerIssueVmSteps,
  latestItemIssueVmSteps,
  latestSealedSnapshotSteps,
  markFailedIssueVmGoneSteps,
  moveFailedIssueVmToDeletingSteps,
  setIssueVmWantSteps,
  undeletedFailedIssueVmsSteps,
  workspaceAgent,
  type Db,
  type IssueVm,
  type IssueVmProvider,
  type Steps,
} from "../db";
import { deleteWithDeadline } from "./delete";
import { journal } from "../journal";
import { issueVmAdmissionSteps, type IssueVmAdmission } from "./admission";
import {
  issueVmOwner,
  issueVmStopFailure,
  scheduleIssueVmAdvanceSteps,
  type IssueVmDriver,
} from "./lifecycle";
import { recordIssueVmSteps, revokeIssueVmRunnerSteps } from "./records";
import type { NewVmRunner } from "./runner-release";

export const ENDED_ITEM_STATES = ["completed", "merged", "cancelled", "failed"];

export type IssueVmSession = { runId: string; generation: number; sessionId: string };

export type IssueVmReplacement =
  | { failed: string; outcome: "replaced"; vm: string; session: IssueVmSession | null }
  | { failed: string; outcome: "waiting"; refusal: Exclude<IssueVmAdmission, { ok: true }> }
  | { failed: string; outcome: "not_needed" };

export type IssueVmReplacementResult = IssueVmReplacement & { oldDeleted: boolean };

export type IssueVmReplacer = { sweep(): Promise<IssueVmReplacementResult[]> };

export function* retireForReplacementSteps(q: Q, vm: IssueVm, now: number) {
  const input = { id: vm.id, generation: vm.generation, now };
  const moved =
    vm.state === "failed"
      ? yield* moveFailedIssueVmToDeletingSteps(q, input)
      : yield* moveIssueVmSteps(q, {
          ...input,
          set: { state: "deleting", operation: null, deadlineAt: null, failure: null },
        });
  if (!moved) return false;
  yield* closeIssueVmAwakeSteps(q, { issueVmId: vm.id, now });
  yield* revokeIssueVmRunnerSteps(q, vm, now);
  return true;
}

export function* requestIssueVmReplacementSteps(
  q: Q,
  itemId: string,
  runId: string,
  askedAt: number,
  now: number,
) {
  const vm = yield* latestItemIssueVmSteps(q, itemId);
  if (
    !vm ||
    vm.createdAt > askedAt ||
    !vm.runnerId ||
    !["awake", "asleep", "unknown"].includes(vm.state)
  )
    return;
  const command = yield* runPlacementCommandSteps(q, runId);
  if (command?.runnerId !== vm.runnerId) return;
  if (!(yield* runnerWorkSettledSteps(q, runId, now)))
    throw new Error("The VM still has active work.");
  // Why: Re-enter normal admission after deletion so the next VM uses current settings.
  if (!(yield* retireForReplacementSteps(q, vm, now)))
    throw new Error("The VM changed while answering. Please try again.");
}

/* Why: A preparation leaves no run command on the VM, so `requestIssueVmReplacementSteps` would skip it.
 * The failure can come late, so only the VM of its runner counts. One that is already on its way out needs no second replacement. */
export function* replaceUnpreparedIssueVmSteps(
  q: Q,
  itemId: string,
  runnerId: string,
  now: number,
): Steps<{ replaced: string } | "busy" | null> {
  const latest = yield* latestItemIssueVmSteps(q, itemId);
  const vm = yield* itemRunnerIssueVmSteps(q, itemId, runnerId);
  if (!vm?.runnerId || vm.provider === "host") return null;
  if (vm.id !== latest?.id || !["awake", "asleep", "unknown"].includes(vm.state))
    return { replaced: vm.id };
  // Why: Each retry gets a new run, so work that is still open can belong to an earlier one.
  for (const { runId } of yield* itemOpenRunnerWorkRunsSteps(q, itemId))
    if (!(yield* runnerWorkSettledSteps(q, runId, now))) return "busy";
  // Why: Something else changed the VM meanwhile, so the next retry looks again.
  if (!(yield* retireForReplacementSteps(q, vm, now))) return "busy";
  afterCommit(q, () => journal(`issue_vm_recycled vm=${vm.id} item=${itemId} reason=prepare`));
  return { replaced: vm.id };
}

/* Invariant: A VM keeps the agents and the runner it was made with. When its issue's next turn needs another agent, or its runner is not the release Paws puts on new VMs, the VM is deleted as soon as nothing runs on it, and placement makes a new VM with the agents and runner of now. */
export function* replaceOldIssueVmSteps(
  q: Q,
  input: {
    itemId: string;
    runId: string | null;
    agents: readonly string[];
    runner: NewVmRunner | null;
    now: number;
  },
) {
  const { itemId, runId, agents, runner, now } = input;
  const vm = yield* latestItemIssueVmSteps(q, itemId);
  if (!vm?.runnerId || vm.operation || !["awake", "asleep"].includes(vm.state)) return false;
  const needed = agents.filter((agent) => workspaceAgent(q, vm.workspaceId, agent)?.program);
  const list = needed.length && vm.agentsSha256 ? yield* agentListSteps(q, vm.agentsSha256) : [];
  const missing = needed.find((agent) => !list.some((program) => program.agent === agent));
  const had = yield* runnerHostVersionSteps(q, vm.runnerId);
  /* Why: A VM this Paws made after it moved to its runner got the newest runner its backend has,
   * so a new one would get the same, and the issue would get a new VM at every turn. */
  const current =
    runner !== null && had !== null && had !== runner.version && vm.createdAt < runner.since
      ? runner.version
      : null;
  if (missing === undefined && current === null) return false;
  if (runId !== null && !(yield* runnerWorkSettledSteps(q, runId, now))) return false;
  if ((yield* runnerOccupancySteps(q, vm.runnerId, now, runId ?? "")).occupied > 0) return false;
  if (!(yield* retireForReplacementSteps(q, vm, now))) return false;
  afterCommit(q, () => {
    const reason = missing === undefined ? `runner=${had}` : `missing=${missing}`;
    journal(`issue_vm_deleting vm=${vm.id} item=${itemId} from=${vm.state} ${reason}`);
    if (current !== null)
      journal(
        `issue_vm_recycled vm=${vm.id} item=${itemId} reason=runner had=${had} current=${current}`,
      );
  });
  return true;
}

export function createIssueVmReplacer(
  store: Db,
  options: { drivers: Partial<Record<IssueVmProvider, IssueVmDriver>>; now?: () => number },
): IssueVmReplacer {
  const now = options.now ?? Date.now;

  /* Invariant: Only a VM that worked before gets a copy. One that failed without its agent keeps the operation "create", and its item is placed again with the agent, host and provider that fit now. */
  function replace(failed: IssueVm) {
    const at = now();
    return store.transaction(function* (q): Steps<IssueVmReplacement> {
      const { itemId } = failed;
      // Invariant: An execution never gets a second VM.
      if (itemId === null) return { failed: failed.id, outcome: "not_needed" };
      const item = yield* getWorkItemSteps(q, itemId);
      const latest = yield* latestItemIssueVmSteps(q, itemId);
      if (
        item === null ||
        ENDED_ITEM_STATES.includes(item.state) ||
        latest?.id !== failed.id ||
        (failed.failure !== issueVmStopFailure("create") &&
          (failed.operation === "create" || !(yield* issueVmWasAwakeSteps(q, failed.id))))
      )
        return { failed: failed.id, outcome: "not_needed" };
      const admission = yield* issueVmAdmissionSteps(q, {
        ...failed,
        provisionedSize: undefined,
        at,
      });
      if (!admission.ok) return { failed: failed.id, outcome: "waiting", refusal: admission };
      const { workspaceId, memberUserId, provider, hostRunnerId, spec } = failed;
      const fields = { workspaceId, itemId, memberUserId, provider, hostRunnerId, spec, now: at };
      const vm = yield* recordIssueVmSteps(q, fields);
      if (failed.want === "asleep")
        yield* setIssueVmWantSteps(q, { id: vm, want: "asleep", now: at });
      yield* scheduleIssueVmAdvanceSteps(q, { id: vm, now: at });
      const snapshot = item.currentRunId
        ? yield* latestSealedSnapshotSteps(q, item.currentRunId)
        : null;
      const session =
        snapshot === null
          ? null
          : {
              runId: item.currentRunId!,
              generation: snapshot.generation,
              sessionId: snapshot.sessionId,
            };
      return { failed: failed.id, outcome: "replaced", vm, session };
    });
  }

  async function removeOld(failed: IssueVm, driver: IssueVmDriver, keepRow: boolean) {
    await deleteWithDeadline(driver, failed);
    const at = now();
    await store.transaction(function* (q) {
      yield* revokeIssueVmRunnerSteps(q, failed, at);
      if (!keepRow) yield* markFailedIssueVmGoneSteps(q, { ...failed, now: at });
    });
  }

  async function handle(failed: IssueVm): Promise<IssueVmReplacementResult | null> {
    const driver = Object.hasOwn(options.drivers, failed.provider)
      ? options.drivers[failed.provider]
      : undefined;
    if (!driver) return null;
    if (driver.retireInsteadOfSleep || driver.placementProblem) {
      const at = now();
      const retiring = await store.transaction((q) => retireForReplacementSteps(q, failed, at));
      if (retiring)
        journal(`issue_vm_deleting vm=${failed.id} ${issueVmOwner(failed)} from=failed`);
      return null;
    }
    const replaced = await replace(failed);
    if (replaced.outcome === "waiting")
      journal(
        `issue_vm_replacement_waiting vm=${failed.id} ${issueVmOwner(failed)} reason=${replaced.refusal.reason}`,
      );
    if (replaced.outcome === "replaced")
      journal(
        `issue_vm_replaced vm=${failed.id} ${issueVmOwner(failed)} by=${replaced.vm} session=${replaced.session?.generation ?? "none"}`,
      );
    try {
      await removeOld(failed, driver, replaced.outcome === "waiting");
      return { ...replaced, oldDeleted: true };
    } catch (error) {
      journal(`issue_vm_delete_failed vm=${failed.id} error=${JSON.stringify(errorText(error))}`);
      return { ...replaced, oldDeleted: false };
    }
  }

  return {
    async sweep() {
      const failed = await store.run((q) => undeletedFailedIssueVmsSteps(q));
      const results = await Promise.all(
        failed.map((vm) =>
          handle(vm).catch((error: unknown) => {
            journal(
              `issue_vm_replacement_failed vm=${vm.id} error=${JSON.stringify(errorText(error))}`,
            );
            return null;
          }),
        ),
      );
      return results.filter((result) => result !== null);
    },
  };
}
