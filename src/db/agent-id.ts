import { legacyAgent, RunnerAgentIdSchema } from "../runner-protocol";
import type { Db, Q } from "./db";

type Purpose = "report" | "active" | "dispatch";

export function agentIdProblem(q: Q, id: string, purpose: Purpose) {
  if (legacyAgent(id))
    return id === "grok" && purpose !== "report" ? "Grok is no longer supported." : null;
  if (!RunnerAgentIdSchema.safeParse(id).success || !q.agentProviders?.()?.has(id))
    return "Unknown or disabled agent: " + id;
  // Security: A provider registration does not prove that the runner has a compatible launch integration.
  return purpose === "dispatch" ? "Runner launch for plugin agents is unavailable: " + id : null;
}

export function requireAgentId(q: Q, id: string, purpose: Purpose = "report") {
  const problem = agentIdProblem(q, id, purpose);
  if (problem) throw new Error(problem);
}

/* Invariant: A plugin agent's own label while its plugin is on. A built-in agent has none. */
export function pluginAgentLabel(q: Q, id: string) {
  return legacyAgent(id) ? undefined : q.agentProviders?.()?.get(id);
}

/* Invariant: A built-in agent keeps its id. */
export async function agentLabel(store: Db, id: string) {
  return store.run(function* (q) {
    yield* [];
    return pluginAgentLabel(q, id) ?? id;
  });
}
