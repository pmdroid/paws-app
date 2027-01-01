import type { InferenceProtocol } from "../core";
import { savedProviderKeySteps } from "../credentials";
import {
  commandAccountSteps,
  getAgentAccountSteps,
  getAgentBindingSteps,
  modelCallSendsSteps,
  runningModelCallsSteps,
  workspacePluginOffSteps,
  type Q,
  type Steps,
} from "../db";
import { takesKey, type InferenceProvider, type KeyProvider } from "../plugins";
import { HelperFencedError, type RunnerHelpers } from "../runner-helpers";
import { runnerAccountRouteSteps, type RunnerWork } from "../runner-work";

export type ModelTarget =
  | Readonly<{ kind: "run"; runId: string; generation: number; token: string }>
  | Readonly<{ kind: "helper"; commandId: string }>;

/* Invariant: All of it comes from the database. `model` is null for the key of the agent's own maker, which pays for
 * every model of that maker.
 */
export type ModelAccess = Readonly<{
  workspaceId: string;
  commandId: string;
  agent: string;
  accountId: string;
  bindingId: string;
  keyRevision: number;
  provider: string;
  protocol: InferenceProtocol;
  address: string;
  model: string | null;
}>;

export type PassingProvider = KeyProvider & Required<Pick<KeyProvider, "keyHeaders" | "refused">>;

export class ModelAccessRefused extends Error {
  override readonly name = "ModelAccessRefused";
}

export type AccessOptions = {
  work: Pick<RunnerWork, "authorizeSteps">;
  helpers: Pick<RunnerHelpers, "currentSteps">;
  /* Invariant: The providers that run now. The list changes in place. */
  providers: readonly InferenceProvider[];
  secretsDir: string;
};

export function passingProvider(
  { providers }: Pick<AccessOptions, "providers">,
  name: string,
): PassingProvider {
  const provider = providers.find(({ definition }) => definition.name === name);
  if (!provider || !takesKey(provider) || !provider.keyHeaders || !provider.refused)
    throw new ModelAccessRefused("The provider can't pass requests on.");
  return provider as PassingProvider;
}

export function* modelAccessSteps(
  q: Q,
  options: AccessOptions,
  runnerId: string,
  target: ModelTarget,
  protocol: InferenceProtocol,
): Steps<ModelAccess> {
  const { command } =
    target.kind === "run"
      ? yield* options.work.authorizeSteps(q, { ...target, runnerId })
      : yield* options.helpers.currentSteps(q, target.commandId, runnerId);
  const { workspaceId } = command;
  const named = "account" in command ? command.account : undefined;
  const recorded = yield* commandAccountSteps(q, command.id);
  if (
    !named ||
    !recorded?.named ||
    recorded.accountId !== named.accountId ||
    recorded.bindingId !== named.bindingId ||
    recorded.runnerId !== runnerId ||
    recorded.workspaceId !== workspaceId
  )
    throw new ModelAccessRefused("The work has no account.");
  const { agent, accountId, bindingId, keyRevision } = recorded;
  const signIn = yield* runnerAccountRouteSteps(q, accountId, command);
  if (signIn?.auth !== "api_key" || signIn.agent !== agent || signIn.method === null)
    throw new ModelAccessRefused("No API key pays for the work.");
  if (keyRevision === null || signIn.revision !== keyRevision)
    throw new ModelAccessRefused("The key changed after the work started.");
  const account = yield* getAgentAccountSteps(q, workspaceId, accountId);
  const binding = yield* getAgentBindingSteps(q, workspaceId, bindingId);
  if (
    !account.enabled ||
    account.removedAt !== null ||
    binding.removedAt !== null ||
    binding.accountId !== accountId ||
    binding.runnerId !== runnerId
  )
    throw new ModelAccessRefused("The account can't pay for the work.");
  const provider = signIn.method;
  if (yield* workspacePluginOffSteps(q, workspaceId, `inference-provider:${provider}`))
    throw new ModelAccessRefused("The provider is off.");
  const { endpoints } = passingProvider(options, provider);
  const route = named.route;
  const speaks = route
    ? route.protocol === protocol
    : q.inference?.agent(agent)?.protocols.includes(protocol);
  const address = endpoints[protocol];
  if (!speaks || !address || (route && route.baseUrl !== address))
    throw new ModelAccessRefused("The work uses another format.");
  return {
    ...{ workspaceId, commandId: command.id, agent, accountId, bindingId, keyRevision },
    ...{ provider, protocol, address, model: route?.model ?? null },
  };
}

export type HeldCall = Readonly<{ runnerId: string; target: ModelTarget }>;

/* Security: A stopped conversation ends its helper too, and only the helpers know their sessions. */
export function* stillRunningSteps(
  q: Q,
  { helpers }: Pick<AccessOptions, "helpers">,
  held: ReadonlyMap<string, HeldCall>,
  now: number,
): Steps<Set<string>> {
  const running = yield* runningModelCallsSteps(q, [...held.keys()], now);
  for (const [id, { runnerId, target }] of held) {
    if (target.kind !== "helper" || !running.has(id)) continue;
    try {
      yield* helpers.currentSteps(q, target.commandId, runnerId);
    } catch (error) {
      if (!(error instanceof HelperFencedError)) throw error;
      running.delete(id);
    }
  }
  return running;
}

/* Security: The last look before the request goes out. The work, the account and its key are still the ones that were
 * checked, and the account stays locked until the key is read.
 */
export function* openKeySteps(
  q: Q,
  options: AccessOptions,
  input: {
    callId: string;
    runnerId: string;
    target: ModelTarget;
    access: ModelAccess;
    model: string;
    now: number;
  },
): Steps<string> {
  const { callId, runnerId, target, access, now } = input;
  const current = yield* modelAccessSteps(q, options, runnerId, target, access.protocol);
  if (!Bun.deepEquals(current, access)) throw new ModelAccessRefused("The access changed.");
  if (!(yield* runningModelCallsSteps(q, [callId], now)).has(callId))
    throw new ModelAccessRefused("The work was stopped.");
  const model = /^[\w.:/@[\]-]{1,128}$/.test(input.model) ? input.model : null;
  if (!(yield* modelCallSendsSteps(q, callId, model)))
    throw new ModelAccessRefused("The call was closed.");
  let key: string | null;
  try {
    key = yield* savedProviderKeySteps(q, options.secretsDir, [access.accountId]);
  } catch {
    // Security: The error can hold a part of the key.
    throw new Error("The saved key could not be read.");
  }
  if (!key) throw new ModelAccessRefused("The account has no key.");
  return key;
}
