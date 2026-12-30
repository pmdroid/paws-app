import {
  accessCredentialExpiry,
  agentRunner,
  agentSignIn,
  isOwnAgent,
  unrenewableAccess,
  type AgentWithSignIns,
} from "../plugins";
import {
  RunnerAgentCredentialFilesSchema,
  type RunnerAgentCredentialFiles,
} from "../runner-protocol";
import { API_KEY_FILE } from "../credentials";
import { guardedProvider } from "./plugin-calls";

export type PluginAgents = (agent: string) => AgentWithSignIns | undefined;

export function agentRegistry(providers: readonly AgentWithSignIns[], plugins?: PluginAgents) {
  const resolve = (agent: string) => {
    const plugin = isOwnAgent(agent) ? undefined : plugins?.(agent);
    if (plugin) return guardedProvider(plugin);
    const own = providers.find(({ definition }) => definition.name === agent);
    if (!own) throw new Error("Unknown or disallowed agent provider.");
    return own;
  };
  function renewal(agent: string, storedId?: string | null) {
    const method = agentSignIn(resolve(agent), storedId);
    if (method.kind !== "device" && method.kind !== "browser")
      throw new Error("Unsupported central credential");
    return method;
  }
  return {
    resolve,
    renewal,
    device(agent: string) {
      const method = resolve(agent).signIns.find(({ kind }) => kind === "device");
      if (method?.kind !== "device") throw new Error("Device sign-in is unavailable");
      return method;
    },
  };
}

/* Security: The token that renews a sign-in stays in Paws. A runner gets only what a turn needs. An `expiresAt` of null means that the sign-in is an API key or a setup token. */
export function runnerSignIn(
  providers: readonly AgentWithSignIns[],
  agent: string,
  blob: string,
  storedId?: string | null,
): { files: RunnerAgentCredentialFiles; expiresAt: number | null; renewable: boolean } {
  const files = RunnerAgentCredentialFilesSchema.parse(JSON.parse(blob));
  const side = agentRunner(agent);
  const isFixed = (path: string) => path === API_KEY_FILE || path === side?.access.setupToken?.file;
  if (files.some(({ path }) => isFixed(path))) {
    const fixed = files.filter(({ path }) => isFixed(path) || path === side?.signIn.state);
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
