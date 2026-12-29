import { configFromSections, issueVmSettings } from "../config";
import {
  ISSUE_VM_DELETE_MAX_FAILURES,
  agentListSteps,
  closeIssueVmAwakeSteps,
  deletingIssueVmsSteps,
  errorText,
  issueVmsToDeleteSteps,
  moveIssueVmSteps,
  readSettingSectionsSteps,
  workspaceAgent,
  type Db,
  type IssueVm,
  type IssueVmMove,
  type Q,
  type Steps,
} from "../db";
import { journal } from "../journal";
import type { IssueVmDrivers } from "./dispatch";
import { revokeIssueVmRunnerSteps } from "./records";

const ISSUE_VM_DELETE_MS = 5 * 60_000;
export const ISSUE_VM_DELETE_RETRY_MS = 60_000;
export const ISSUE_VM_DELETE_SLOW_RETRY_MS = 60 * 60_000;
const HOUR = 3_600_000;
const MAX_FAILURE = 500;

type IssueVmDeleter = { claim(): Promise<string[]>; sweep(): Promise<void> };

function* issueVmIdleCutoffSteps(q: Q, at: number) {
  const sections = yield* readSettingSectionsSteps(q, ["issue_vm"]);
  const { deleteAfterHours } = issueVmSettings(configFromSections(sections).issueVm);
  return at - deleteAfterHours * HOUR;
}

type Outdated = { agent: string; had: string; current: string } | null;

function* outdatedAgentSteps(q: Q, vm: IssueVm): Steps<Outdated> {
  if (!vm.agentsSha256) return null;
  for (const { agent, id, version } of yield* agentListSteps(q, vm.agentsSha256)) {
    const program = workspaceAgent(q, vm.workspaceId, agent)?.program;
    if (program && program.id !== id) return { agent, had: version, current: program.version };
  }
  return null;
}

export function createIssueVmDeleter(
  store: Db,
  options: {
    drivers: IssueVmDrivers;
    now?: () => number;
    deleteMs?: number;
    retryMs?: number;
    slowRetryMs?: number;
  },
): IssueVmDeleter {
  const now = options.now ?? Date.now;
  const deleteMs = options.deleteMs ?? ISSUE_VM_DELETE_MS;
  const retryMs = options.retryMs ?? ISSUE_VM_DELETE_RETRY_MS;
  const slowRetryMs = options.slowRetryMs ?? ISSUE_VM_DELETE_SLOW_RETRY_MS;

  const move = (vm: IssueVm, set: IssueVmMove, at: number) =>
    store.transaction(function* (q) {
      if (!(yield* moveIssueVmSteps(q, { id: vm.id, generation: vm.generation, set, now: at })))
        return false;
      if (set.state === "deleted") yield* revokeIssueVmRunnerSteps(q, vm, at);
      return true;
    });

  const driverFor = (vm: IssueVm) =>
    Object.hasOwn(options.drivers, vm.provider) ? options.drivers[vm.provider] : undefined;
  const missing = (vm: IssueVm) =>
    `No driver for ${vm.provider}. Restore the provider to retry deletion or verify and remove the remote VM manually. Paws keeps the VM identifier until deletion is confirmed.`;
  async function attempt(vm: IssueVm) {
    const driver = driverFor(vm);
    if (!driver) {
      await move(vm, { failure: missing(vm), deadlineAt: now() + retryMs }, now());
      return;
    }
    if (!(await move(vm, { deadlineAt: now() + deleteMs + retryMs }, now()))) return;
    const begun = { ...vm, generation: vm.generation + 1 };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deleteMs);
    const running = driver.delete(vm.id, {
      generation: begun.generation,
      providerState: vm.providerState,
      signal: controller.signal,
    });
    running.catch(() => undefined);
    try {
      await Promise.race([
        running,
        new Promise((_, reject) =>
          controller.signal.addEventListener("abort", () =>
            reject(new Error("The VM was not deleted before its deadline")),
          ),
        ),
      ]);
    } catch (error) {
      const failure = errorText(error).slice(0, MAX_FAILURE);
      const at = now();
      const deleteFailures = vm.deleteFailures + 1;
      /* Why: A delete that keeps failing must stop holding its item and its budget place.
       * The VM may still exist at its provider, so Paws keeps retrying with a longer interval.
       */
      const stuck = deleteFailures >= ISSUE_VM_DELETE_MAX_FAILURES;
      const set: IssueVmMove = {
        failure,
        deleteFailures,
        deadlineAt: at + (stuck ? slowRetryMs : retryMs),
        ...(stuck && (vm.releasedAt ?? null) === null ? { releasedAt: at } : {}),
      };
      if (await move(begun, set, at))
        journal(
          `issue_vm_delete_failed vm=${vm.id} error=${JSON.stringify(failure)} failures=${deleteFailures}`,
        );
      return;
    } finally {
      clearTimeout(timer);
    }
    if (await move(begun, { state: "deleted", failure: null, deadlineAt: null }, now()))
      journal(`issue_vm_deleted vm=${vm.id} item=${vm.itemId}`);
  }

  return {
    async claim() {
      const at = now();
      const claimed = await store.transaction(function* (q) {
        const found = yield* issueVmsToDeleteSteps(q, {
          asleepBefore: yield* issueVmIdleCutoffSteps(q, at),
        });
        const moved: { vm: IssueVm; old: Outdated }[] = [];
        for (const vm of found) {
          if (!driverFor(vm)) {
            const failure = missing(vm);
            if (vm.failure !== failure)
              yield* moveIssueVmSteps(q, {
                id: vm.id,
                generation: vm.generation,
                set: { failure },
                now: at,
              });
            continue;
          }
          const set = {
            state: "deleting",
            operation: null,
            deadlineAt: null,
            failure: null,
          } as const;
          if (!(yield* moveIssueVmSteps(q, { id: vm.id, generation: vm.generation, set, now: at })))
            continue;
          yield* closeIssueVmAwakeSteps(q, { issueVmId: vm.id, now: at });
          moved.push({ vm, old: yield* outdatedAgentSteps(q, vm) });
        }
        return moved;
      });
      for (const { vm, old } of claimed) {
        journal(`issue_vm_deleting vm=${vm.id} item=${vm.itemId} from=${vm.state}`);
        if (old)
          journal(
            `issue_vm_recycled vm=${vm.id} reason=agent agent=${old.agent} had=${old.had} current=${old.current}`,
          );
      }
      return claimed.map(({ vm }) => vm.id);
    },
    async sweep() {
      const at = now();
      const due = (await store.run((q) => deletingIssueVmsSteps(q))).filter(
        (vm) => vm.deadlineAt === null || vm.deadlineAt <= at,
      );
      await Promise.all(
        due.map((vm) =>
          attempt(vm).catch((error: unknown) => {
            journal(`issue_vm_delete_failed vm=${vm.id} error=${JSON.stringify(errorText(error))}`);
          }),
        ),
      );
    },
  };
}
