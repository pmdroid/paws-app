import { createSignInFacts } from "../src/agent-auth";
import { openPawsStore, postgresDb, type AgentFacts } from "../src/db";
import { agentFacts, type AgentProvider } from "../src/plugins";
import { createFakeAgentProvider } from "../src/plugins/fake-agent-provider";
import { ownAgents } from "./plugin-sources";

export const factsOf = (...providers: AgentProvider[]): ReadonlyMap<string, AgentFacts> =>
  new Map(providers.map((provider) => [provider.definition.name, agentFacts(provider)]));

const installed = ownAgents();
const own = factsOf(...installed);

/* Why: Paws as most tests need it, with the Claude, Codex and OpenCode packages installed. */
export const TEST_AGENTS = () => own;

/* Why: The plan logins that those agents get from their providers. */
export const TEST_SIGN_INS = createSignInFacts((id) =>
  installed.find(({ definition }) => definition.name === id),
);

const sample = factsOf(createFakeAgentProvider());
export const SAMPLE_AGENTS = () => new Map([...own, ...sample]);

/* Why: Opens a stored database as a running Paws does, which knows its installed agents. */
export async function openStoreWithAgents(input: Parameters<typeof openPawsStore>[0]) {
  const { store, close } = await openPawsStore(input);
  return { store: postgresDb(store.orm, TEST_AGENTS), close };
}
