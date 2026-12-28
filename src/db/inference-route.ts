import type { InferenceProtocol } from "../core";
import { agentFacts, agentLabel } from "./agent-id";
import type { Q, Steps } from "./db";
import { codingModelsSteps, hasInferenceModelsSteps, inferenceModelSteps } from "./model-prices";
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

type Catalogued = Pick<Q, "inference" | "agentProviders">;

const providerNamed = (q: Catalogued, name: string) =>
  q.inference?.providers.find((provider) => provider.name === name);

export const providerLabel = (q: Catalogued, name: string) => providerNamed(q, name)?.label ?? name;

/* Why: The key of an agent's own maker works in the agent directly. Every other provider needs a route. */
export function needsProviderRoute(q: Catalogued, { agent, provider }: ProviderUse) {
  return provider !== undefined && q.inference?.agent(agent)?.ownProvider !== provider;
}

/* Security: Without a route an agent sends its key to its own maker, so a key for anyone else never
 * goes out without one. */
export function keyNeedsRoute(
  q: Q,
  { agent, auth, method }: { agent: string; auth: string | null; method: string | null },
) {
  return (
    auth === "api_key" && (method === null || needsProviderRoute(q, { agent, provider: method }))
  );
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
): Steps<{ route: ProviderRoute | null } | { problem: string }> {
  const { provider: name, model } = use;
  if (name === undefined) return { route: null };
  const provider = providerNamed(q, name);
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
  const routed = needsProviderRoute(q, use);
  // Why: Runners know routes only for the agents that Paws ships.
  if (!shared.length || (routed && !facts?.route))
    return {
      problem: `${agent} can't use it, because they share no format. Name another provider or agent in the file.`,
    };
  if (!routed) return { route: null };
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
    if (!shared.length) continue;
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
