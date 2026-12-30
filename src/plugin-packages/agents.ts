import {
  createAgentProviderRegistry,
  isOwnAgent,
  withSignIns,
  type AgentProvider,
  type AgentWithSignIns,
  type InferenceProvider,
} from "../plugins";
import type { InstalledPlugins } from "./startup";

type Source = Pick<InstalledPlugins, "agentProviders" | "leaving"> & {
  inferenceProviders?: readonly InferenceProvider[];
};

/* Invariant: The agents and providers that run now, each agent with the sign-ins that the providers have
 * for it. The lists change in place, so whoever holds one always sees the current plugins. */
export function liveAgents(
  installed: Source,
  others: {
    own?: readonly AgentProvider[];
    providers?: readonly InferenceProvider[];
    added?: { installed?: () => readonly AgentProvider[]; allowed: ReadonlySet<string> };
  } = {},
) {
  const own: AgentWithSignIns[] = [];
  const added: AgentWithSignIns[] = [];
  const providers: InferenceProvider[] = [];
  const nameOf = ({ definition }: { definition: { name: string } }) => definition.name;
  const merged = <T extends { definition: { name: string } }>(
    first: readonly T[],
    rest: readonly T[] = [],
  ) => [...first, ...rest.filter((entry) => !first.some((one) => nameOf(one) === nameOf(entry)))];
  const fill = <T>(list: T[], entries: readonly T[]) => {
    list.splice(0, list.length, ...entries);
  };

  function refresh() {
    fill(providers, merged(installed.inferenceProviders ?? [], others.providers));
    const packaged = installed.agentProviders.filter((agent) => !isOwnAgent(nameOf(agent)));
    const registry = createAgentProviderRegistry({
      builtins: [],
      installed: () => [...(others.added?.installed?.() ?? []), ...packaged],
      allowed: new Set([...(others.added?.allowed ?? []), ...packaged.map(nameOf)]),
    });
    const complete = (agent: AgentProvider) => withSignIns(agent, providers);
    const ownPackaged = installed.agentProviders.filter((agent) => isOwnAgent(nameOf(agent)));
    fill(own, merged(ownPackaged, others.own).map(complete));
    fill(
      added,
      registry.list().map(({ name }) => complete(registry.resolve(name))),
    );
  }
  refresh();

  const list = () => [...own, ...added];
  return {
    /* Invariant: Paws' own agents, each from its package. */
    own,
    added,
    providers,
    list,
    /* Why: A removed plugin serves only the turns that already use it. */
    forNewWork: () =>
      list().filter((agent) => !installed.leaving.has("agent-provider:" + nameOf(agent))),
    providersForNewWork: () =>
      providers.filter((entry) => !installed.leaving.has("inference-provider:" + nameOf(entry))),
    find: (id: string) => list().find((agent) => nameOf(agent) === id),
    findAdded: (id: string) => added.find((agent) => nameOf(agent) === id),
    refresh,
  };
}
export type LiveAgents = ReturnType<typeof liveAgents>;
