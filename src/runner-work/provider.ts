import { createHash } from "node:crypto";
import {
  createPluginRegistry,
  type createAgentProviderRegistry,
  pluginInputOutdated,
  validatePluginInput,
  type PluginInputs,
  type AgentProvider,
} from "../plugins";
import {
  RunnerAgentTargetsSchema,
  RunnerPluginAgentTargetSchema,
  ProviderLaunchRefSchema,
  type RunnerCommand,
  type RunnerPluginAgentTarget,
  legacyAgent,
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

function targetFor(provider: AgentProvider) {
  const target = RunnerPluginAgentTargetSchema.parse(provider.program);
  return { ...target, id: programId(target) };
}

function programId(target: RunnerPluginAgentTarget) {
  return createHash("sha256").update(JSON.stringify(target)).digest("hex");
}

export function providerProgramPin(provider: AgentProvider) {
  // Invariant: Provider launches require one frozen configuration and cannot accept secret slots.
  const { settings } = provider.definition;
  if (!legacyAgent(provider.definition.name) && (!settings || settings.secrets?.length))
    return { program: null };
  if (!provider.program) return {};
  const result = RunnerPluginAgentTargetSchema.safeParse(provider.program);
  if (
    !result.success ||
    result.data.agent !== provider.definition.name ||
    result.data.implementation
  )
    return { program: null };
  return { program: { id: programId(result.data), version: result.data.version } };
}

/* Invariant: The programs that runners install for plugin agents. Our own agents come with the runner. */
export function programTargets(
  pilot: ProviderPilot | undefined,
  workspace: string,
  names: readonly string[],
): RunnerPluginAgentTarget[] {
  const registry = pilot?.forWorkspace(workspace);
  return names.flatMap((name) => {
    if (legacyAgent(name)) return [];
    const provider = registry?.resolve(name);
    if (provider?.runnerIntegrationId !== "plugin") return [];
    // Invariant: An agent that can't launch must not keep the other agents from their programs.
    if (!providerProgramPin(provider).program) return [];
    const target = targetFor(provider);
    return target.agent === name ? [target] : [];
  });
}

/* Invariant: The same bytes per agent as the file a runner writes from a heartbeat. The installer
 * refuses a known request ID whose content changed.
 */
export function agentRequestFile(pilot: ProviderPilot, names: readonly string[]): string | null {
  const parsed = RunnerAgentTargetsSchema.safeParse(programTargets(pilot, "", names.toSorted()));
  if (!parsed.success || parsed.data.length === 0) return null;
  const requests = parsed.data.map((target) => {
    if (!("program" in target)) return target;
    const { package: name, command } = target.program;
    return { ...target, program: { package: name, command } };
  });
  return JSON.stringify({ format: 1, requests });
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
      : !legacyAgent(provider.runnerIntegrationId)) ||
    saved?.profiles?.implementer?.agent !== providerId ||
    inputs?.length !== 1 ||
    !settings ||
    provider.definition.settings?.secrets?.length
  )
    throw new Error("Provider or saved settings unavailable.");
  const installed = createPluginRegistry([provider]);
  // Invariant: A turn that a runner already has keeps the build it started with after an update, also when a file brought the same version again.
  const started = delivered ? command.provider : undefined;
  if (
    started?.providerId === providerId &&
    (provider.definition.implementationVersion !== started.implementationVersion ||
      settings.implementationVersion !== started.implementationVersion ||
      pluginInputOutdated(installed, settings) ||
      started.program?.id !== (provider.program && targetFor(provider).id))
  )
    return started;
  validatePluginInput(installed, settings);
  if (provider.program && !provider.program.program.restoresSessions) {
    delete command.resumeSessionId;
    delete command.restoreSession;
  }
  if (command.resumeSessionId && !provider.restoresSessions)
    throw new Error("Provider cannot resume this session.");
  const program = provider.program && targetFor(provider);
  const ref = ProviderLaunchRefSchema.parse({
    providerId,
    runnerIntegrationId: provider.runnerIntegrationId,
    implementationVersion: provider.definition.implementationVersion,
    ...(program ? { program } : {}),
    settingsSnapshotId: settings.digest,
  });
  if (command.provider && !Bun.deepEquals(command.provider, ref))
    throw new Error("Provider launch changed.");
  return ref;
}
