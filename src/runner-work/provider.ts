import { AGENT_PACKAGES } from "../agent-catalog";
import { experimentalSettings } from "../config";
import {
  createPluginRegistry,
  type createAgentProviderRegistry,
  validatePluginInput,
  type PluginInputs,
} from "../plugins";
import { ProviderLaunchRefSchema, type RunnerCommand } from "../runner-protocol";

export type ProviderPilot = {
  home: string;
  // Security: Supplied only after the release supporting credential delivery is required.
  credentials?: {
    refresh(accountId: string, signal: AbortSignal): Promise<boolean>;
  };
  forWorkspace(
    workspaceId: string,
  ): Pick<ReturnType<typeof createAgentProviderRegistry>, "resolve"> | undefined;
};

export function resolveProviderLaunch(
  pilot: ProviderPilot | undefined,
  command: Extract<RunnerCommand, { type: "run" }>,
  snapshot: unknown,
) {
  if (!pilot || !experimentalSettings(pilot.home).pluginSystem)
    throw new Error("Plugin agent launch is disabled.");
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
    !Object.hasOwn(AGENT_PACKAGES, provider.runnerIntegrationId) ||
    saved?.profiles?.implementer?.agent !== providerId ||
    inputs?.length !== 1 ||
    !settings ||
    provider.definition.configuration?.secretSlots?.length
  )
    throw new Error("Provider or saved settings unavailable.");
  validatePluginInput(createPluginRegistry([provider]), settings);
  if (command.resumeSessionId && !provider.restoresSessions)
    throw new Error("Provider cannot resume this session.");
  const ref = ProviderLaunchRefSchema.parse({
    providerId,
    runnerIntegrationId: provider.runnerIntegrationId,
    implementationVersion: provider.definition.implementationVersion,
    settingsSnapshotId: settings.digest,
  });
  if (command.provider && !Bun.deepEquals(command.provider, ref))
    throw new Error("Provider launch changed.");
  return ref;
}
