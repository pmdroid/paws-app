import { isSupportedAgent } from "../core";
import { RunnerAgentIdSchema } from "../runner-protocol";
import type { Db, Q } from "./db";

export function agentIdProblem(q: Q, id: string, dispatch = false) {
  if (isSupportedAgent(id)) return null;
  if (!RunnerAgentIdSchema.safeParse(id).success || !q.agentProviders?.()?.has(id))
    return "Unknown or disabled agent: " + id;
  // Security: A provider registration does not prove that the runner has a compatible launch integration.
  return dispatch ? "Runner launch for plugin agents is unavailable: " + id : null;
}

export function requireAgentId(q: Q, id: string, dispatch = false) {
  const problem = agentIdProblem(q, id, dispatch);
  if (problem) throw new Error(problem);
}

/* Invariant: A plugin agent's own label while its plugin is on. A built-in agent has none. */
export function pluginAgentLabel(q: Q, id: string) {
  return isSupportedAgent(id) ? undefined : q.agentProviders?.()?.get(id);
}

/* Invariant: A built-in agent keeps its id. */
export async function agentLabel(store: Db, id: string) {
  return store.run(function* (q) {
    yield* [];
    return pluginAgentLabel(q, id) ?? id;
  });
}
