import { setTimeout as delay } from "node:timers/promises";
import {
  issueVmByIdSteps,
  lockIssueVmSteps,
  runnerAgentName,
  runnerAgentReportSteps,
  workspaceAgent,
  type Db,
  type IssueVm,
  type Q,
} from "../db";
import { journal } from "../journal";
import { redactAgentText } from "../runner-protocol";
import { followIssueVmSpendSteps } from "./records";

const POLL_MS = 2_000;

/* Invariant: The program the VM's own item needs, by the same identity that placement checks. Null
 * when Paws sends no program for that agent, so nothing has to be installed. When a package of one of
 * our own agents can't be installed, the work goes on with the runner's own copy.
 */
export function* issueVmAgentSteps(q: Q, vm: Pick<IssueVm, "workspaceId" | "runnerId" | "spec">) {
  const agent = vm.spec?.probeAgent;
  const found = agent && workspaceAgent(q, vm.workspaceId, agent);
  const packaged = found ? found.packageTarget : undefined;
  const program = packaged ?? (found ? found.program : null);
  if (!agent || !program) return null;
  const report = vm.runnerId
    ? yield* runnerAgentReportSteps(q, vm.runnerId, agent, program.id)
    : null;
  const name = `${runnerAgentName(agent)} ${program.version}`;
  const error =
    report?.status === "failed" ? (report.error ?? "the installer gave no reason") : null;
  return {
    name,
    bundled: packaged !== undefined,
    ready:
      (report?.status === "current" && report.version === program.version) ||
      (packaged !== undefined && report?.status === "failed"),
    error,
    line: error
      ? redactAgentText(`could not install ${name}, trying again: ${error}`)
      : `installing ${name}`,
  };
}

// Invariant: The VM is on and paid for while it waits, so this time counts toward the spending limit.
function* meterWaitSteps(q: Q, vm: IssueVm, at: number) {
  const row = yield* lockIssueVmSteps(q, vm.id);
  if (row?.generation !== vm.generation || row.state !== "creating") return false;
  yield* followIssueVmSpendSteps(q, vm.id, "awake", at);
  return true;
}

export class IssueVmAgentError extends Error {}

/* Invariant: A new VM counts as started only once its runner reports the item's agent. A download
 * that fails is tried again on that VM until the start deadline, and its reason fails the VM then.
 * A VM that is no longer wanted awake still finishes this, because nothing repairs its agent later.
 */
export async function waitForIssueVmAgent(
  store: Db,
  vm: IssueVm,
  deadlineAt: number,
  signal: AbortSignal,
  now: () => number,
  wait: (ms: number, signal: AbortSignal) => Promise<unknown> = (ms) =>
    delay(ms, undefined, { signal }),
) {
  if (!vm.spec?.probeAgent) return;
  const startedAt = now();
  let failure: string | null = null;
  let metered = false;
  for (;;) {
    signal.throwIfAborted();
    const { found, agent } = await store.run(function* (q) {
      const row = yield* issueVmByIdSteps(q, vm.id);
      return { found: row, agent: row && (yield* issueVmAgentSteps(q, row)) };
    });
    if (!found || !agent || found.generation !== vm.generation) return;
    if (agent.ready)
      return journal(
        `issue_vm_agent_ready vm=${vm.id} agent=${JSON.stringify(agent.name)} ms=${now() - startedAt}`,
      );
    failure = agent.error ?? failure;
    if (!metered && found.runnerId !== null)
      metered = await store.transaction((q) => meterWaitSteps(q, vm, now()));
    if (now() + POLL_MS >= deadlineAt || (failure !== null && found.want !== "awake")) {
      if (found.runnerId === null)
        throw new Error("The VM did not enroll a runner before its deadline");
      // Why: The runner's own time limit ends soon after, and then the work uses the runner's own copy.
      if (agent.bundled)
        return journal(`issue_vm_agent_late vm=${vm.id} agent=${JSON.stringify(agent.name)}`);
      throw new IssueVmAgentError(
        `${agent.name} was not installed on the VM${failure ? `: ${failure}` : " before its deadline"}`,
      );
    }
    await wait(POLL_MS, signal);
  }
}
