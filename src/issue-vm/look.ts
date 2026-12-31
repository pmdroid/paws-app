import {
  executionIssueVmSteps,
  needsProviderRoute,
  ownerAgentSignInSteps,
  providerRouteSteps,
  withProviderSteps,
  type Q,
  type Steps,
} from "../db";
import type { RunnerAccount, RunnerLook, RunnerProfile } from "../runner-protocol";
import { resolveRunnerAccountSteps } from "../runner-placement";
import {
  executionIssueVmPlacementSteps,
  waitingOnVm,
  type ExecutionIssueVm,
  type ExecutionIssueVmInput,
} from "./execution-vm";

export type LookRunner = Readonly<{
  /* Invariant: Null when the runner didn't say yet which release it is. */
  knowsLookSteps(q: Q, runnerId: string): Steps<boolean | null>;
  dispatchLookSteps(
    q: Q,
    input: {
      runnerId: string;
      executionId: string;
      profile: RunnerProfile;
      prompt: string;
      account: RunnerAccount;
      look: RunnerLook;
    },
  ): Steps<{ command: { id: string; expiresAt: number } }>;
}>;

export type IssueVmLook = Omit<ExecutionIssueVmInput, "profile"> & {
  profile: ExecutionIssueVmInput["profile"] & { provider?: string };
  prompt: string;
  look: RunnerLook;
};

/* Invariant: One step towards the agent's start. The caller has locked the execution and calls again until it is sent. */
export function* lookOnIssueVmSteps(
  q: Q,
  { prompt, look, ...given }: IssueVmLook,
  runner: LookRunner,
): Steps<Exclude<ExecutionIssueVm, { runnerId: string }> | { dispatchId: string; until: number }> {
  const { workspaceId, executionId, now } = given;
  const { provider, ...profile } = yield* withProviderSteps(q, given.profile);
  if (!(yield* executionIssueVmSteps(q, executionId))) {
    /* Why: A machine costs money, so what can be known before is checked before. */
    const way = yield* providerRouteSteps(q, workspaceId, { ...profile, provider }, "implementer");
    if ("problem" in way) return { failed: `${provider}: ${way.problem}` };
    const payer = { workspaceId, ownerUserId: null, types: {}, workspace: true };
    const { signedIn } = yield* ownerAgentSignInSteps(q, payer, { ...profile, provider });
    if (!signedIn)
      return {
        failed: `The workspace has no API key that ${profile.agent} can work with. An admin can add one.`,
      };
  }
  /* Why: The provider's own list has the model of a route. The runner only finds the agent's own. */
  const probed = needsProviderRoute(q, { ...profile, provider })
    ? { agent: profile.agent, model: null }
    : profile;
  const vm = yield* executionIssueVmPlacementSteps(q, { ...given, profile: probed });
  if (!("runnerId" in vm)) return vm;
  const { runnerId, since } = vm;
  const knows = yield* runner.knowsLookSteps(q, runnerId);
  if (knows === false)
    return { failed: "The runner of the new virtual machine is too old for this step." };
  if (knows === null) return waitingOnVm("Waiting for the runner to report", since, now);
  const found = yield* resolveRunnerAccountSteps(q, { id: runnerId }, workspaceId, {
    ...{ agent: profile.agent, provider, model: profile.model },
    ...{ purpose: "helper", at: now },
  });
  if ("reason" in found)
    return waitingOnVm(`Waiting for ${profile.agent}: ${found.reason}`, since, now);
  const { accountId, bindingId, route } = found.account;
  const { agent } = profile;
  const { command } = yield* runner.dispatchLookSteps(q, {
    ...{ runnerId, executionId, prompt, look },
    /* Why: Another maker's model takes no effort of this agent. */
    profile: route ? { agent, model: route.model } : profile,
    account: { accountId, bindingId, ...(route && { route: { ...route, accountId, agent } }) },
  });
  return { dispatchId: command.id, until: command.expiresAt };
}
