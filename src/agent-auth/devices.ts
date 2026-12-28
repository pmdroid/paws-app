import { isSupportedAgent } from "../core";
import {
  accessCredentialExpiry,
  agentSignIn,
  createAgentProviderRegistry,
  unrenewableAccess,
  type AgentProvider,
} from "../plugins";
import {
  RunnerAgentCredentialFilesSchema,
  type RunnerAgentCredentialFiles,
} from "../runner-protocol";
import { API_KEY_FILE } from "../credentials";
import { guardedProvider } from "./plugin-calls";

export type PluginAgents = (agent: string) => AgentProvider | undefined;

export function agentRegistry(providers: readonly AgentProvider[], plugins?: PluginAgents) {
  const registry = createAgentProviderRegistry({
    builtins: providers,
    allowed: new Set(),
  });
  const resolve = (agent: string) => {
    const plugin = isSupportedAgent(agent) ? undefined : plugins?.(agent);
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

const CLAUDE_STATE = ".claude/.claude.json";
const FIXED = [API_KEY_FILE, ".claude/paws-oauth.json"];

/* Security: The token that renews a sign-in stays in Paws. A runner gets only what a turn needs. An `expiresAt` of null means that the sign-in is an API key or a setup token. */
export function runnerSignIn(
  providers: readonly AgentProvider[],
  agent: string,
  blob: string,
  storedId?: string | null,
): { files: RunnerAgentCredentialFiles; expiresAt: number | null; renewable: boolean } {
  const files = RunnerAgentCredentialFilesSchema.parse(JSON.parse(blob));
  if (files.some(({ path }) => FIXED.includes(path))) {
    const fixed = files.filter(({ path }) => FIXED.includes(path) || path === CLAUDE_STATE);
    return { files: fixed, expiresAt: null, renewable: false };
  }
  const unrenewable = unrenewableAccess(files);
  if (unrenewable) return { ...unrenewable, renewable: false };
  const access = RunnerAgentCredentialFilesSchema.parse(
    agentRegistry(providers).renewal(agent, storedId).runnerFiles({ files, expiresAt: 0 }),
  );
  let expiresAt: number | null;
  try {
    expiresAt = accessCredentialExpiry(access);
  } catch {
    // Why: Access without a readable end is renewed right away.
    expiresAt = 0;
  }
  return { files: access, expiresAt, renewable: true };
}
