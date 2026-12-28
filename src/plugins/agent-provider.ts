import type { z } from "zod";
import { INFERENCE_PROTOCOLS } from "../core";
import { agentTarget, type RunnerPluginAgentTarget } from "../runner-protocol";
import type { AgentProvider } from "./api";
import { optionTextProblem } from "./option-text";
import { SHIPPED_PLUGIN_IDS } from "./shipped";

/* Security: The registry refuses these IDs from any other package, so the ID proves the agent is Paws' own. */
export const isOwnAgent = (id: string) => SHIPPED_PLUGIN_IDS["agent-provider"].includes(id);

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
    signIns,
    defaultSignIn,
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
    (!signIns.length && !provider.inference) ||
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
  if (
    inference &&
    (!inference.protocols?.length ||
      inference.protocols.some((format) => !INFERENCE_PROTOCOLS.includes(format)))
  )
    throw new Error(`"${name}" names no format for inference providers that Paws knows.`);
  const ids = new Set<string>();
  for (const method of signIns) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(method.id) || ids.has(method.id))
      throw new Error(`Invalid or duplicate sign-in ID for "${name}".`);
    const problem = optionTextProblem(method);
    if (problem) throw new Error(`Sign-in "${method.id}" of "${name}" ${problem}.`);
    if (
      method.kind === "browser" &&
      method.quotaRecheckMs !== undefined &&
      (!Number.isSafeInteger(method.quotaRecheckMs) ||
        method.quotaRecheckMs < 60_000 ||
        method.quotaRecheckMs > 86_400_000)
    )
      throw new Error(`Invalid quota recheck interval for "${name}".`);
    if (method.kind === "browser") {
      const { models, neededSetting } = method;
      if (models?.some((model) => !model.trim()))
        throw new Error(`Incomplete sign-in "${method.id}" of "${name}".`);
      const { properties } = provider.definition.settings?.schema ?? {};
      const setting = (properties as Record<string, { type?: unknown }> | undefined)?.[
        neededSetting ?? ""
      ];
      if (neededSetting !== undefined && setting?.type !== "boolean")
        throw new Error(`Sign-in "${method.id}" of "${name}" needs a boolean setting.`);
    }
    ids.add(method.id);
  }
  const id = defaultSignIn.subscription;
  if (signIns.length ? !ids.has(id ?? "") : id !== undefined)
    throw new Error(`Invalid default sign-in for "${name}".`);
}

/* Security: Only a new sign-in uses the default. Stored credentials never go to a method that didn't write them. */
export function agentSignIn(provider: AgentProvider, storedId?: string | null) {
  const id = storedId === undefined ? provider.defaultSignIn.subscription : storedId;
  const method = provider.signIns.find((candidate) => candidate.id === id);
  if (!method) throw new Error("Unknown agent sign-in method.");
  return method;
}
