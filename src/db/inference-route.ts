import type { InferenceProtocol } from "../core";
import { agentFacts, agentLabel } from "./agent-id";
import type { Q, Steps } from "./db";
import { codingModelsSteps, hasInferenceModelsSteps, inferenceModelSteps } from "./model-prices";
import { readSettingSteps } from "./settings";
import { workspacePluginOffSteps } from "./workspace-plugin-switches";

type ProviderUse = {
  agent: string;
  provider?: string;
  model?: string | null;
  effort?: string;
};
export type ProviderRoute = {
  provider: string;
  protocol: InferenceProtocol;
  baseUrl: string;
  model: string;
};

type Catalogued = Pick<Q, "inference" | "agentProviders" | "signIns">;

/* Why: Work that is already assigned may still use a provider that is being removed. */
const providerNamed = (q: Catalogued, name: string, assigned = false) =>
  [...(q.inference?.providers ?? []), ...((assigned && q.inference?.leaving) || [])].find(
    (provider) => provider.name === name,
  );

export const providerLabel = (q: Catalogued, name: string) =>
  providerNamed(q, name, true)?.label ?? name;

const offersPlan = (q: Catalogued, agent: string, provider: string) =>
  !!q.signIns?.(agent)?.some((signIn) => signIn.provider === provider);

const isOwnProvider = (q: Catalogued, agent: string, provider: string) =>
  q.inference?.agent(agent)?.ownProvider === provider;

/* Why: Plan logins work in the agent directly, and so does the key of the agent's own maker. Every
 * other provider needs a route. */
export function needsProviderRoute(q: Catalogued, { agent, provider }: ProviderUse) {
  return (
    provider !== undefined && !isOwnProvider(q, agent, provider) && !offersPlan(q, agent, provider)
  );
}

/* Invariant: The logins of this provider that the agent can work with. A provider with a plan login
 * for an agent serves that agent by key only when it is the agent's own maker. */
export function providerLogins(q: Catalogued, agent: string, name: string, assigned = false) {
  const provider = providerNamed(q, name, assigned);
  if (!provider) return { plan: false, key: false };
  const { endpoints } = provider;
  const plan = offersPlan(q, agent, name);
  const own = isOwnProvider(q, agent, name);
  const shared = q.inference?.agent(agent)?.protocols.some((protocol) => endpoints[protocol]);
  // Why: Runners know routes only for the agents that Paws ships.
  return { plan, key: !!shared && (own || (!plan && !!agentFacts(q, agent)?.route)) };
}

export const providerServes = (q: Catalogued, agent: string, name: string, assigned = false) =>
  Object.values(providerLogins(q, agent, name, assigned)).includes(true);

export const defaultProviderKey = (agent: string) => "agent-default-provider:" + agent;

/* Why: Work uses this provider where paws.yaml names none: the one picked for the agent, or else
 * its usual one. It may be missing or unfit, because work never moves to another payer by itself. */
export function* defaultProviderSteps(q: Q, agent: string): Steps<string | undefined> {
  return (
    (yield* readSettingSteps(q, defaultProviderKey(agent))) ??
    q.inference?.agent(agent)?.usualProvider
  );
}

/* Why: Removing the provider would leave these agents without one. */
export function* agentsUsingProviderSteps(q: Q, provider: string) {
  const agents: { id: string; label: string }[] = [];
  for (const [id, { label }] of q.agentProviders?.() ?? [])
    if ((yield* defaultProviderSteps(q, id)) === provider) agents.push({ id, label });
  return agents;
}

/* Why: Only running providers can be picked, because Paws knows from a running one which agents it fits. */
export function* agentProviderChoicesSteps(q: Q, agent: string) {
  const providers = q.inference?.providers ?? [];
  return {
    current: (yield* defaultProviderSteps(q, agent)) ?? null,
    choices: providers
      .filter(({ name }) => providerServes(q, agent, name))
      .map(({ name, label }) => ({ id: name, label })),
  };
}

/* Why: Only accounts of these sign-ins run the model, so a runner's own model list doesn't show it. */
export const signInsForModel = (q: Catalogued, agent: string, model: string | null | undefined) =>
  (model && q.signIns?.(agent)?.filter(({ models }) => models?.includes(model))) || [];

/* Why: Every entry of paws.yaml works through one provider, so its login, its waiting text and its
 * route all mean the same one. */
export function* withProviderSteps<T extends ProviderUse>(q: Q, use: T): Steps<T> {
  if (use.provider !== undefined) return use;
  const provider =
    signInsForModel(q, use.agent, use.model)[0]?.provider ??
    (yield* defaultProviderSteps(q, use.agent));
  return provider ? { ...use, provider } : use;
}

type LoginUse = ProviderUse & { type?: "subscription" | "api_key"; workspace?: boolean };

/* Why: What can end a wait for a login: a plan sign-in, the provider's key, or either. */
export function loginsWanted(q: Catalogued, { agent, provider, type, workspace }: LoginUse) {
  if (provider === undefined) return { plan: true, key: false };
  const { plan, key } = providerLogins(q, agent, provider);
  const keyOnly = workspace || type === "api_key" || !plan;
  return { plan: !keyOnly, key: keyOnly || (key && type !== "subscription") };
}

/* Security: Without a route an agent sends its key to its own maker, so a key for anyone else never
 * goes out without one. */
export function keyNeedsRoute(
  q: Q,
  { agent, auth, method }: { agent: string; auth: string | null; method: string | null },
) {
  return auth === "api_key" && (method === null || !isOwnProvider(q, agent, method));
}

/* Why: Most agents can't continue a session through a provider, so each such turn starts a new one. */
export const startsNewSession = (q: Catalogued, use: ProviderUse) =>
  needsProviderRoute(q, use) && !agentFacts(q, use.agent)?.route?.full;

/* Why: Says why a provider can't serve an entry of paws.yaml, as the end of a sentence that names
 * the entry, and what to change. The file check, placement and admission ask the same question. */
export function* providerRouteSteps(
  q: Q,
  workspaceId: string,
  use: ProviderUse,
  role: "implementer" | "reviewer",
  assigned = false,
): Steps<{ route: ProviderRoute | null } | { problem: string }> {
  const { provider: name, model } = use;
  if (name === undefined) return { route: null };
  const provider = providerNamed(q, name, assigned);
  if (!provider)
    return {
      problem:
        "that provider isn't installed. Add it under Plugins, or name another provider in the file.",
    };
  if (yield* workspacePluginOffSteps(q, workspaceId, "inference-provider:" + name))
    return {
      problem:
        "that provider is off in this workspace. Turn it on under Plugins, or name another provider in the file.",
    };
  const facts = agentFacts(q, use.agent);
  const agent = agentLabel(q, use.agent);
  const inference = q.inference?.agent(use.agent);
  const shared = (inference?.protocols ?? []).filter((protocol) => provider.endpoints[protocol]);
  if (!providerServes(q, use.agent, name, assigned))
    return {
      problem: `${agent} can't use it, because they share no format. Name another provider or agent in the file.`,
    };
  if (!needsProviderRoute(q, use)) return { route: null };
  const { label } = provider;
  // Why: A review command can work only with the models of the agent's maker.
  if (role === "reviewer" && facts?.review === "command" && !facts.route?.reviews)
    return {
      problem: `${agent} can't review through ${label}. Name another agent as the reviewer.`,
    };
  if (use.effort !== undefined)
    return { problem: `\`effort\` doesn't work through ${label}. Remove it from that entry.` };
  if (!model) return { problem: `the entry names no \`model\`. Add one of ${label}'s models.` };
  const known = yield* inferenceModelSteps(q, name, model);
  if (!known?.listed) {
    const problem = (yield* hasInferenceModelsSteps(q, name))
      ? `${label} doesn't list the model ${model}. Name one of its models in the file.`
      : `Paws has no list of ${label}'s models yet. Paws loads the list by itself, so try again in a few minutes.`;
    return { problem };
  }
  if (!known.tools)
    return {
      problem: `the model ${model} can't call tools, which a coding agent needs. Name another model in the file.`,
    };
  const protocol = shared.find((entry) => known.protocols.includes(entry));
  if (!protocol)
    return {
      problem: `${agent} can't use the model ${model} there, because they share no format. Name another model or agent in the file.`,
    };
  return { route: { provider: name, protocol, baseUrl: provider.endpoints[protocol]!, model } };
}

/* Why: Every way this agent can work with a saved key here, its own maker first. */
export function* agentKeyUsesSteps(
  q: Q,
  workspaceId: string,
  agent: string,
): Steps<{ provider: string; model: string | null }[]> {
  const inference = q.inference?.agent(agent);
  const uses: { provider: string; model: string | null }[] = [];
  for (const { name, endpoints } of q.inference?.providers ?? []) {
    if (yield* workspacePluginOffSteps(q, workspaceId, "inference-provider:" + name)) continue;
    const shared = (inference?.protocols ?? []).filter((protocol) => endpoints[protocol]);
    if (!providerLogins(q, agent, name).key) continue;
    if (inference?.ownProvider === name) {
      uses.unshift({ provider: name, model: null });
      continue;
    }
    const model = (yield* codingModelsSteps(q, name)).find(({ protocols }) =>
      shared.some((protocol) => protocols.includes(protocol)),
    )?.model;
    if (model) uses.push({ provider: name, model });
  }
  return uses;
}

/* Why: The agent's maker may not support a model that a provider serves. The work runs, and its
 * activity shows the maker's own note. */
export function providerModelNote(q: Catalogued, use: ProviderUse) {
  if (!use.model || !needsProviderRoute(q, use)) return null;
  return q.inference?.agent(use.agent)?.modelNote?.(use.model) ?? null;
}
