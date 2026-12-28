import { RunnerAgentIdSchema } from "../runner-protocol";
import type { Q } from "./db";

/* Security: Saved text that is no ID must never reach a page as an agent's name. */
export const isAgentId = (value: unknown): value is string =>
  RunnerAgentIdSchema.safeParse(value).success;

/* Invariant: Undefined for an agent whose plugin isn't installed. */
export const agentFacts = (q: Pick<Q, "agentProviders">, id: string) =>
  q.agentProviders?.().get(id);

/* Invariant: In the order in which the plugins were loaded. */
export const agentsWith = (q: Pick<Q, "agentProviders">, ability: "skills" | "hooks") =>
  [...(q.agentProviders?.() ?? [])].flatMap(([id, facts]) => (facts[ability] ? [id] : []));

/* Invariant: Only agents from Paws' own packages, whose sign-ins runners check. */
export const ownAgents = (q: Pick<Q, "agentProviders">) =>
  [...(q.agentProviders?.() ?? [])].flatMap(([id, { own }]) => (own ? [id] : []));

/* Security: Only an agent from Paws' own package may use every sign-in, extra usage and the built-in launch. */
export const ownAgent = (q: Pick<Q, "agentProviders">, id: string) =>
  agentFacts(q, id)?.own ?? false;

export function agentIdProblem(q: Q, id: string, dispatch = false) {
  const facts = isAgentId(id) ? agentFacts(q, id) : undefined;
  if (!facts) return "Unknown or disabled agent: " + id;
  // Security: A provider registration does not prove that the runner has a compatible launch integration.
  return dispatch && !facts.own ? "Runner launch for plugin agents is unavailable: " + id : null;
}

export function requireAgentId(q: Q, id: string, dispatch = false) {
  const problem = agentIdProblem(q, id, dispatch);
  if (problem) throw new Error(problem);
}

export const agentLabels = (q: Pick<Q, "agentProviders">, ids: readonly string[]) =>
  ids.map((id) => agentLabel(q, id)).join(", ");

/* Invariant: The name its plugin gives an agent. Without the plugin, saved work and accounts show the ID. */
export const agentLabel = (q: Pick<Q, "agentProviders">, id: string) =>
  agentFacts(q, id)?.label ?? id;
