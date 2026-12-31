import {
  countExecutionIssueVmsSteps,
  executionIssueVmSteps,
  type IssueVm,
  type ProbeProfile,
  type Q,
  type Steps,
} from "../db";
import { redactAgentText } from "../runner-protocol";
import { issueVmAdmissionSteps } from "./admission";
import {
  availableProvidersSteps,
  chosenProviderSteps,
  creatingWaitSteps,
  issueVmRunnerWaitSteps,
  noIssueVmSteps,
  refusalLine,
  testSizedSteps,
  type IssueVmChoiceInput,
  type RepositoryVmSource,
} from "./dispatch";
import { scheduleIssueVmAdvanceSteps } from "./lifecycle";
import { recordIssueVmSteps } from "./records";

export const EXECUTION_VMS = { atOnce: 2, aDay: 10 };
/* Why: The sweep asks the provider every 15 seconds. One that is silent for this long can't say whether the VM exists. */
const SILENT_MS = 10 * 60_000;

export type ExecutionIssueVm =
  | { runnerId: string }
  | { wait: string }
  | { failed: string }
  | { unclear: string };

export type ExecutionIssueVmInput = IssueVmChoiceInput & {
  executionId: string;
  memberUserId: string;
  profile: ProbeProfile;
  repository: RepositoryVmSource;
};

const dayStart = (now: number) => new Date(now).setUTCHours(0, 0, 0, 0);

function* standingSteps(q: Q, vm: IssueVm, now: number): Steps<ExecutionIssueVm> {
  if (vm.state === "unknown")
    return now - vm.stateAt < SILENT_MS
      ? { wait: "Waiting for the VM provider to answer" }
      : { unclear: `${vm.provider} doesn't say whether the virtual machine exists.` };
  if (vm.state === "creating") return { wait: yield* creatingWaitSteps(q, vm) };
  if (vm.state !== "awake" || vm.want !== "awake" || vm.runnerId === null) {
    const why = vm.failure ? ` ${redactAgentText(vm.failure).trim()}` : "";
    return { failed: `The virtual machine didn't start.${why}` };
  }
  const wait = yield* issueVmRunnerWaitSteps(q, vm.runnerId, now);
  return wait === null ? { runnerId: vm.runnerId } : { wait };
}

/* Invariant: Saves the VM's row before anybody asks a provider, and never a second one for the same execution. The caller has locked the execution. */
export function* executionIssueVmPlacementSteps(
  q: Q,
  given: ExecutionIssueVmInput,
): Steps<ExecutionIssueVm> {
  const { workspaceId, executionId, memberUserId, now, repository, profile } = given;
  const vm = yield* executionIssueVmSteps(q, executionId);
  if (vm) return yield* standingSteps(q, vm, now);
  const file = repository.read();
  if (!file) return { wait: "Reading the repository VM requirements" };
  const { on, made } = yield* countExecutionIssueVmsSteps(q, { workspaceId, since: dayStart(now) });
  if (on >= EXECUTION_VMS.atOnce)
    return { wait: `Waiting for a virtual machine: ${on} of ${EXECUTION_VMS.atOnce} run now` };
  if (made >= EXECUTION_VMS.aDay)
    return { wait: `Waiting for a virtual machine: workflows started ${made} today` };
  const providers = yield* availableProvidersSteps(q, workspaceId, given.providers, now);
  if (!providers.length) return yield* noIssueVmSteps(q, given);
  const input = { ...given, providers, held: providers.length < given.providers.length };
  const spec = yield* testSizedSteps(q, input, [repository], [file]);
  const chosen = yield* chosenProviderSteps(q, input, spec, null, repository.name);
  if (chosen === null) return yield* noIssueVmSteps(q, given);
  if ("wait" in chosen) return { wait: chosen.wait };
  const { provider, hostRunnerId } = chosen;
  const admission = yield* issueVmAdmissionSteps(q, {
    ...{ workspaceId, provider, spec, at: now },
    memberUserId: null,
  });
  if (!admission.ok) return { wait: refusalLine(admission) };
  const id = yield* recordIssueVmSteps(q, {
    ...{ workspaceId, executionId, memberUserId, provider, hostRunnerId, now },
    spec: { ...spec, probeAgent: profile.agent, probeProfiles: [profile] },
  });
  yield* scheduleIssueVmAdvanceSteps(q, { id, now });
  return { wait: "Waiting for its virtual machine to be created" };
}
