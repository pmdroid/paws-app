import type { z } from "zod";
import { INFERENCE_PROTOCOLS, SUPPORTED_AGENTS } from "../core";
import { agentTarget, type RunnerPluginAgentTarget } from "../runner-protocol";
import type { AgentProvider, AgentSignIn } from "./api";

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

export function validateAgentProvider(provider: AgentProvider) {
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
      : !!provider.program || !SUPPORTED_AGENTS.some((agent) => agent === runnerIntegrationId)) ||
    !/^[a-z][a-z0-9-]*$/.test(runnerIntegrationId)
  )
    throw new Error(`Unknown runner integration for "${name}".`);
  if (provider.program) agentProgramTarget(provider);
  if (
    provider.definition.kind !== "agent-provider" ||
    !provider.label.trim() ||
    !signIns.length ||
    typeof provider.restoresSessions !== "boolean"
  )
    throw new Error(`Incomplete agent provider "${name}".`);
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
    if (
      method.kind === "browser" &&
      method.quotaRecheckMs !== undefined &&
      (!Number.isSafeInteger(method.quotaRecheckMs) ||
        method.quotaRecheckMs < 60_000 ||
        method.quotaRecheckMs > 86_400_000)
    )
      throw new Error(`Invalid quota recheck interval for "${name}".`);
    if (method.kind === "browser") {
      const { label, models, neededSetting } = method;
      if (typeof label !== "string" || !label.trim() || models?.some((model) => !model.trim()))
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
  for (const billing of ["subscription", "api_key"] as const) {
    const methods = signIns.filter((method) => method.billing === billing);
    const id = defaultSignIn[billing];
    if (methods.length ? !methods.some((method) => method.id === id) : id !== undefined)
      throw new Error(`Invalid default ${billing} sign-in for "${name}".`);
  }
}

/* Invariant: Only an account without a recorded method uses the billing default. */
export function agentSignIn(
  provider: AgentProvider,
  billing: AgentSignIn["billing"],
  storedId?: string | null,
) {
  // Security: An older plugin account cannot send stored credentials to a new default.
  if (
    storedId === null &&
    !SUPPORTED_AGENTS.some((agent) => agent === provider.definition.name) &&
    provider.signIns.filter((method) => method.billing === billing).length !== 1
  )
    throw new Error("Unknown agent sign-in method.");
  const id = storedId ?? provider.defaultSignIn[billing];
  const method = provider.signIns.find(
    (candidate) => candidate.billing === billing && candidate.id === id,
  );
  if (!method) throw new Error("Unknown agent sign-in method.");
  return method;
}
