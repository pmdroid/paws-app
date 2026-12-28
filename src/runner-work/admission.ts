import {
  activeAccountRunnerWorkSteps,
  agentAccountRouteSteps,
  bindingAccountHealthSteps,
  keyNeedsRoute,
  providerRouteSteps,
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

/* Security: Without a signed route the agent sends its key to its own maker, so only that maker's
 * key may leave Paws. With one, the account must still hold the key and the provider must still
 * have the address and format that Paws signed. */
export function* runnerAccountRouteSteps(q: Q, accountId: string, command?: RunnerCommand) {
  const signIn = yield* agentAccountRouteSteps(q, accountId, true);
  if (!signIn) return null;
  const account = command && "account" in command ? command.account : undefined;
  if (!account?.route) return keyNeedsRoute(q, signIn) ? null : signIn;
  const { accountId: signedFor, agent, revision, ...route } = account.route;
  if (
    !isAgentWork(command!) ||
    signedFor !== accountId ||
    account.accountId !== accountId ||
    signIn.agent !== agent ||
    signIn.auth !== "api_key" ||
    signIn.method !== route.provider ||
    signIn.revision !== revision
  )
    return null;
  const current = yield* providerRouteSteps(
    q,
    command!.workspaceId,
    { agent, provider: route.provider, model: route.model },
    command!.type === "review" ? "reviewer" : "implementer",
  );
  return "route" in current && Bun.deepEquals(current.route, route) ? signIn : null;
}

function isAgentWork(
  command: RunnerCommand,
): command is Extract<RunnerCommand, { type: "run" | "review" }> {
  return command.type === "run" || command.type === "review";
}

export function* workAdmissionSteps(q: Q, command: RunnerCommand) {
  if (!isAgentWork(command)) return undefined;
  if (!q.workspaceAgents) return undefined;
  const {
    workspaceId,
    runnerId,
    profile: { agent },
    account,
  } = command;
  const pin = yield* runnerAgentPinSteps(q, workspaceId, runnerId, agent);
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
  const route = yield* runnerAccountRouteSteps(q, account.accountId, command);
  if (route?.agent !== agent) return null;
  const credential = yield* agentCredentialCiphertextSteps(q, account.accountId, true);
  if (credential && (!credential.ciphertext || credential.agent !== agent)) return null;
  const health = yield* bindingAccountHealthSteps(q, account.bindingId);
  if (health.some((row) => row.state === "auth_required")) return null;
  const signed = account.route;
  // Why: Paws can renew the sign-in while the command waits. That changes nothing about what was checked.
  // Invariant: Values in a fixed order, because storing the command can sort its fields.
  return JSON.stringify([
    pin,
    account.accountId,
    account.bindingId,
    route.method,
    ...(signed
      ? [signed.provider, signed.protocol, signed.baseUrl, signed.model, signed.revision]
      : []),
  ]);
}

export function* currentWorkAdmissionSteps(
  q: Q,
  command: RunnerCommand,
  runnerId: string,
  now: number,
) {
  if (!isAgentWork(command)) return true;
  if (command.runnerId !== runnerId) return false;
  const raw = yield* runnerCommandEnvelopeSteps(q, command.id);
  if (!raw) return !q.workspaceAgents;
  const { admission } = JSON.parse(raw) as { admission?: string };
  // Invariant: A pending assignment from a previous version has no proof of which program was checked.
  if (!q.workspaceAgents) return admission === undefined;
  if (!admission || !command.account || admission !== (yield* workAdmissionSteps(q, command)))
    return false;
  return yield* activeAccountRunnerWorkSteps(
    q,
    runnerId,
    command.account.accountId,
    now,
    command.id,
  );
}
