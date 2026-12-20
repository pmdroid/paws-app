import {
  lockIssueVmSteps,
  saveIssueVmProviderProgressSteps,
  type Db,
  type IssueVm,
  type IssueVmProviderProgress,
} from "../db";
import { journal } from "../journal";
import type { VmLifecycleFailureCode, VmLifecycleReporter, VmLifecycleStage } from "../plugins";
import type { IssueVmCall } from "./lifecycle";

const STAGES = {
  create: [
    "allocating",
    "securing_network",
    "booting",
    "installing_packages",
    "installing_runner",
    "waiting_for_runner",
    "failed",
  ],
  sleep: ["sleeping", "failed"],
  wake: ["waking", "securing_network", "booting", "failed"],
  delete: ["removing", "failed"],
} satisfies Record<IssueVmProviderProgress["operation"], (VmLifecycleStage | "failed")[]>;

const FAILURE_CODES = {
  provider_unavailable: "The provider did not respond.",
  network_policy: "Network protection could not be verified.",
  install_failed: "The runner installation did not complete.",
  timed_out: "The provider did not finish in time.",
} satisfies Record<VmLifecycleFailureCode, string>;

export function providerProgressFailure(code: string | undefined) {
  return typeof code === "string" && Object.hasOwn(FAILURE_CODES, code)
    ? FAILURE_CODES[code as VmLifecycleFailureCode]
    : null;
}

export function activeProviderProgress(
  vm: Pick<IssueVm, "providerProgress" | "generation" | "operation" | "state">,
) {
  const progress = vm.providerProgress;
  if (!progress || vm.generation !== progress.generation) return null;
  const active = vm.state === "deleting" ? "delete" : vm.operation;
  return active === progress.operation ? progress : null;
}

export function createIssueVmProgressReporter(
  store: Db,
  id: string,
  operation: IssueVmProviderProgress["operation"],
  call: IssueVmCall,
  now: () => number,
): VmLifecycleReporter {
  const stages: readonly string[] = STAGES[operation];
  return {
    async report(event) {
      if (call.signal.aborted || !event || typeof event.stage !== "string") return;
      const stage = event.stage;
      const rank = stages.indexOf(stage);
      if (rank < 0) return;
      const code = event.stage === "failed" ? event.code : undefined;
      if (stage === "failed" && !providerProgressFailure(code)) return;
      try {
        await store.transaction(function* (q) {
          const vm = yield* lockIssueVmSteps(q, id);
          const at = now();
          if (
            call.signal.aborted ||
            !vm ||
            vm.releasedAt != null ||
            vm.deletedAt !== null ||
            vm.generation !== call.generation ||
            vm.deadlineAt === null ||
            vm.deadlineAt <= at ||
            (operation === "delete" ? vm.state !== "deleting" : vm.operation !== operation)
          )
            return;
          const previous = activeProviderProgress(vm);
          if (previous && stages.indexOf(previous.stage) >= rank) return;
          yield* saveIssueVmProviderProgressSteps(q, id, {
            generation: call.generation,
            operation,
            stage,
            at,
            ...(code === undefined
              ? {}
              : { code, ...(previous ? { previousStage: previous.stage } : {}) }),
          });
        });
      } catch {
        // Progress is advisory; normal polling and reconciliation still work.
        journal("issue_vm_provider_progress_not_recorded");
      }
    },
  };
}
