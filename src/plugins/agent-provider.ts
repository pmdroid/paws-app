import type { z } from "zod";
import { INFERENCE_PROTOCOLS } from "../core";
import { agentTarget, type RunnerPluginAgentTarget } from "../runner-protocol";
import type { AgentProvider, AgentSignIn, InferenceProvider } from "./api";
import { SHIPPED_PLUGIN_IDS } from "./shipped";

/* Security: The registry refuses these IDs from any other package, so the ID proves the agent is Paws' own. */
export const isOwnAgent = (id: string) => SHIPPED_PLUGIN_IDS["agent-provider"].includes(id);

const isOwnProvider = (id: string) => SHIPPED_PLUGIN_IDS["inference-provider"].includes(id);

const PROVIDER_ID = /^[a-z][a-z0-9-]{0,63}$/;

const targets = new WeakMap<object, RunnerPluginAgentTarget>();

/* Invariant: The program that a new VM installs for this agent. Its `id` changes with every byte of the declaration. */
export function agentProgramTarget({ definition, program }: AgentProvider) {
  // Why: Paws asks for this in nearly every transaction, and reading a lockfile takes milliseconds.
  const known = program && targets.get(program);
  if (known) return known;
  try {
    const target = agentTarget(program);
    targets.set(program!, target);
    return target;
  } catch (error) {
    const { message, path } = (error as z.ZodError).issues[0]!;
    const where = path.length ? ` at ${path.join(".")}` : "";
    throw new Error(`Invalid program for "${definition.name}"${where}: ${message}.`, {
      cause: error,
    });
  }
}

export function validateAgentProvider(
  provider: AgentProvider,
  runnerIntegrations: readonly string[],
) {
  const {
    definition: { name },
    runnerIntegrationId,
  } = provider;
  if (
    (runnerIntegrationId === "plugin"
      ? !provider.program ||
        provider.program?.agent !== name ||
        provider.program.program?.restoresSessions !== provider.restoresSessions
      : !!provider.program || !runnerIntegrations.includes(runnerIntegrationId)) ||
    !/^[a-z][a-z0-9-]*$/.test(runnerIntegrationId)
  )
    throw new Error(`Unknown runner integration for "${name}".`);
  if (provider.program) agentProgramTarget(provider);
  if (
    provider.definition.kind !== "agent-provider" ||
    !provider.label.trim() ||
    typeof provider.restoresSessions !== "boolean"
  )
    throw new Error(`Incomplete agent provider "${name}".`);
  if (
    typeof provider.skills !== "boolean" ||
    typeof provider.hooks !== "boolean" ||
    ![null, "command", "session"].includes(provider.review)
  )
    throw new Error(
      `"${name}" doesn't say whether it takes skills and hooks and how it reviews. Install a version made for this Paws.`,
    );
  if (provider.reviewCommand !== undefined && provider.review !== "session")
    throw new Error(`"${name}" names a review command, but it doesn't review in a session.`);
  const { inference } = provider;
  if (!PROVIDER_ID.test(inference?.usualProvider ?? ""))
    throw new Error(`"${name}" doesn't say which provider it usually works with.`);
  if (
    !Array.isArray(inference.protocols) ||
    inference.protocols.some((format) => !INFERENCE_PROTOCOLS.includes(format))
  )
    throw new Error(`"${name}" names a format for inference providers that Paws doesn't know.`);
}

/* Invariant: An installed agent with the sign-ins that the running providers have for it. */
export type AgentWithSignIns = AgentProvider & {
  readonly signIns: readonly (AgentSignIn & Readonly<{ provider: string }>)[];
};

/* Security: Only Paws' own providers sign in to Paws' own agents, so no other package gets their
 * stored logins. Paws never signs in to an added agent through a browser address. */
export function withSignIns(
  agent: AgentProvider,
  providers: readonly InferenceProvider[],
): AgentWithSignIns {
  const { name } = agent.definition;
  const own = isOwnAgent(name);
  const offered = providers
    .filter(({ definition }) => !own || isOwnProvider(definition.name))
    .flatMap(({ definition, signIns = [] }) =>
      signIns
        .filter((method) => method.agent === name && (own || method.kind !== "browser"))
        .map((method) => ({ ...method, provider: definition.name })),
    );
  // Security: A stored login names only its method, so one that two providers offer goes to neither.
  const signIns = offered.filter(({ id }) => offered.filter((m) => m.id === id).length === 1);
  return Object.assign(Object.create(Object.getPrototypeOf(agent)), agent, { signIns });
}

export function agentSignIn(provider: AgentWithSignIns, id: string | null | undefined) {
  const method = provider.signIns.find((candidate) => candidate.id === id);
  if (!method) throw new Error("Unknown agent sign-in method.");
  return method;
}
