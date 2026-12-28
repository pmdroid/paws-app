import { isSupportedAgent } from "../core";
import {
  agentProgramTarget,
  createPluginRegistry,
  type createAgentProviderRegistry,
  pluginInputOutdated,
  validatePluginInput,
  type PluginInputs,
  type AgentProvider,
} from "../plugins";
import {
  agentListText,
  ProviderLaunchRefSchema,
  type RunnerCommand,
  type RunnerPluginAgentTarget,
} from "../runner-protocol";

export type ProviderPilot = {
  // Security: Supplied only after the release supporting credential delivery is required.
  credentials?: {
    refresh(accountId: string, signal: AbortSignal): Promise<boolean>;
  };
  forWorkspace(
    workspaceId: string,
  ): Pick<ReturnType<typeof createAgentProviderRegistry>, "resolve"> | undefined;
};

/* Invariant: Null for an agent that can't launch. A provider launch has one frozen configuration and cannot accept secret slots. */
export function providerProgramPin(provider: AgentProvider): {
  program?: RunnerPluginAgentTarget | null;
} {
  if (provider.definition.settings?.secrets?.length) return { program: null };
  return provider.program ? { program: agentProgramTarget(provider) } : {};
}

/* Invariant: The list for a snapshot of the VMs, in no particular order of need. A VM made from it gets its own list. */
export function agentRequestFile(providers: readonly AgentProvider[]): string | null {
  const agents = providers.flatMap((provider) => providerProgramPin(provider).program ?? []);
  return agents.length
    ? agentListText(agents.toSorted((a, b) => a.agent.localeCompare(b.agent)))
    : null;
}

export function resolveProviderLaunch(
  pilot: ProviderPilot | undefined,
  command: Extract<RunnerCommand, { type: "run" }>,
  snapshot: unknown,
  delivered = false,
) {
  if (!pilot) throw new Error("This Paws has no installed agents.");
  const providerId = command.profile.agent;
  const provider = pilot.forWorkspace(command.workspaceId)?.resolve(providerId);
  const saved = snapshot as {
    profiles?: { implementer?: { agent?: string } };
    pluginInputs?: PluginInputs[];
  } | null;
  const inputs = saved?.pluginInputs?.filter((i) => i.pluginId === "agent-provider:" + providerId);
  const settings = inputs?.[0];
  if (
    !provider ||
    provider.definition.name !== providerId ||
    (provider.runnerIntegrationId === "plugin"
      ? provider.program?.agent !== providerId
      : !isSupportedAgent(provider.runnerIntegrationId)) ||
    saved?.profiles?.implementer?.agent !== providerId ||
    (provider.definition.settings ? inputs?.length !== 1 : settings) ||
    provider.definition.settings?.secrets?.length
  )
    throw new Error("Provider or saved settings unavailable.");
  const installed = createPluginRegistry([provider]);
  // Invariant: A turn that a runner already has keeps the build it started with after an update, also when a file brought the same version again.
  const started = delivered ? command.provider : undefined;
  if (
    started?.providerId === providerId &&
    (provider.definition.implementationVersion !== started.implementationVersion ||
      (settings
        ? settings.implementationVersion !== started.implementationVersion ||
          pluginInputOutdated(installed, settings)
        : started.settingsSnapshotId !== undefined))
  )
    return started;
  if (settings) validatePluginInput(installed, settings);
  if (provider.program && !provider.program.program.restoresSessions) {
    delete command.resumeSessionId;
    delete command.restoreSession;
  }
  if (command.resumeSessionId && !provider.restoresSessions)
    throw new Error("Provider cannot resume this session.");
  const ref = ProviderLaunchRefSchema.parse({
    providerId,
    runnerIntegrationId: provider.runnerIntegrationId,
    implementationVersion: provider.definition.implementationVersion,
    ...(settings ? { settingsSnapshotId: settings.digest } : {}),
  });
  if (command.provider && !Bun.deepEquals(command.provider, ref))
    throw new Error("Provider launch changed.");
  return ref;
}
