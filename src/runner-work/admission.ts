import { isRoutedAccount } from "../core";
import {
  activeAccountRunnerWorkSteps,
  agentAccountRouteSteps,
  bindingAccountHealthSteps,
  agentCredentialCiphertextSteps,
  getRunProfileSteps,
  commandAccountSteps,
  runnerAccountUnsupportedSteps,
  runnerAgentPinSteps,
  runnerCommandEnvelopeSteps,
  runnerHostVersionSteps,
  type Q,
} from "../db";
import {
  externalProvider,
  MINIMUM_RUNNER_VERSION,
  runnerReleaseAtLeast,
  type RunnerCommand,
} from "../runner-protocol";

export function* runnerAccountRouteSteps(q: Q, accountId: string) {
  const route = yield* agentAccountRouteSteps(q, accountId, true);
  return route && !isRoutedAccount(route.agent, route.method, route.model) ? route : null;
}

function isAgentWork(
  command: RunnerCommand,
): command is Extract<RunnerCommand, { type: "run" | "task" | "review" }> {
  return command.type === "run" || command.type === "task" || command.type === "review";
}

export function* workAdmissionSteps(q: Q, command: RunnerCommand, now: number) {
  if (!isAgentWork(command)) return undefined;
  if (command.account?.route) return null;
  if (!q.workspaceAgents) return undefined;
  const {
    workspaceId,
    runnerId,
    profile: { agent },
    account,
  } = command;
  const pin = yield* runnerAgentPinSteps(q, workspaceId, runnerId, agent, command);
  if (!pin || !account) return null;
  if (command.type === "run" && !command.provider) {
    const profile = (yield* getRunProfileSteps(q, command.runId)) as {
      profiles?: { implementer?: { agent?: string } };
    } | null;
    const saved = profile?.profiles?.implementer?.agent;
    if (saved && saved !== agent) return null;
  }
  if (!runnerReleaseAtLeast(yield* runnerHostVersionSteps(q, runnerId), MINIMUM_RUNNER_VERSION))
    return null;
  const recorded = yield* commandAccountSteps(q, command.id);
  if (
    !recorded?.named ||
    recorded.bindingId !== account.bindingId ||
    recorded.accountId !== account.accountId ||
    recorded.runnerId !== runnerId ||
    recorded.workspaceId !== workspaceId ||
    recorded.agent !== agent
  )
    return null;
  if (
    !externalProvider(command) &&
    (yield* runnerAccountUnsupportedSteps(q, runnerId, account.bindingId, agent))
  )
    return null;
  const route = yield* runnerAccountRouteSteps(q, account.accountId);
  if (route?.agent !== agent) return null;
  const credential = yield* agentCredentialCiphertextSteps(q, account.accountId, true);
  if (
    credential &&
    (!credential.ciphertext || credential.agent !== agent || credential.refreshLease)
  )
    return null;
  const health = yield* bindingAccountHealthSteps(q, account.bindingId, undefined, now);
  if (health.some((row) => row.state === "auth_required")) return null;
  return JSON.stringify([
    pin,
    account.accountId,
    account.bindingId,
    route.method,
    credential?.version,
  ]);
}

export function* currentWorkAdmissionSteps(
  q: Q,
  command: RunnerCommand,
  runnerId: string,
  now: number,
) {
  if (!isAgentWork(command)) return true;
  if (command.runnerId !== runnerId || command.account?.route) return false;
  const raw = yield* runnerCommandEnvelopeSteps(q, command.id);
  if (!raw) return !q.workspaceAgents;
  const { admission } = JSON.parse(raw) as { admission?: string };
  // Invariant: A pending assignment from a previous version has no proof of which program was checked.
  if (!q.workspaceAgents) return admission === undefined;
  if (!admission || !command.account || admission !== (yield* workAdmissionSteps(q, command, now)))
    return false;
  return yield* activeAccountRunnerWorkSteps(
    q,
    runnerId,
    command.account.accountId,
    now,
    command.id,
  );
}
