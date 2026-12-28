import {
  closeExpiredRunnerLeasesSteps,
  emitJobReady,
  errorText,
  getWorkItemSteps,
  lockIssueVmSteps,
  overtimeIssueVmsSteps,
  recordSessionActivitySteps,
  setIssueVmAnswersSinceSteps,
  startIssueVmSleepClocksSteps,
  wakeRunnerSlotWaitsSteps,
  type Db,
  type IssueVm,
  type OvertimeIssueVm,
  type Q,
} from "../db";
import { journal } from "../journal";
import type { IssueVmDrivers } from "./dispatch";
import type { IssueVmDriver, IssueVmFound } from "./lifecycle";
import { ENDED_ITEM_STATES, retireForReplacementSteps } from "./replace";

const MINUTE = 60_000;
export const ISSUE_VM_TURN_OVERTIME_MS = 10 * MINUTE;
export const ISSUE_VM_SLEEP_OVERTIME_MS = 30 * MINUTE;
const ASK_EVERY_MS = MINUTE;
const ANSWER_MS = 15_000;

type Overtime = { rule: "token" | "turn" | "sleep"; since: number; limit: number; runId?: string };

const MESSAGE = {
  token: () => "This VM's runner is from before the update, so Paws deleted it.",
  turn: (minutes: number) =>
    `The VM gave no result ${minutes} minutes after its turn's time was over, so Paws deleted it.`,
  sleep: (minutes: number) =>
    `The VM stayed awake ${minutes} minutes after its work was done, so Paws deleted it.`,
};

function overtimes({ vm, turn, tokenless }: OvertimeIssueVm): Overtime[] {
  const found: Overtime[] = [];
  if (tokenless)
    found.push({ rule: "token", since: vm.answersSince ?? 0, limit: 0, runId: turn?.runId });
  if (turn)
    found.push({
      rule: "turn",
      since: turn.expiresAt,
      limit: ISSUE_VM_TURN_OVERTIME_MS,
      runId: turn.runId,
    });
  if (vm.want === "asleep" && typeof vm.wantAt === "number")
    found.push({ rule: "sleep", since: vm.wantAt, limit: ISSUE_VM_SLEEP_OVERTIME_MS });
  return found;
}

function dueOvertime(candidate: OvertimeIssueVm, at: number): Overtime | undefined {
  const { answersSince } = candidate.vm;
  if (typeof answersSince !== "number") return undefined;
  return overtimes(candidate).find(
    ({ since, limit }) => at >= Math.max(since, answersSince) + limit,
  );
}

/* Invariant: Both limits come from what Paws itself recorded. What the VM says about its work never moves them. */
export function createIssueVmOvertime(
  store: Db,
  options: { drivers: IssueVmDrivers; now?: () => number; answerMs?: number },
) {
  const now = options.now ?? Date.now;
  const answerMs = options.answerMs ?? ANSWER_MS;
  const askedAt = new Map<string, number>();

  async function ask(vm: IssueVm, driver: IssueVmDriver): Promise<IssueVmFound> {
    const signal = AbortSignal.timeout(answerMs);
    const call = { generation: vm.generation, providerState: vm.providerState, signal };
    const late = Promise.withResolvers<never>();
    signal.addEventListener("abort", () =>
      late.reject(new Error(`${vm.provider} did not answer in time`)),
    );
    const answered = <T>(answer: Promise<T>) => Promise.race([answer, late.promise]);
    try {
      return await answered(driver.reconcile(vm.id, call));
    } catch (error) {
      // Why: A provider that lists the VM between two states does answer.
      if (!driver.present) throw error;
      return (await answered(driver.present(vm.id, call))) ? "awake" : "missing";
    }
  }

  function* endSteps(q: Q, id: string, at: number) {
    const vm = yield* lockIssueVmSteps(q, id);
    const [candidate] = yield* overtimeIssueVmsSteps(q, { now: at, id });
    if (vm === null || candidate === undefined) return null;
    const due = dueOvertime(candidate, at);
    if (due === undefined || !(yield* retireForReplacementSteps(q, vm, at))) return null;
    let armed = false;
    if (due.runId !== undefined)
      armed = (yield* closeExpiredRunnerLeasesSteps(q, at, due.runId)).armed;
    // Why: Work can be parked for up to an hour until this runner confirms that the turn stopped.
    if (due.rule !== "sleep" && vm.runnerId !== null)
      armed = (yield* wakeRunnerSlotWaitsSteps(q, vm.runnerId, at)) || armed;
    const minutes = Math.floor((at - due.since) / MINUTE);
    const item = yield* getWorkItemSteps(q, vm.itemId);
    if (item)
      yield* recordSessionActivitySteps(q, {
        sessionId: item.sessionId,
        // Why: Without the item the note shows in Paws only. A tracker would reopen an ended session for it.
        itemId: ENDED_ITEM_STATES.includes(item.state) ? null : item.id,
        kind: "thought",
        body: MESSAGE[due.rule](minutes),
        sourceKey: `issue-vm-overtime:${vm.id}`,
        now: at,
      });
    return { rule: due.rule, minutes, armed };
  }

  async function check(candidate: OvertimeIssueVm) {
    const { vm } = candidate;
    const driver = Object.hasOwn(options.drivers, vm.provider)
      ? options.drivers[vm.provider]
      : undefined;
    if (!driver) return;
    const at = now();
    const asked = askedAt.get(vm.id) ?? -Infinity;
    const began = Math.min(...overtimes(candidate).map(({ since }) => since));
    if (!dueOvertime(candidate, at) && at - Math.max(began, asked) < ASK_EVERY_MS) return;
    askedAt.set(vm.id, at);
    let found: IssueVmFound;
    try {
      found = await ask(vm, driver);
    } catch (error) {
      if (vm.answersSince !== null) {
        await store.run((q) => setIssueVmAnswersSinceSteps(q, { id: vm.id, since: null }));
        journal(
          `issue_vm_unreachable vm=${vm.id} provider=${vm.provider} error=${JSON.stringify(errorText(error))}`,
        );
      }
      return;
    }
    if (vm.answersSince === null)
      await store.run((q) => setIssueVmAnswersSinceSteps(q, { id: vm.id, since: at }));
    const answering = { ...candidate, vm: { ...vm, answersSince: vm.answersSince ?? at } };
    if (found === "missing" || found === "asleep" || !dueOvertime(answering, at)) return;
    const ended = await store.transaction((q) => endSteps(q, vm.id, at));
    if (ended === null) return;
    if (ended.armed) emitJobReady(store);
    journal(
      `issue_vm_overtime vm=${vm.id} item=${vm.itemId} rule=${ended.rule} minutes=${ended.minutes}`,
    );
  }

  return {
    async sweep() {
      const candidates = await store.transaction(function* (q) {
        const at = now();
        yield* startIssueVmSleepClocksSteps(q, at);
        return yield* overtimeIssueVmsSteps(q, { now: at });
      });
      for (const id of askedAt.keys())
        if (!candidates.some(({ vm }) => vm.id === id)) askedAt.delete(id);
      await Promise.all(
        candidates.map((candidate) =>
          check(candidate).catch((error: unknown) => {
            journal(
              `issue_vm_overtime_failed vm=${candidate.vm.id} error=${JSON.stringify(errorText(error))}`,
            );
          }),
        ),
      );
    },
  };
}
