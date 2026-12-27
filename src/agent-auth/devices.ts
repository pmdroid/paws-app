import { AGENT_PACKAGES } from "../agent-catalog";
import { agentSignIn, createAgentProviderRegistry, type AgentProvider } from "../plugins";
import {
  legacyAgent,
  retiredAgentAccess,
  RunnerAgentCredentialFilesSchema,
} from "../runner-protocol";
import { guardedProvider } from "./plugin-calls";

export type PluginAgents = (agent: string) => AgentProvider | undefined;

export function agentRegistry(providers: readonly AgentProvider[], plugins?: PluginAgents) {
  const registry = createAgentProviderRegistry({
    integrations: AGENT_PACKAGES,
    builtins: providers,
    pluginSystem: false,
    allowed: new Set(),
  });
  const resolve = (agent: string) => {
    const plugin = legacyAgent(agent) ? undefined : plugins?.(agent);
    return plugin ? guardedProvider(plugin) : registry.resolve(agent);
  };
  function renewal(agent: string, storedId?: string | null) {
    const method = agentSignIn(resolve(agent), "subscription", storedId);
    if (method.kind !== "device" && method.kind !== "browser")
      throw new Error("Unsupported central credential");
    return method;
  }
  return {
    resolve,
    renewal,
    device(agent: string) {
      const method = renewal(agent);
      if (method.kind !== "device") throw new Error("Device sign-in is unavailable");
      return method;
    },
  };
}

export function runnerAccessFiles(
  providers: readonly AgentProvider[],
  agent: string,
  blob: string,
  storedId?: string | null,
) {
  const files = RunnerAgentCredentialFilesSchema.parse(JSON.parse(blob));
  const legacy = retiredAgentAccess(agent, files);
  if (legacy) return legacy;
  return RunnerAgentCredentialFilesSchema.parse(
    agentRegistry(providers).renewal(agent, storedId).runnerFiles({ files, expiresAt: 0 }),
  );
}
