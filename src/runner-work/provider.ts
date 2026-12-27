import { createHash } from "node:crypto";
import { AGENT_PACKAGES } from "../agent-catalog";
import type { ApprovedAgentPackage } from "../db";
import {
  createPluginRegistry,
  pluginSettingsOf,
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
  type RunnerInstalledAgent,
  type RunnerAgentTarget,
  legacyAgent,
} from "../runner-protocol";

export type ProviderPilot = {
  // Security: Only the host can bind a loaded provider to its verified package digest.
  approved?: ReadonlyMap<AgentProvider, NonNullable<RunnerPluginAgentTarget["implementation"]>>;
  // Security: Supplied only after the release supporting credential delivery is required.
  credentials?: {
    refresh(accountId: string, signal: AbortSignal): Promise<boolean>;
  };
  forWorkspace(
    workspaceId: string,
  ): Pick<ReturnType<typeof createAgentProviderRegistry>, "resolve"> | undefined;
};

function targetFor(pilot: ProviderPilot, provider: AgentProvider) {
  const approved = pilot.approved?.get(provider);
  const target = RunnerPluginAgentTargetSchema.parse(
    approved ? { implementation: approved, ...provider.program } : provider.program,
  );
  if (
    legacyAgent(target.agent) &&
    (!Bun.deepEquals(approved, target.implementation) ||
      target.implementation?.version !== provider.definition.implementationVersion)
  )
    throw new Error("Unapproved agent package.");
  return { ...target, id: programId(target) };
}

function programId(target: RunnerPluginAgentTarget) {
  return createHash("sha256").update(JSON.stringify(target)).digest("hex");
}

export function providerProgramPin(provider: AgentProvider) {
  // Invariant: Provider launches require one frozen configuration and cannot accept secret slots.
  const settings = pluginSettingsOf(provider.definition);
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

export function programTargets(
  pilot: ProviderPilot | undefined,
  workspace: string,
  names: readonly string[],
  agentImplementations: boolean,
) {
  const registry = pilot?.forWorkspace(workspace);
  const programs = names.flatMap((name) => {
    if (!pilot || (!agentImplementations && legacyAgent(name))) return [];
    const provider = registry?.resolve(name);
    if (provider?.runnerIntegrationId !== "plugin") return [];
    // Invariant: An agent that can't launch must not keep the other agents from their updates.
    if (!legacyAgent(name) && !providerProgramPin(provider).program) return [];
    const target = targetFor(pilot, provider);
    return target.agent === name ? [target] : [];
  });
  return {
    matches(row: RunnerInstalledAgent) {
      const target = programs.find((t) => t.agent === row.agent);
      return (
        !!target &&
        target.id === row.target &&
        target.version === row.version &&
        Bun.deepEquals(target.implementation, row.implementation)
      );
    },
    merge(targets: (RunnerAgentTarget | RunnerPluginAgentTarget)[]) {
      return [...targets.filter((t) => !programs.some((p) => p.agent === t.agent)), ...programs];
    },
  };
}

/* Invariant: The programs of the installed Claude, Codex and OpenCode packages, by agent. */
export function agentPackageTargets(approved: NonNullable<ProviderPilot["approved"]>) {
  return new Map<string, ApprovedAgentPackage>(
    [...approved].map(([provider, implementation]) => [
      provider.definition.name,
      { ...targetFor({ approved, forWorkspace: () => undefined }, provider), implementation },
    ]),
  );
}

/* Why: A package without settings has nothing to freeze, so every launch of it carries the same digest. */
const NO_SETTINGS = createHash("sha256").update("{}").digest("hex");

export function agentPackageLaunch(target: ApprovedAgentPackage) {
  return ProviderLaunchRefSchema.parse({
    implementation: target.implementation,
    providerId: target.agent,
    runnerIntegrationId: "plugin",
    implementationVersion: target.implementation.version,
    program: target,
    settingsSnapshotId: NO_SETTINGS,
  });
}

/* Invariant: The same bytes per agent as the file a runner writes from a heartbeat. The installer
 * refuses a known request ID whose content changed.
 */
export function agentRequestFile(pilot: ProviderPilot, names: readonly string[]): string | null {
  const targets = programTargets(pilot, "", names.toSorted(), pilot.approved !== undefined);
  const parsed = RunnerAgentTargetsSchema.safeParse(targets.merge([]));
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
      : !Object.hasOwn(AGENT_PACKAGES, provider.runnerIntegrationId)) ||
    saved?.profiles?.implementer?.agent !== providerId ||
    inputs?.length !== 1 ||
    !settings ||
    pluginSettingsOf(provider.definition)?.secrets?.length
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
      started.program?.id !== (provider.program && targetFor(pilot, provider).id)) &&
    started.implementation?.package === pilot.approved?.get(provider)?.package
  )
    return started;
  validatePluginInput(installed, settings);
  if (provider.program && !provider.program.program.restoresSessions) {
    delete command.resumeSessionId;
    delete command.restoreSession;
  }
  if (command.resumeSessionId && !provider.restoresSessions)
    throw new Error("Provider cannot resume this session.");
  const program = provider.program && targetFor(pilot, provider);
  const ref = ProviderLaunchRefSchema.parse({
    ...(program?.implementation ? { implementation: program.implementation } : {}),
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
