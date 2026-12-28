import { openPawsStore, postgresDb, type AgentFacts } from "../src/db";
import { agentFacts, type AgentProvider } from "../src/plugins";
import { createFakeAgentProvider } from "../src/plugins/fake-agent-provider";
import { ownAgents } from "./plugin-sources";

export const factsOf = (...providers: AgentProvider[]): ReadonlyMap<string, AgentFacts> =>
  new Map(providers.map((provider) => [provider.definition.name, agentFacts(provider)]));

const own = factsOf(...ownAgents());

/* Why: Paws as most tests need it, with the Claude, Codex and OpenCode packages installed. */
export const TEST_AGENTS = () => own;

const sample = factsOf(createFakeAgentProvider());
export const SAMPLE_AGENTS = () => new Map([...own, ...sample]);

/* Why: Opens a stored database as a running Paws does, which knows its installed agents. */
export async function openStoreWithAgents(input: Parameters<typeof openPawsStore>[0]) {
  const { store, close } = await openPawsStore(input);
  return { store: postgresDb(store.orm, TEST_AGENTS), close };
}
