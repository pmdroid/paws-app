import { setTimeout as delay } from "node:timers/promises";
import {
  confirmIssueVmStartupSteps,
  createRunnerEnrollmentSteps,
  issueVmByIdSteps,
  lockIssueVmSteps,
  markIssueVmTokenMintedSteps,
  runnerHostVersionSteps,
  runnerStandingSteps,
  setIssueVmProvisionedSizeSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
  type IssueVm,
  type Q,
} from "../db";
import type { VmCatalogue } from "../core";
import type { VmLifecycleReporter, VmRunnerBootstrap } from "../plugins";
import { RUNNER_ONLINE_MS } from "../runner-placement";
import { MINIMUM_RUNNER_VERSION, runnerReleaseAtLeast } from "../runner-protocol";
import { workspaceId, workspaceSecret, workspaceTokenHash } from "../workspace";
import { IssueVmCreateAbandonedError } from "./driver";
import type { IssueVmCall, IssueVmDriver, IssueVmPhaseObserver } from "./lifecycle";
import { createIssueVmProgressReporter } from "./provider-progress";
import { DEFAULT_ISSUE_VM, requireIssueVmSize } from "./resources";

type FirstBootSpec = { cpu: number; memoryGb: number; diskGb: number; startupData: string };
type FirstBootReceipt = {
  issuanceId: string;
  expiresAt: number;
  beforeAllocate(): Promise<void>;
  beforePowerOn(vm: { id: string; name: string }): Promise<void>;
};
type FirstBootState =
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "paused"
  | "missing"
  | "unknown"
  | "error";

export type FirstBootIssueVmAdapter = {
  createFirstBoot(
    name: string,
    spec: FirstBootSpec,
    operationId: string,
    receipt: FirstBootReceipt,
    reporter?: VmLifecycleReporter,
  ): Promise<{ name: string; id: string }>;
  status(name: string): Promise<FirstBootState>;
  delete(name: string, reporter?: VmLifecycleReporter): Promise<"deleted" | "missing">;
};

type FirstBootOptions = {
  store: Db;
  adapter: FirstBootIssueVmAdapter;
  bootstrap: Extract<VmRunnerBootstrap, { kind: "first-boot" }>;
  size:
    | NonNullable<IssueVm["provisionedSize"]>
    | readonly NonNullable<IssueVm["provisionedSize"]>[]
    | VmCatalogue;
  namePrefix?: string;
  verifyInbound?(name: string): Promise<void>;
  runnerVersion: string;
  // Security: A separate admission gate; changing it never removes the cleanup driver.
  canCreate(): boolean;
  now?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  onPhase?: IssueVmPhaseObserver;
  allocation?: {
    reserve(id: string, call: IssueVmCall): Promise<void>;
    confirm(id: string, vm: { id: string; name: string }, call: IssueVmCall): Promise<void>;
    remove(id: string, name: string, call: IssueVmCall): Promise<void>;
  };
};

const TEN_MINUTES = 600_000;

export function createFirstBootIssueVmDriver(options: FirstBootOptions): IssueVmDriver {
  const { store, adapter, bootstrap } = options;
  const issueVmName = (id: string) => (options.namePrefix ?? "paws-") + id.toLowerCase();
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((ms, signal) => delay(ms, undefined, { signal }));
  const reporter = (id: string, operation: "create" | "delete", call: IssueVmCall) =>
    createIssueVmProgressReporter(store, id, operation, call, now);

  function* current(q: Q, id: string, call: IssueVmCall) {
    call.signal.throwIfAborted();
    const vm = yield* lockIssueVmSteps(q, id);
    if (
      !vm ||
      vm.state !== "creating" ||
      vm.operation !== "create" ||
      vm.generation !== call.generation ||
      vm.releasedAt != null ||
      (vm.deadlineAt ?? 0) <= now()
    )
      throw new IssueVmCreateAbandonedError(id, call.generation);
    return vm;
  }

  function* checkedIn(q: Q, vm: IssueVm) {
    if (vm.runnerId === null) return false;
    const standing = yield* runnerStandingSteps(q, vm.runnerId);
    if (
      standing?.status !== "active" ||
      standing.revokedAt !== null ||
      standing.lastSeenAt === null ||
      standing.lastSeenAt <= now() - RUNNER_ONLINE_MS
    )
      return false;
    const version = yield* runnerHostVersionSteps(q, vm.runnerId);
    return (
      version === options.runnerVersion && runnerReleaseAtLeast(version, MINIMUM_RUNNER_VERSION)
    );
  }

  async function remove(id: string, call: IssueVmCall) {
    call.signal.throwIfAborted();
    const name = issueVmName(id);
    await reporter(id, "delete", call).report({ stage: "removing" });
    if (options.allocation) {
      await options.allocation.remove(id, name, call);
      return;
    }
    await adapter.delete(name);
    while ((await adapter.status(name)) !== "missing") {
      call.signal.throwIfAborted();
      await wait(1_000, call.signal);
    }
  }

  return {
    retireInsteadOfSleep: true,
    async create(id, call) {
      if (!options.canCreate()) throw new Error("New first-boot VM placement is disabled.");
      const name = issueVmName(id);
      const operationId = `paws-issue-vm-${id}-${call.generation}`;
      const token = workspaceSecret();
      const {
        issuanceId,
        expiresAt,
        deadlineAt,
        size: selected,
      } = await store.transaction(function* (q) {
        const vm = yield* current(q, id, call);
        const spec = vm.spec ?? DEFAULT_ISSUE_VM;
        const source = options.size;
        let size;
        if ("smallest" in source) {
          // Invariant: Provision the same catalogue choice used for admission, including custom disk sizes.
          const selected = source.smallest({
            cpu: spec.vcpus,
            memoryGb: spec.memoryGb,
            diskGb: spec.diskGb ?? 0,
          });
          if (!selected) throw new Error("No matching first-boot VM size.");
          const { cpu, memoryGb, diskGb, hourlyUsd } = selected;
          if (
            source.billedWhile !== "awake" ||
            hourlyUsd === null ||
            !Number.isFinite(hourlyUsd) ||
            hourlyUsd < 0 ||
            source.price({ cpu, memoryGb, diskGb })?.hourlyUsd !== hourlyUsd
          )
            throw new Error("Cannot confirm the price of this first-boot VM.");
          size = requireIssueVmSize([{ vcpus: cpu, memoryGb, diskGb }], spec);
        } else size = requireIssueVmSize("vcpus" in source ? [source] : source, spec);
        if (spec.packages.length > 0)
          throw new Error(
            "This first-boot provider does not install repository-specified system packages.",
          );
        const member = yield* workspaceMemberSteps(q, vm.workspaceId, vm.memberUserId);
        if (!workspaceMemberUsable(member))
          throw new Error("The VM owner is no longer a workspace member.");
        const at = now();
        const newIssuanceId = workspaceId(at);
        const claimDeadlineAt = vm.deadlineAt!;
        const tokenExpiresAt = Math.min(at + TEN_MINUTES, claimDeadlineAt);
        yield* createRunnerEnrollmentSteps(q, {
          id: newIssuanceId,
          tokenHash: workspaceTokenHash(token),
          workspaceId: vm.workspaceId,
          userId: vm.memberUserId,
          name: `paws-vm-${id.toLowerCase()}`,
          expiresAt: tokenExpiresAt,
          now: at,
          issueVmId: id,
          issueVmGeneration: call.generation,
        });
        yield* setIssueVmProvisionedSizeSteps(q, {
          id,
          generation: vm.generation,
          size,
        });
        yield* markIssueVmTokenMintedSteps(q, { id, now: at });
        if (options.onPhase) yield* options.onPhase(q, vm.itemId, at);
        return {
          size,
          issuanceId: newIssuanceId,
          expiresAt: tokenExpiresAt,
          deadlineAt: claimDeadlineAt,
        };
      });
      const startupData = bootstrap.render({
        name,
        generation: call.generation,
        operationId,
        runnerVersion: options.runnerVersion,
        enrollment: { token, expiresAt },
      });
      const progress = reporter(id, "create", call);
      call.signal.throwIfAborted();
      const { vcpus, memoryGb, diskGb } = selected;
      await adapter.createFirstBoot(
        name,
        { cpu: vcpus, memoryGb, diskGb, startupData },
        operationId,
        {
          issuanceId,
          expiresAt,
          async beforeAllocate() {
            call.signal.throwIfAborted();
            if (!options.canCreate()) throw new IssueVmCreateAbandonedError(id, call.generation);
            await options.allocation?.reserve(id, call);
          },
          async beforePowerOn(vm) {
            call.signal.throwIfAborted();
            if (vm.name !== name || !options.canCreate())
              throw new IssueVmCreateAbandonedError(id, call.generation);
            await options.verifyInbound?.(name);
            await options.allocation?.confirm(id, vm, call);
            const confirmed = await store.transaction((q) =>
              confirmIssueVmStartupSteps(q, {
                issueVmId: id,
                generation: call.generation,
                issuanceId,
                providerVmId: vm.id,
                now: now(),
              }),
            );
            if (!confirmed) throw new IssueVmCreateAbandonedError(id, call.generation);
            call.signal.throwIfAborted();
          },
        },
        progress,
      );
      await progress.report({ stage: "waiting_for_runner" });
      while (now() < deadlineAt) {
        const ready = await store.transaction(function* (q) {
          return yield* checkedIn(q, yield* current(q, id, call));
        });
        if (ready) {
          if ((await adapter.status(name)) !== "running")
            throw new Error("The protected VM is not running.");
          call.signal.throwIfAborted();
          return;
        }
        await wait(1_000, call.signal);
      }
      throw new Error("The VM runner did not check in before the create deadline.");
    },
    /* Invariant: No direct shutdown or wake: guests can only be retired, since this mode does not
     * yet have an authenticated guest credential-cleanup acknowledgement.
     */
    async sleep() {
      throw new Error("This first-boot VM must be deleted instead of suspended.");
    },
    async wake() {
      throw new Error("This first-boot VM does not support reuse.");
    },
    delete: remove,
    async present(id) {
      return (await adapter.status(issueVmName(id))) !== "missing";
    },
    async reconcile(id) {
      const found = await adapter.status(issueVmName(id));
      if (found === "missing") return "missing";
      const ready = await store.run(function* (q) {
        const vm = yield* issueVmByIdSteps(q, id);
        return vm !== null && (yield* checkedIn(q, vm));
      });
      if (found === "running" && ready) return "awake";
      /* Why: An off or never-enrolled server is still owned, not ready. Move it to the failed
       * cleanup path rather than reusing it with a different token.
       */
      return "unready";
    },
  };
}
