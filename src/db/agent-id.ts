import { legacyAgent, RunnerAgentIdSchema } from "../runner-protocol";
import type { Q } from "./db";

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
