import { fakeAgent, ownAgents } from "./plugin-sources";
import { loadAgents } from "../src/dashboard/src/client/agents";
import type { InstalledAgent, InstalledAgentsResponse } from "../src/dashboard";
import type { AgentWithSignIns } from "../src/plugins";
import { handleInstalledAgentsRequest } from "../src/server/installed-agents";

export const listAgents = async (
  providers: readonly AgentWithSignIns[],
): Promise<InstalledAgent[]> => {
  const request = new Request("http://localhost/api/agents");
  const response = handleInstalledAgentsRequest(request, { role: "admin" }, () => providers);
  return ((await response.json()) as InstalledAgentsResponse).agents;
};

export const bundledAgents = await listAgents(ownAgents());
export const [sampleAgent] = (await listAgents([fakeAgent()])) as [InstalledAgent];

/* Why: The dashboard takes every agent's name from the list it loaded last. */
export async function showAgents(agents: readonly InstalledAgent[]): Promise<void> {
  const { fetch } = globalThis;
  globalThis.fetch = (async () =>
    Response.json({ admin: true, agents })) as unknown as typeof fetch;
  try {
    await loadAgents("http://localhost:8787");
  } finally {
    globalThis.fetch = fetch;
  }
}
