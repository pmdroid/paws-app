import { agentIdProblem } from "./agent-id";
import { runnerAgentCurrentVersionSteps } from "./runner-agents";
import type { Q } from "./db";

export function workspaceAgent(q: Q, workspaceId: string, agent: string) {
  if (q.workspaceAgents)
    return q.workspaceAgents(workspaceId).find((a) => a.id === agent && a.program !== null);
  return agentIdProblem(q, agent, "dispatch")
    ? undefined
    : { id: agent, version: null, program: undefined };
}

export function workspaceAgentProblem(q: Q, workspaceId: string, agent: string) {
  const registered = q.workspaceAgents?.(workspaceId).find((a) => a.id === agent);
  return registered?.program === null
    ? "The installed plugin cannot launch " + agent + " with its current configuration"
    : "Agent not installed: " + agent;
}

/* Invariant: Names the agent version that a runner starts. A plugin's program must be installed at exactly the plugin's version, while our own agents run at the version that came with the runner. */
export function* runnerAgentPinSteps(q: Q, workspaceId: string, runnerId: string, agent: string) {
  const provider = workspaceAgent(q, workspaceId, agent);
  if (!provider) return null;
  const { version, program } = provider;
  const installed = yield* runnerAgentCurrentVersionSteps(q, runnerId, agent, program?.id);
  if (program && installed !== program.version) return null;
  return JSON.stringify([agent, version, program?.id, installed]);
}
