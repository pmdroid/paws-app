import { createHash } from "node:crypto";
import { AGENT_PACKAGES } from "../agent-catalog";
import { experimentalSettings } from "../config";
import {
  createPluginRegistry,
  type createAgentProviderRegistry,
  validatePluginInput,
  type PluginInputs,
} from "../plugins";
import {
  RunnerPluginAgentTargetSchema,
  ProviderLaunchRefSchema,
  type RunnerCommand,
} from "../runner-protocol";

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

function targetFor(program: unknown) {
  const target = RunnerPluginAgentTargetSchema.parse(program);
  return { ...target, id: createHash("sha256").update(JSON.stringify(target)).digest("hex") };
}

export function programTargets(
  pilot: ProviderPilot | undefined,
  workspace: string,
  names: readonly string[],
) {
  if (!pilot || !experimentalSettings(pilot.home).pluginSystem) return [];
  const registry = pilot.forWorkspace(workspace);
  return names.flatMap((name) => {
    const provider = registry?.resolve(name);
    if (provider?.runnerIntegrationId !== "plugin") return [];
    const target = targetFor(provider.program);
    return target.agent === name ? [target] : [];
  });
}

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
    (provider.runnerIntegrationId === "plugin"
      ? provider.program?.agent !== providerId
      : !Object.hasOwn(AGENT_PACKAGES, provider.runnerIntegrationId)) ||
    saved?.profiles?.implementer?.agent !== providerId ||
    inputs?.length !== 1 ||
    !settings ||
    provider.definition.configuration?.secretSlots?.length
  )
    throw new Error("Provider or saved settings unavailable.");
  validatePluginInput(createPluginRegistry([provider]), settings);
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
    ...(provider.program ? { program: targetFor(provider.program) } : {}),
    settingsSnapshotId: settings.digest,
  });
  if (command.provider && !Bun.deepEquals(command.provider, ref))
    throw new Error("Provider launch changed.");
  return ref;
}
