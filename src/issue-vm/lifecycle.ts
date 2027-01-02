import { once } from "node:events";
import { repositoryIdOf } from "../core";
import {
  claimIssueVmCreateSteps,
  errorText,
  getWorkItemRepositorySteps,
  upsertIssueVmOversizeSteps,
  getWorkItemSteps,
  holdIssueVmProviderSteps,
  ISSUE_VM_NETWORK_HOLD_STATUS,
  closeIssueVmAwakeSteps,
  deleteLateIssueVmSteps,
  emitJobReady,
  issueVmByIdSteps,
  issueVmProviderIdSteps,
  latestItemIssueVmSteps,
  lockIssueVmSteps,
  markFailedIssueVmGoneSteps,
  moveIssueVmSteps,
  reenqueueJobSteps,
  runnerSignInsClearSteps,
  setIssueVmWantSteps,
  sweptIssueVmIdsSteps,
  wakeRunnerSlotWaitsSteps,
  type Db,
  type VmProviderState,
  type IssueVm,
  type IssueVmMove,
  type IssueVmOperation,
  type IssueVmProvider,
  type IssueVmSpec,
  type Q,
  type Steps,
} from "../db";
import { startupFailedSteps } from "../intake";
import { journal } from "../journal";
import { networkFor, networkLabel } from "../network";
import type { VmWords } from "../plugins";
import { isBootstrapError, isProvisioningError } from "../provisioning";
import { redactAgentText } from "../runner-protocol";
import {
  PluginVmRefusal,
  ISSUE_VM_PROVIDER_HOLD_MS,
  ISSUE_VM_REFUSED_STATUSES,
  issueVmAdmissionSteps,
  issueVmWakeAdmissionSteps,
} from "./admission";
import type { IssueVmAdmission } from "./admission";
import {
  followIssueVmSpendSteps,
  recordIssueVmSteps,
  revokeIssueVmRunnerSteps,
  setIssueVmStateSteps,
} from "./records";

import { IssueVmAgentError, issueVmAgentSteps, waitForIssueVmAgent } from "./agent-ready";
import { IssueVmNetworkError } from "./network-check";
import { isVmTimeout, WakeCheckError } from "./wake-error";
import { DEFAULT_ISSUE_VM, IssueVmTooLargeError } from "./resources";

export const ISSUE_VM_DEADLINE_MS: Record<IssueVmOperation, number> = {
  create: 15 * 60_000,
  wake: 120_000,
  sleep: 60_000,
};
export const ISSUE_VM_RECONCILE_MS = 60_000;
const ISSUE_VM_PRESENCE_EVERY_MS = 10 * 60_000;
const MAX_STEPS = 6;
const MAX_FAILURE = 500;
const RELEASE_WAIT_MS = 4_000;

type ProviderHold = { status: number; message: string; gone: boolean };

function createHold(error: unknown): ProviderHold | undefined {
  if (error instanceof PluginVmRefusal)
    return { status: error.status, message: error.message, gone: false };
  const status = ISSUE_VM_NETWORK_HOLD_STATUS;
  // Why: Paws asked the provider for nothing yet, so there is no VM to delete.
  if (error instanceof IssueVmNetworkError) return { status, message: error.message, gone: true };
  if (isBootstrapError(error) && (error.join === "rejected" || error.unreachable))
    return { status, message: error.message, gone: false };
  const found = isProvisioningError(error)
    ? error
    : error instanceof Error && isProvisioningError(error.cause)
      ? error.cause
      : undefined;
  return found?.operation === "createVm" && ISSUE_VM_REFUSED_STATUSES.includes(found.status ?? 0)
    ? { status: found.status!, message: found.detail ?? found.message, gone: true }
    : undefined;
}

export type IssueVmCall = {
  providerState?: VmProviderState | null;
  saveState?: (state: VmProviderState) => void;
  generation: number;
  signal: AbortSignal;
  budgetMs?: number;
};

export type IssueVmFound = "awake" | "asleep" | "missing" | "unready";

export type IssueVmDriver = {
  placementProblem?: string;
  onlyAdminServers?: true;
  /* Invariant: First-boot guests cannot safely hibernate or resume without a cleanup
   * acknowledgement.
   */
  retireInsteadOfSleep?: boolean;
  words?: VmWords | undefined;
  create(name: string, call: IssueVmCall): Promise<void>;
  recheckWake?(name: string): Promise<void>;
  wake(name: string, call: IssueVmCall): Promise<void>;
  sleep(name: string, call: IssueVmCall): Promise<void>;
  delete(name: string, call: IssueVmCall): Promise<void>;
  reconcile(name: string, call: IssueVmCall): Promise<IssueVmFound>;
  present?(name: string, call: IssueVmCall): Promise<boolean>;
};

export type IssueVmRequest = {
  workspaceId: string;
  itemId: string;
  memberUserId: string;
  provider: IssueVmProvider;
  hostRunnerId?: string | null;
  spec?: IssueVmSpec | null;
  now: number;
};

export type IssueVmReadiness =
  | { ok: true; vm: IssueVm; ready: boolean }
  | { ok: false; reason: "failed"; vm: IssueVm }
  | { ok: false; reason: "refused"; refusal: Exclude<IssueVmAdmission, { ok: true }> };

const LIVE = ["creating", "awake", "asleep", "unknown"];

export const ISSUE_VM_ADVANCE_JOB = "issue-vm.advance";

export function* scheduleIssueVmAdvanceSteps(q: Q, input: { id: string; now: number }) {
  yield* reenqueueJobSteps(q, {
    queue: ISSUE_VM_ADVANCE_JOB,
    jobKey: `${ISSUE_VM_ADVANCE_JOB}:${input.id}`,
    payload: { vmId: input.id },
    runAt: input.now,
    now: input.now,
  });
}

export function issueVmAdvanceJobVm(payload: unknown): string | null {
  const vmId = (payload as { vmId?: unknown } | null)?.vmId;
  return typeof vmId === "string" ? vmId : null;
}

type Refusal = Exclude<IssueVmAdmission, { ok: true }>;
const refused = (refusal: Refusal): IssueVmReadiness => ({ ok: false, reason: "refused", refusal });
const live = (vm: IssueVm, ready = false): IssueVmReadiness => ({ ok: true, vm, ready });

export function* requestIssueVmAwakeSteps(q: Q, input: IssueVmRequest) {
  const latest = yield* latestItemIssueVmSteps(q, input.itemId);
  if (latest?.state === "failed" && latest.deletedAt === null)
    return { ok: false, reason: "failed", vm: latest } as IssueVmReadiness;
  if (latest?.state === "deleting") return live(latest);
  if (latest === null || !LIVE.includes(latest.state)) {
    const admission = yield* issueVmAdmissionSteps(q, { ...input, at: input.now });
    if (!admission.ok) return refused(admission);
    const id = yield* recordIssueVmSteps(q, input);
    yield* scheduleIssueVmAdvanceSteps(q, { id, now: input.now });
    return live((yield* issueVmByIdSteps(q, id))!);
  }
  if (latest.want === "asleep") {
    if (latest.state === "asleep") {
      const admission = yield* issueVmWakeAdmissionSteps(q, { ...latest, at: input.now });
      if (!admission.ok) return refused(admission);
    }
    yield* setIssueVmWantSteps(q, { id: latest.id, want: "awake", now: input.now });
    yield* scheduleIssueVmAdvanceSteps(q, { id: latest.id, now: input.now });
  }
  return live({ ...latest, want: "awake" }, latest.state === "awake" && latest.operation === null);
}

export function* requestIssueVmAsleepSteps(q: Q, input: { itemId: string; now: number }) {
  const latest = yield* latestItemIssueVmSteps(q, input.itemId);
  if (latest === null || !LIVE.includes(latest.state) || latest.want === "asleep") return false;
  yield* setIssueVmWantSteps(q, { id: latest.id, want: "asleep", now: input.now });
  return true;
}

export type IssueVmPhaseObserver = (q: Q, itemId: string, now: number) => Steps<void>;

/* Why: The VM of an execution has no item to report on. */
export function* tellIssueVmPhaseSteps(
  q: Q,
  onPhase: IssueVmPhaseObserver | undefined,
  { itemId }: Pick<IssueVm, "itemId">,
  now: number,
) {
  if (onPhase && itemId !== null) yield* onPhase(q, itemId, now);
}

export type IssueVmLifecycleOptions = {
  drivers: Partial<Record<IssueVmProvider, IssueVmDriver>>;
  now?: () => number;
  onPhase?: IssueVmPhaseObserver;
  deadlineMs?: Partial<Record<IssueVmOperation | "reconcile" | "presence", number>>;
  wait?: (ms: number, signal: AbortSignal) => Promise<unknown>;
};

export type IssueVmLifecycle = {
  sweep(): Promise<void>;
  start(id: string): Promise<void>;
  stop(): Promise<void>;
};

const MISSED: Record<IssueVmOperation, string> = {
  create: "The VM was not created before its deadline",
  wake: "The VM did not wake before its deadline",
  sleep: "The VM did not sleep before its deadline",
};

const SETTLED: Record<IssueVmOperation, "awake" | "asleep"> = {
  create: "awake",
  wake: "awake",
  sleep: "asleep",
};

const TIMED_OUT = Symbol("timed out");
const STOPPED = Symbol("stopped");
export const issueVmStopFailure = (op: IssueVmOperation) => `Paws stopped during ${op}`;
export const issueVmOwner = ({ itemId, executionId }: Pick<IssueVm, "itemId" | "executionId">) =>
  itemId ? `item=${itemId}` : `execution=${executionId}`;
const failureText = (text: string) => redactAgentText(text).slice(0, MAX_FAILURE);
type Claim = { vm: IssueVm & { operation: IssueVmOperation }; claimed: Promise<boolean> };

function nextOperation(vm: IssueVm): IssueVmOperation | null {
  if (vm.state === "creating") return "create";
  if (vm.state === "awake" && vm.want === "asleep") return "sleep";
  if (vm.state === "asleep" && vm.want === "awake") return "wake";
  return null;
}

export function createIssueVmLifecycle(
  store: Db,
  options: IssueVmLifecycleOptions,
): IssueVmLifecycle {
  const now = options.now ?? Date.now;
  const limits = {
    ...ISSUE_VM_DEADLINE_MS,
    reconcile: ISSUE_VM_RECONCILE_MS,
    presence: ISSUE_VM_PRESENCE_EVERY_MS,
    ...options.deadlineMs,
  };
  const checkedAt = new Map<string, number>();
  const undriven = new Set<string>();
  const shutdown = new AbortController();
  const claims = new Set<Claim>();
  const advancing = new Map<string, Promise<void>>();
  let stopping: Promise<void> | undefined;

  function ignored(vm: IssueVm, op: string, reason: string) {
    journal(`issue_vm_result_ignored vm=${vm.id} op=${op} generation=${vm.generation} ${reason}`);
  }

  async function deleteLate(vm: IssueVm) {
    try {
      if (await store.run((q) => deleteLateIssueVmSteps(q, { id: vm.id, now: now() })))
        journal(`issue_vm_deleting vm=${vm.id} ${issueVmOwner(vm)} from=late`);
    } catch (error) {
      journal(`issue_vm_sweep_failed vm=${vm.id} error=${JSON.stringify(errorText(error))}`);
    }
  }

  async function bounded<T>(
    vm: IssueVm,
    op: string,
    ms: number,
    run: (call: IssueVmCall) => Promise<T>,
  ) {
    if (shutdown.signal.aborted) return STOPPED;
    const controller = new AbortController();
    const interrupted = Promise.withResolvers<typeof STOPPED | typeof TIMED_OUT>();
    const interrupt = (result: typeof STOPPED | typeof TIMED_OUT) => {
      interrupted.resolve(result);
      controller.abort();
    };
    const abort = () => interrupt(STOPPED);
    shutdown.signal.addEventListener("abort", abort);
    const timer = setTimeout(() => interrupt(TIMED_OUT), ms);
    try {
      const running = run({
        generation: vm.generation,
        signal: controller.signal,
        budgetMs: ms,
        providerState: vm.providerState,
      });
      const result = await Promise.race([running, interrupted.promise]);
      if (result === TIMED_OUT || result === STOPPED) {
        const reason = result === STOPPED ? "reason=stale" : "reason=late";
        /* Why: Also after an error, because the reply of a provider that made the VM can be lost. */
        const late = (why: string) => {
          ignored(vm, op, why);
          return op === "create" ? deleteLate(vm) : undefined;
        };
        void running.then(
          () => late(reason),
          (error: unknown) =>
            late(`${reason} error=${JSON.stringify(failureText(errorText(error)))}`),
        );
      }
      return result;
    } finally {
      clearTimeout(timer);
      shutdown.signal.removeEventListener("abort", abort);
    }
  }

  async function move(
    vm: IssueVm,
    set: IssueVmMove,
    note: string,
    {
      oversize,
      hold,
      signal,
    }: { oversize?: IssueVmTooLargeError; hold?: ProviderHold; signal?: AbortSignal } = {},
  ) {
    const at = now();
    const moved = await store.transaction(function* (q) {
      signal?.throwIfAborted();
      if (!(yield* moveIssueVmSteps(q, { id: vm.id, generation: vm.generation, set, now: at })))
        return false;
      if (set.state !== undefined) yield* followIssueVmSpendSteps(q, vm.id, set.state, at);
      if (set.state === "failed" && !hold?.gone)
        yield* tellIssueVmPhaseSteps(q, options.onPhase, vm, at);
      if (oversize) {
        const binding = vm.itemId ? yield* getWorkItemRepositorySteps(q, vm.itemId) : null;
        if (binding) {
          yield* upsertIssueVmOversizeSteps(q, {
            workspaceId: vm.workspaceId,
            repository: repositoryIdOf(binding),
            ...(vm.spec ?? DEFAULT_ISSUE_VM),
            largest: oversize.largest,
            since: at,
          });
        }
      }
      if (hold?.gone) {
        yield* revokeIssueVmRunnerSteps(q, vm, at);
        yield* markFailedIssueVmGoneSteps(q, { id: vm.id, generation: vm.generation + 1, now: at });
      }
      if (hold) {
        yield* holdIssueVmProviderSteps(q, {
          workspaceId: vm.workspaceId,
          provider: vm.provider,
          status: hold.status,
          message: failureText(holdMessage(hold)),
          since: at,
          until: at + ISSUE_VM_PROVIDER_HOLD_MS,
        });
      }
      if (
        vm.itemId &&
        vm.operation === "create" &&
        set.state === "failed" &&
        set.failure &&
        set.failure !== issueVmStopFailure("create")
      )
        yield* startupFailedSteps(q, { itemId: vm.itemId, message: set.failure, at });
      signal?.throwIfAborted();
      return true;
    });
    if (moved) journal(`issue_vm_${set.state ?? vm.state} vm=${vm.id} ${issueVmOwner(vm)} ${note}`);
    return moved;
  }

  function stopped(vm: IssueVm, set: IssueVmMove, failure: string, hold?: ProviderHold) {
    const reason = failureText(failure);
    const held = hold ? ` provider_held=${hold.status}` : "";
    return move(
      vm,
      { ...set, failure: reason },
      `op=${vm.operation} reason=${JSON.stringify(reason)}${held}`,
      hold ? { hold } : {},
    );
  }

  /* Why: The alert and the waiting text name the network, so an admin knows which one to fix. */
  const holdMessage = ({ status, message }: ProviderHold) =>
    status === ISSUE_VM_NETWORK_HOLD_STATUS
      ? `${networkLabel(networkFor(store)?.settings.network ?? "direct")} network: ${message}`
      : message;

  const unknown = (vm: IssueVm, failure: string) => stopped(vm, { state: "unknown" }, failure);

  async function settle(vm: IssueVm, op: IssueVmOperation, providerState?: VmProviderState) {
    const at = now();
    let woke = false;
    const outcome = await store.transaction(function* (q) {
      const current = yield* lockIssueVmSteps(q, vm.id);
      if (current === null || current.generation !== vm.generation) return "stale" as const;
      if (at > vm.deadlineAt!) return "late" as const;
      if (op === "create") yield* tellIssueVmPhaseSteps(q, options.onPhase, vm, at);
      const set = {
        providerState,
        state: SETTLED[op],
        operation: null,
        deadlineAt: null,
        failure: null,
      };
      if (!(yield* moveIssueVmSteps(q, { id: vm.id, generation: vm.generation, set, now: at })))
        return "ended" as const;
      yield* followIssueVmSpendSteps(q, vm.id, set.state, at);
      yield* tellIssueVmPhaseSteps(q, options.onPhase, vm, at);
      if (set.state === "awake" && current.runnerId !== null)
        woke = yield* wakeRunnerSlotWaitsSteps(q, current.runnerId, at);
      return "moved" as const;
    });
    if (woke) emitJobReady(store);
    if (outcome === "moved") return journal(`issue_vm_${SETTLED[op]} vm=${vm.id} op=${op}`);
    ignored(vm, op, `reason=${outcome}`);
    if (outcome === "late") await unknown(vm, MISSED[op]);
  }

  async function claimCreate(vm: IssueVm, deadlineAt: number) {
    const at = now();
    const claim = await store.transaction(function* (q) {
      const found = yield* claimIssueVmCreateSteps(q, {
        id: vm.id,
        generation: vm.generation,
        deadlineAt,
        now: at,
      });
      if (found.outcome === "retired") {
        yield* followIssueVmSpendSteps(q, vm.id, "deleted", at);
        yield* tellIssueVmPhaseSteps(q, options.onPhase, vm, at);
      }
      return found;
    });
    if (claim.outcome === "claimed")
      journal(`issue_vm_${vm.state} vm=${vm.id} ${issueVmOwner(vm)} op=create`);
    if (claim.outcome === "retired")
      journal(`issue_vm_retired vm=${vm.id} ${issueVmOwner(vm)} reason=${claim.reason}`);
    return claim.outcome === "claimed";
  }

  /* Security: Stopping a VM powers it off with whatever sign-ins its tmpfs holds, so a sleep
   * starts only on its runner's own word, sent after its last turn and cleanup, that none is left.
   * Paws sends sign-ins only to that runner, so a VM with none enrolled holds none. The check and
   * the claim share one transaction, so no turn can start in between.
   */
  function* sleepAllowedSteps(q: Q, vm: IssueVm) {
    if (vm.want !== "asleep") return false;
    return vm.runnerId === null || (yield* runnerSignInsClearSteps(q, vm.runnerId));
  }

  async function claimSleep(vm: IssueVm, deadlineAt: number) {
    const at = now();
    const claimed = await store.transaction(function* (q) {
      const locked = yield* lockIssueVmSteps(q, vm.id);
      if (locked === null || locked.generation !== vm.generation) return false;
      if (!(yield* sleepAllowedSteps(q, locked))) return false;
      const set = { operation: "sleep", deadlineAt } as const;
      return yield* moveIssueVmSteps(q, { id: vm.id, generation: vm.generation, set, now: at });
    });
    if (claimed) journal(`issue_vm_${vm.state} vm=${vm.id} ${issueVmOwner(vm)} op=sleep`);
    return claimed;
  }

  async function perform(
    vm: IssueVm,
    driver: IssueVmDriver,
    op: IssueVmOperation,
    onClaimed?: () => void,
  ) {
    if (shutdown.signal.aborted) return;
    const deadlineAt = now() + limits[op];
    const begun = { ...vm, operation: op, deadlineAt, generation: vm.generation + 1 };
    const claiming =
      op === "create"
        ? claimCreate(vm, deadlineAt)
        : op === "sleep"
          ? claimSleep(vm, deadlineAt)
          : move(vm, { operation: op, deadlineAt }, `op=${op}`);
    const claim = { vm: begun, claimed: claiming };
    claims.add(claim);
    let claimed = false;
    try {
      claimed = await claim.claimed;
      if (!claimed || shutdown.signal.aborted) return;
      onClaimed?.();
      let providerState: VmProviderState | undefined;
      const result = await bounded(begun, op, deadlineAt - now(), async (call) => {
        await driver[op](vm.id, {
          ...call,
          saveState: (state) => {
            providerState = state;
          },
        });
        if (op === "create")
          await waitForIssueVmAgent(store, begun, deadlineAt, call.signal, now, options.wait);
      });
      if (shutdown.signal.aborted || result === STOPPED) return;
      if (result === TIMED_OUT) await unknown(begun, MISSED[op]);
      else await settle(begun, op, providerState);
    } catch (error) {
      if (!claimed) throw error;
      if (shutdown.signal.aborted) return;
      if (op === "create" && error instanceof IssueVmTooLargeError) {
        await move(
          begun,
          {
            state: "deleted",
            operation: null,
            deadlineAt: null,
            failure: error.message,
          },
          "reason=oversize",
          { oversize: error },
        );
        return;
      }
      const set: IssueVmMove =
        op === "create" || (op === "wake" && error instanceof WakeCheckError)
          ? {
              state: "failed",
              operation: error instanceof IssueVmAgentError ? "create" : null,
              deadlineAt: null,
            }
          : { state: "unknown" };
      if (set.state === "failed" && isVmTimeout(error)) {
        const { generation } = begun;
        const failed = { stage: "failed", code: "timed_out", at: now() };
        const words = driver.words?.failures?.timed_out;
        set.providerProgress = { generation, operation: op, ...failed, ...words };
      }
      const hold = op === "create" ? createHold(error) : undefined;
      await stopped(begun, set, errorText(error), hold);
    } finally {
      claims.delete(claim);
    }
  }

  async function release({ vm, claimed }: Claim) {
    const signal = AbortSignal.timeout(RELEASE_WAIT_MS);
    const failure = issueVmStopFailure(vm.operation);
    try {
      await Promise.race([
        once(signal, "abort").then(() => signal.throwIfAborted()),
        claimed.then((owned) => {
          signal.throwIfAborted();
          if (owned)
            return move(vm, { state: "unknown", deadlineAt: now(), failure }, failure, { signal });
        }),
      ]);
    } catch (error) {
      journal(`issue_vm_release_failed vm=${vm.id} error=${JSON.stringify(errorText(error))}`);
    }
  }

  async function reconcile(vm: IssueVm, driver: IssueVmDriver) {
    const found = await bounded(vm, "reconcile", limits.reconcile, (call) =>
      driver.reconcile(vm.id, call),
    );
    if (found === TIMED_OUT || found === STOPPED) return false;
    const released = vm.operation !== null && vm.failure === issueVmStopFailure(vm.operation);
    // Security: A lost response or shutdown can interrupt a wake between power-on and verification.
    const verify = driver.recheckWake;
    if (
      verify &&
      vm.operation === "wake" &&
      found === "awake" &&
      (released || now() <= (vm.deadlineAt ?? 0))
    ) {
      try {
        const result = await bounded(vm, "wake", limits.wake, () => verify(vm.id));
        if (result === STOPPED || result === TIMED_OUT) return false;
      } catch (error) {
        if (!(error instanceof WakeCheckError)) throw error;
        return move(
          vm,
          { state: "failed", operation: null, deadlineAt: null, failure: errorText(error) },
          "wake verification failed",
        );
      }
    }
    const agent =
      released && vm.operation === "create"
        ? await store.run((q) => issueVmAgentSteps(q, vm))
        : null;
    const overdue =
      found === "awake" &&
      !released &&
      (vm.operation === "create" || vm.operation === "wake") &&
      now() > (vm.deadlineAt ?? 0);
    const missedCreate =
      vm.operation === "create" && vm.runnerId === null && vm.failure === MISSED.create;
    const set: IssueVmMove =
      released &&
      vm.operation === "create" &&
      (vm.runnerId === null || found === "missing" || (agent && !agent.ready))
        ? { state: "failed", failure: vm.failure }
        : found === "missing"
          ? { state: "failed", failure: "The provider no longer lists the VM" }
          : found === "unready"
            ? { state: "failed", failure: "The VM runner did not check in; cleanup is required" }
            : overdue
              ? { state: "failed", failure: `The VM woke after its ${vm.operation} deadline` }
              : missedCreate
                ? { state: "failed", failure: vm.failure }
                : { state: found, failure: null };
    // Why: A stage or failure from before says nothing about what this look found.
    return move(
      vm,
      { ...set, operation: null, deadlineAt: null, providerProgress: null },
      `found=${found}`,
    );
  }

  async function retire(vm: IssueVm) {
    const at = now();
    return store.transaction(function* (q) {
      const lockedVm = yield* lockIssueVmSteps(q, vm.id);
      if (
        lockedVm?.generation !== vm.generation ||
        lockedVm.operation !== null ||
        lockedVm.want !== vm.want ||
        lockedVm.state !== vm.state
      )
        return false;
      const set = {
        state: "deleting",
        operation: null,
        deadlineAt: null,
        failure: null,
      } as const;
      if (!(yield* moveIssueVmSteps(q, { id: vm.id, generation: vm.generation, set, now: at })))
        return false;
      yield* closeIssueVmAwakeSteps(q, { issueVmId: vm.id, now: at });
      yield* revokeIssueVmRunnerSteps(q, lockedVm, at);
      yield* tellIssueVmPhaseSteps(q, options.onPhase, vm, at);
      return true;
    });
  }

  async function present(vm: IssueVm, driver: IssueVmDriver) {
    const at = now();
    if (driver.present === undefined || vm.operation !== null) return true;
    if (!["awake", "asleep"].includes(vm.state)) return true;
    if (at - (checkedAt.get(vm.id) ?? -Infinity) < limits.presence) return true;
    checkedAt.set(vm.id, at);
    if ((await store.run((q) => issueVmProviderIdSteps(q, vm.id))) === null) return true;
    try {
      const found = await bounded(vm, "present", limits.reconcile, (call) =>
        driver.present!(vm.id, call),
      );
      if (found === STOPPED) return false;
      if (found === TIMED_OUT) throw new Error(`${vm.provider} did not answer in time`);
      if (found) return true;
    } catch (error) {
      journal(
        `issue_vm_presence_failed vm=${vm.id} provider=${vm.provider} error=${JSON.stringify(errorText(error))}`,
      );
      return true;
    }
    if (driver.retireInsteadOfSleep) {
      /* Invariant: An absent server is not proof that its billable IPs are absent. Keep the
       * metered resource tracked until the provider deletion receipt.
       */
      await retire(vm);
      return false;
    }
    const goneAt = now();
    const item = await store.transaction(function* (q) {
      const { id, generation } = vm;
      const set = { id, generation, state: "deleted", now: goneAt } as const;
      const change = yield* setIssueVmStateSteps(q, set);
      if (!change.ok) return null;
      yield* revokeIssueVmRunnerSteps(q, vm, goneAt);
      const found = vm.itemId ? yield* getWorkItemSteps(q, vm.itemId) : null;
      return found?.linearIdentifier ?? vm.itemId ?? `execution ${vm.executionId}`;
    });
    if (item !== null) journal(`issue VM ${vm.id} for ${item} is gone at ${vm.provider}`);
    return false;
  }

  async function step(id: string, onClaimed?: () => void) {
    const vm = await store.run((q) => issueVmByIdSteps(q, id));
    if (shutdown.signal.aborted || vm === null || !LIVE.includes(vm.state)) return false;
    const driver = Object.hasOwn(options.drivers, vm.provider)
      ? options.drivers[vm.provider]
      : undefined;
    if (driver === undefined) {
      // Why: A provider's plugin only appears at a start, so one line for each VM says it all.
      if (!undriven.has(vm.id))
        journal(`issue_vm_kept vm=${vm.id} reason="No issue VM driver for ${vm.provider}"`);
      undriven.add(vm.id);
      return false;
    }
    if (vm.state === "unknown") return reconcile(vm, driver);
    if (vm.operation !== null) {
      if (now() < (vm.deadlineAt ?? 0)) return false;
      return unknown(vm, MISSED[vm.operation]);
    }
    if (!(await present(vm, driver))) return false;
    if (vm.runnerId === null && vm.state !== "creating" && now() > vm.createdAt + limits.create)
      return stopped(vm, { state: "failed" }, "The VM did not enroll a runner before its deadline");
    const op = nextOperation(vm);
    if (op === null || (driver.placementProblem && op !== "sleep")) return false;
    // Why: A retired VM is deleted with its tmpfs, so only a VM that is kept waits for its runner.
    // Invariant: The VM of an execution does one job, so it is never kept.
    const kept = !driver.retireInsteadOfSleep && vm.executionId === null;
    if (!kept && (op === "sleep" || op === "wake")) return retire(vm);
    if (op === "sleep" && !(await store.run((q) => sleepAllowedSteps(q, vm)))) return false;
    await perform(vm, driver, op, onClaimed);
    return true;
  }

  async function advance(id: string, onClaimed?: () => void) {
    try {
      for (let count = 0; count < MAX_STEPS; count += 1) if (!(await step(id, onClaimed))) return;
    } catch (error) {
      journal(`issue_vm_sweep_failed vm=${id} error=${JSON.stringify(errorText(error))}`);
    }
  }

  function track(id: string, onClaimed?: () => void) {
    if (advancing.has(id)) return null;
    const done = advance(id, onClaimed).finally(() => advancing.delete(id));
    advancing.set(id, done);
    return done;
  }

  return {
    async sweep() {
      if (shutdown.signal.aborted) return;
      const ids = await store.run((q) => sweptIssueVmIdsSteps(q));
      for (const id of checkedAt.keys()) if (!ids.includes(id)) checkedAt.delete(id);
      await Promise.all(ids.map((id) => track(id)));
    },
    async start(id) {
      if (shutdown.signal.aborted) return;
      const claimed = Promise.withResolvers<void>();
      const done = track(id, claimed.resolve);
      if (done !== null) await Promise.race([done, claimed.promise]);
    },
    stop() {
      shutdown.abort();
      stopping ??= Promise.allSettled(Array.from(claims, release)).then(() => undefined);
      return stopping;
    },
  };
}

type FakeOp = Exclude<keyof IssueVmDriver, "retireInsteadOfSleep">;
type FakeAround = (run: () => unknown, signal: AbortSignal) => Promise<unknown>;

export type FakeIssueVmDriver = IssueVmDriver & {
  calls: { op: FakeOp; name: string; generation: number }[];
  vms: Map<string, "on" | "off">;
  aroundNext(op: FakeOp, around: FakeAround): void;
};

export function createFakeIssueVmDriver(): FakeIssueVmDriver {
  const calls: FakeIssueVmDriver["calls"] = [];
  const vms = new Map<string, "on" | "off">();
  const planned = new Map<FakeOp, FakeAround>();

  async function call<T>(op: FakeOp, name: string, given: IssueVmCall, run: () => T) {
    calls.push({ op, name, generation: given.generation });
    const around = planned.get(op);
    planned.delete(op);
    return around ? ((await around(run, given.signal)) as T) : run();
  }

  function power(name: string, state: "on" | "off") {
    if (!vms.has(name)) throw new Error(`The provider no longer lists ${name}`);
    vms.set(name, state);
  }

  return {
    calls,
    vms,
    aroundNext: (op, around) => void planned.set(op, around),
    create: (name, given) => call("create", name, given, () => void vms.set(name, "on")),
    wake: (name, given) => call("wake", name, given, () => power(name, "on")),
    sleep: (name, given) => call("sleep", name, given, () => power(name, "off")),
    delete: (name, given) => call("delete", name, given, () => void vms.delete(name)),
    reconcile: (name, given) =>
      call("reconcile", name, given, (): IssueVmFound => {
        const seen = vms.get(name);
        return seen === undefined ? "missing" : seen === "on" ? "awake" : "asleep";
      }),
  };
}
