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
  allowedProviders,
  availableProvidersSteps,
  chosenProviderSteps,
  creatingWaitSteps,
  issueVmRunnerWaitSteps,
  missingProvidersWaitSteps,
  noIssueVmSteps,
  refusalWait,
  testSizedSteps,
  unreadableWait,
  type IssueVmChoiceInput,
  type RepositoryVmSource,
} from "./dispatch";
import { scheduleIssueVmAdvanceSteps } from "./lifecycle";
import { recordIssueVmSteps } from "./records";

export const EXECUTION_VMS = { atOnce: 2, aDay: 10 };
/* Why: The sweep asks the provider every 15 seconds. One that is silent for this long can't say whether the VM exists. */
const SILENT_MS = 10 * 60_000;
/* Why: A VM that runs costs money, so nobody waits long for the rest. */
const READY_MS = 15 * 60_000;
const SOON_MS = 10_000;
/* Why: Nothing costs money before the VM exists, so it waits as long as the limit does. */
const LATER_MS = 60_000;
const DAY_MS = 86_400_000;

type NotYet = { later: number; reason: string } | { failed: string } | { unclear: string };
export type ExecutionIssueVm = { runnerId: string; since: number } | NotYet;

export type ExecutionIssueVmInput = Omit<IssueVmChoiceInput, "listed"> & {
  executionId: string;
  memberUserId: string;
  profile: ProbeProfile;
  repository: RepositoryVmSource;
};

const dayStart = (now: number) => new Date(now).setUTCHours(0, 0, 0, 0);

/* Invariant: For an execution whose VM runs since `since`. */
export const waitingOnVm = (reason: string, since: number, now: number): NotYet =>
  now - since < READY_MS ? { later: now + SOON_MS, reason } : { failed: reason };

function* standingSteps(q: Q, vm: IssueVm, now: number): Steps<ExecutionIssueVm> {
  const soon = (reason: string) => ({ later: now + SOON_MS, reason });
  if (vm.state === "unknown")
    return now - vm.stateAt < SILENT_MS
      ? soon("Waiting for the VM provider to answer")
      : { unclear: `${vm.provider} doesn't say whether the virtual machine exists.` };
  if (vm.state === "creating") return soon((yield* creatingWaitSteps(q, vm)).wait);
  if (vm.state !== "awake" || vm.want !== "awake" || vm.runnerId === null) {
    const why = vm.failure ? ` ${redactAgentText(vm.failure).trim()}` : "";
    return { failed: `The virtual machine didn't start.${why}` };
  }
  const wait = yield* issueVmRunnerWaitSteps(q, vm.runnerId, now);
  return wait === null
    ? { runnerId: vm.runnerId, since: vm.stateAt }
    : waitingOnVm(wait.wait, vm.stateAt, now);
}

/* Invariant: Saves the VM's row before anybody asks a provider, and never a second one for the same execution. The caller has locked the execution. */
export function* executionIssueVmPlacementSteps(
  q: Q,
  given: ExecutionIssueVmInput,
): Steps<ExecutionIssueVm> {
  const { workspaceId, executionId, memberUserId, now, repository, profile } = given;
  const vm = yield* executionIssueVmSteps(q, executionId);
  if (vm) return yield* standingSteps(q, vm, now);
  const wait = (reason: string) => ({ later: now + LATER_MS, reason });
  const file = repository.read();
  if (!file) return { later: now + SOON_MS, reason: "Reading the repository VM requirements" };
  if (file.error !== undefined) return wait(unreadableWait(file.error).wait);
  const listed = file.providers;
  if (!listed)
    return wait((yield* missingProvidersWaitSteps(q, given, repository.name, file)).wait);
  const { on, made } = yield* countExecutionIssueVmsSteps(q, { workspaceId, since: dayStart(now) });
  if (on >= EXECUTION_VMS.atOnce)
    return wait(`Waiting for a virtual machine: ${on} of ${EXECUTION_VMS.atOnce} run now`);
  if (made >= EXECUTION_VMS.aDay)
    return {
      later: dayStart(now) + DAY_MS,
      reason: `Waiting for tomorrow: workflows started ${made} virtual machines today`,
    };
  const allowed = allowedProviders(given.providers, listed);
  const providers = yield* availableProvidersSteps(q, workspaceId, allowed, now);
  if (!providers.length) return wait((yield* noIssueVmSteps(q, { ...given, listed })).wait);
  const input = { ...given, listed, providers, held: providers.length < allowed.length };
  const spec = yield* testSizedSteps(q, input, [repository], [file]);
  const chosen = yield* chosenProviderSteps(q, input, spec, repository.name);
  if (chosen === null) return wait((yield* noIssueVmSteps(q, { ...given, listed }, spec)).wait);
  if ("wait" in chosen) return wait(chosen.wait);
  const { provider, hostRunnerId } = chosen;
  const admission = yield* issueVmAdmissionSteps(q, {
    ...{ workspaceId, provider, spec, at: now },
    memberUserId: null,
  });
  if (!admission.ok) return wait(refusalWait(admission).wait);
  const id = yield* recordIssueVmSteps(q, {
    ...{ workspaceId, executionId, memberUserId, provider, hostRunnerId, now },
    spec: {
      ...spec,
      providers: listed,
      probeAgent: profile.agent,
      probeProfiles: [profile],
    },
  });
  yield* scheduleIssueVmAdvanceSteps(q, { id, now });
  return { later: now + SOON_MS, reason: "Waiting for its virtual machine to be created" };
}
