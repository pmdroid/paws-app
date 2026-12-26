import type { InstalledAgent, InstalledAgentsResponse } from "../src/dashboard";
import { builtinAgentProviders, createFakeAgentProvider, type AgentProvider } from "../src/plugins";
import { handleInstalledAgentsRequest } from "../src/server/installed-agents";

const listed = async (providers: readonly AgentProvider[]): Promise<InstalledAgent[]> => {
  const request = new Request("http://localhost/api/agents");
  const response = handleInstalledAgentsRequest(request, { role: "admin" }, () => providers);
  return ((await response.json()) as InstalledAgentsResponse).agents;
};

export const bundledAgents = await listed(builtinAgentProviders());
export const [sampleAgent] = (await listed([createFakeAgentProvider()])) as [InstalledAgent];
