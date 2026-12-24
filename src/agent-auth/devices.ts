import { AGENT_PACKAGES } from "../agent-catalog";
import {
  agentSignIn,
  builtinDeviceProviders,
  createAgentProviderRegistry,
  type AgentProvider,
} from "../plugins";
import {
  accessCredentialFiles,
  RunnerAgentCredentialFilesSchema,
  GOOGLE_AI_PLAN_CREDENTIAL_FILE,
} from "../runner-protocol";

export function deviceRegistry(providers: readonly AgentProvider[] = builtinDeviceProviders()) {
  const registry = createAgentProviderRegistry({
    integrations: AGENT_PACKAGES,
    builtins: providers,
    pluginSystem: false,
    allowed: new Set(),
  });
  return (agent: string, storedId?: string | null) => {
    const method = agentSignIn(registry.resolve(agent), "subscription", storedId);
    if (method.kind !== "device") throw new Error("Device sign-in is unavailable");
    return method;
  };
}

let defaults: ReturnType<typeof deviceRegistry> | undefined;
export function runnerAccessFiles(agent: string, blob: string) {
  const files = RunnerAgentCredentialFilesSchema.parse(JSON.parse(blob));
  if (
    files.length === 1 &&
    ((agent === "opencode" && files[0]?.path === GOOGLE_AI_PLAN_CREDENTIAL_FILE) ||
      agent === "grok")
  )
    return accessCredentialFiles(blob);
  defaults ??= deviceRegistry();
  return RunnerAgentCredentialFilesSchema.parse(
    defaults(agent).runnerFiles({ files, expiresAt: 0 }),
  );
}
