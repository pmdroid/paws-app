import { agentIdProblem } from "./agent-id";
import { runnerAgentCurrentVersionSteps } from "./runner-agents";
import type { Q } from "./db";

export function workspaceAgent(q: Q, workspaceId: string, agent: string) {
  if (q.workspaceAgents)
    return q.workspaceAgents(workspaceId).find((a) => a.id === agent && a.program !== null);
  return agentIdProblem(q, agent, "dispatch") ? undefined : { id: agent, program: undefined };
}

export function workspaceAgentProblem(q: Q, workspaceId: string, agent: string) {
  const registered = q.workspaceAgents?.(workspaceId).find((a) => a.id === agent);
  return registered?.program === null
    ? "The installed plugin cannot launch " + agent + " with its current configuration"
    : "Agent not installed: " + agent;
}

/* Invariant: Names the agent version that a runner starts, which is the one that its VM was made with. A plugin update changes nothing on it. */
export function* runnerAgentPinSteps(q: Q, workspaceId: string, runnerId: string, agent: string) {
  const provider = workspaceAgent(q, workspaceId, agent);
  if (!provider) return null;
  const installed = yield* runnerAgentCurrentVersionSteps(q, runnerId, agent);
  return provider.program && installed === null ? null : JSON.stringify([agent, installed]);
}
