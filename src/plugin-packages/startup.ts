import type { AgentToolPlugin, EventSource, SecretsProvider } from "../plugins";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  deleteOlderPluginPackagesSteps,
  pluginPackagesSteps,
  pluginPackageSteps,
  type Db,
  type StoredPluginPackage,
} from "../db";
import {
  isBoatVm,
  isExeDevVm,
  isHetznerVm,
  lacksOwnVmParts,
  type BoatVm,
  type ExeDevVm,
} from "../issue-vm";
import { journal, journalCaught } from "../journal";
import {
  createAgentProviderRegistry,
  knownVm,
  MOVED_PLUGINS,
  SHIPPED_PLUGIN_IDS,
  type AgentProvider,
  type CodeHostPlugin,
  type ConnectedApp,
  type Exporter,
  type IssueSource,
  type RepositoryTracker,
  type SetupVmPlugin,
  type StageNeed,
  type StagePlugin,
  type VmPluginHost,
  type VmProviderPlugin,
} from "../plugins";
import {
  RunnerPluginAgentTargetSchema,
  runnersInstallAgentPackages,
  type RunnerPluginAgentTarget,
} from "../runner-protocol";
import type { MovedPluginInUse } from "./install";
import { loadPluginPackage, type LoadedPlugin } from "./load";
import {
  isOwnPackage,
  PluginPackageError,
  requireStageNeeds,
  verifyPluginPackage,
  type PluginManifest,
} from "./manifest";

const LOAD_TIMEOUT_MS = 10_000;

/* Why: A file can be rebuilt with the same version, so the checksum says which build was started. */
export type PluginStart = Readonly<{ version: string; sha256: string; problem: string | null }>;
type AgentPackagePin = NonNullable<RunnerPluginAgentTarget["implementation"]>;
type InstalledStage = Readonly<{ plugin: StagePlugin<StageNeed>; displayName: string }>;
export type InstalledPlugins = Readonly<{
  off: boolean;
  connectedApps?: readonly {
    app: ConnectedApp;
    id: string;
    package: string;
    current(): Promise<boolean>;
  }[];
  issueSources: readonly IssueSource[];
  repositoryTracker?: RepositoryTracker;
  /* Why: Linear also signs people in, so it is kept apart instead of joining as one more tracker. */
  linear?: IssueSource;
  codeHost?: CodeHostPlugin;
  agentProviders: readonly AgentProvider[];
  /* Security: Our own agents' packages whose programs runners install, each with the digest that was checked. */
  agentPackages?: ReadonlyMap<AgentProvider, AgentPackagePin>;
  vmProviders: readonly VmProviderPlugin[];
  extensions?: readonly (AgentToolPlugin | EventSource | SecretsProvider)[];
  exporters: readonly Exporter[];
  stages: readonly InstalledStage[];
  starts: ReadonlyMap<string, readonly PluginStart[]>;
}>;

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: Timer | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new PluginPackageError("The plugin took too long to start.")),
      ms,
    );
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/* Invariant: Loads the newest stored version of each package. A plugin that fails never stops Paws: the version before it runs instead, if it is still stored. */
export async function startInstalledPlugins(options: {
  store: Db;
  folder: string;
  off: boolean;
  integrations: Readonly<Record<string, unknown>>;
  vmHost?: (provider: string) => VmPluginHost;
  /* Why: GitHub Issues works through GitHub and people's GitHub sign-in, so without one of them the tracker says so and stays off. */
  githubSignIn?: boolean;
  /* Why: True when a test brings the code host itself, so GitHub Issues needs no package for it. */
  codeHost?: boolean;
  /* Why: Says whether this Paws can deliver code with the installed GitHub package. */
  runsCodeHost?: (plugin: object) => boolean;
  /* Why: Says whether this Paws can sign people in with the installed Linear package. */
  runsLinear?: (plugin: object) => boolean;
  timeoutMs?: number;
}): Promise<InstalledPlugins> {
  const { store, folder, off, integrations, timeoutMs = LOAD_TIMEOUT_MS } = options;
  const issueSources: IssueSource[] = [];
  const agentProviders: AgentProvider[] = [];
  const agentPackages = new Map<AgentProvider, AgentPackagePin>();
  const vmProviders: VmProviderPlugin[] = [];
  const extensions: (AgentToolPlugin | EventSource | SecretsProvider)[] = [];
  const exporters: Exporter[] = [];
  const stages: InstalledStage[] = [];
  const starts = new Map<string, PluginStart[]>();
  const connectedApps: NonNullable<InstalledPlugins["connectedApps"]>[number][] = [];
  const result: { -readonly [K in keyof InstalledPlugins]: InstalledPlugins[K] } = {
    off,
    extensions,
    connectedApps,
    issueSources,
    agentProviders,
    agentPackages,
    vmProviders,
    exporters,
    stages,
    starts,
  };
  if (off) {
    journal("installed plugins are off: PAWS_PLUGINS=off");
    return result;
  }

  async function start(row: StoredPluginPackage): Promise<LoadedPlugin> {
    const { package: name, version, sha256 } = row;
    // Security: The stored manifest and code are checked again, also against this Paws version's rules.
    const checked = verifyPluginPackage(
      new TextEncoder().encode(JSON.stringify(row.manifest)),
      row.code,
    );
    const scratch = await mkdtemp(join(folder, "plugins-"));
    try {
      const plugin = await within(
        loadPluginPackage(checked, scratch, options.vmHost?.(checked.manifest.id)),
        timeoutMs,
      );
      if (plugin.definition.kind === "agent-provider") {
        const provider = plugin as AgentProvider;
        const { name: id } = provider.definition;
        // Security: Only our own package may carry the ID of one of Paws' own agents.
        const replacement = isOwnPackage("agent-provider", id, name);
        createAgentProviderRegistry({
          integrations,
          builtins: replacement ? [provider] : [],
          installed: () => (replacement ? [] : [provider]),
          allowed: new Set([id]),
        });
        if (replacement && provider.program) {
          const implementation = { kind: "package" as const, package: name, version, sha256 };
          const target = { ...provider.program, implementation };
          if (!RunnerPluginAgentTargetSchema.safeParse(target).success)
            throw new PluginPackageError("Runners can't install this package's programs.");
          agentPackages.set(provider, implementation);
        }
      }
      return plugin;
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  // Invariant: The code host starts first, so GitHub Issues finds it whichever was installed first.
  const rows = (await store.run(pluginPackagesSteps)).toSorted(
    (a, b) =>
      Number(b.kind === "code-host") - Number(a.kind === "code-host") ||
      b.installedAt - a.installedAt,
  );
  for (const { package: name, version, pluginId, ...listed } of rows) {
    const tried = starts.get(name) ?? [];
    if (tried.some(({ problem }) => problem === null)) continue;
    starts.set(name, tried);
    let { sha256 } = listed;
    try {
      const row = await store.run((q) => pluginPackageSteps(q, name, version));
      if (!row) throw new PluginPackageError("The plugin was removed.");
      // Why: Another process may have stored a new build of this version since the list was read.
      sha256 = row.sha256;
      const plugin = await start(row);
      const { kind } = plugin.definition;
      if (kind === "issue-provider" && plugin.definition.name === "github-issues") {
        if (!("codeHost" in plugin && plugin.codeHost === "github"))
          throw new PluginPackageError("The plugin doesn't work through GitHub's connection.");
        if (!options.codeHost && !result.codeHost)
          throw new PluginPackageError(
            "GitHub Issues needs the GitHub plugin, which isn't running. Install or update it, then restart Paws.",
          );
        if (!options.githubSignIn)
          throw new PluginPackageError(
            "GitHub Issues needs sign-in with GitHub. Set it up, then restart Paws.",
          );
        result.repositoryTracker = plugin;
      } else if (kind === "issue-provider") {
        if ("codeHost" in plugin)
          throw new PluginPackageError("Only GitHub Issues can work through GitHub's connection.");
        if (plugin.definition.name === "linear") {
          if (!options.runsLinear?.(plugin))
            throw new PluginPackageError("This Paws can't use this version of Linear.");
          result.linear = plugin as IssueSource;
        } else issueSources.push(plugin as IssueSource);
      } else if (kind === "connected-app")
        connectedApps.push({
          app: plugin as ConnectedApp,
          id: pluginId,
          async current() {
            const installed = await store.run(pluginPackagesSteps);
            return installed.some(
              (p) =>
                p.package === name &&
                p.version === version &&
                p.pluginId === pluginId &&
                p.kind === "connected-app",
            );
          },
          package: name,
        });
      else if (kind === "agent-provider") agentProviders.push(plugin as AgentProvider);
      else if (kind === "vm-provider") {
        if (lacksOwnVmParts(plugin as VmProviderPlugin))
          throw new PluginPackageError(
            "This version lacks parts that Paws needs. Install another version.",
          );
        vmProviders.push(plugin as VmProviderPlugin);
      } else if (kind === "exporter") exporters.push(plugin as Exporter);
      else if (kind === "agent-tool" || kind === "event-source" || kind === "secrets-provider")
        extensions.push(plugin as AgentToolPlugin | EventSource | SecretsProvider);
      else if (kind === "stage") {
        const stage = plugin as StagePlugin<StageNeed>;
        if (stage.phase !== "verify")
          throw new PluginPackageError("Paws only runs plugins that check finished work.");
        requireStageNeeds(stage.definition.needs);
        if (stages.some((other) => other.plugin.definition.name === pluginId))
          throw new PluginPackageError("Another installed plugin has the same ID.");
        stages.push({ plugin: stage, displayName: (row.manifest as PluginManifest).label });
      } else if (kind === "code-host") {
        if (!options.runsCodeHost?.(plugin))
          throw new PluginPackageError("This Paws can't use this version of GitHub.");
        result.codeHost = plugin as CodeHostPlugin;
      } else throw new PluginPackageError("Paws can't run plugins of this kind yet.");
      tried.push({ version, sha256, problem: null });
      journal(`plugin started: ${name}@${version}`);
      await store.run((q) => deleteOlderPluginPackagesSteps(q, name, row.installedAt));
    } catch (error) {
      journalCaught(error, "pluginPackages.start", null);
      tried.push({
        version,
        sha256,
        problem:
          error instanceof PluginPackageError ? error.message : "The plugin failed to start.",
      });
    }
  }
  return result;
}

/* Why: Paws drives exe.dev, Boat and Hetzner itself, so they aren't among the other providers. */
export function takeInstalledVms<T extends Pick<InstalledPlugins, "vmProviders">>(
  installed: T,
): T & { boat: BoatVm | null; exeDev: ExeDevVm | null; setupVms: readonly SetupVmPlugin[] } {
  return {
    ...installed,
    boat: installed.vmProviders.find(isBoatVm) ?? null,
    exeDev: installed.vmProviders.find(isExeDevVm) ?? null,
    setupVms: installed.vmProviders.filter(isHetznerVm),
    vmProviders: installed.vmProviders.filter(({ definition }) => !knownVm(definition.name)),
  };
}

/* Invariant: Each of Paws' own agents has one provider, from its package. Sign-ins, models and usage come from it at once. Its programs run once every supported runner can install them, and until then a runner uses the copy it brings itself. */
export function takeOwnAgents<T extends Pick<InstalledPlugins, "agentProviders" | "agentPackages">>(
  installed: T,
  others: readonly AgentProvider[] = [],
  startPackages: boolean = runnersInstallAgentPackages(),
) {
  const shipped = SHIPPED_PLUGIN_IDS["agent-provider"];
  const own = installed.agentProviders.filter(({ definition }) =>
    shipped.includes(definition.name),
  );
  const names = new Set(own.map(({ definition }) => definition.name));
  return {
    ...installed,
    agentProviders: installed.agentProviders.filter((provider) => !own.includes(provider)),
    agentPackages: new Map(startPackages ? installed.agentPackages : []),
    ownAgents: [
      ...own.map(({ program: _program, ...provider }): AgentProvider => ({
        ...provider,
        runnerIntegrationId: provider.definition.name,
      })),
      ...others.filter(({ definition }) => !names.has(definition.name)),
    ],
  };
}

/* Why: The plugin runs in Paws, but runners still use their own copy of its agent instead of this package's program. */
export function runnersUseOwnCopy(installed: InstalledPlugins, name: string): boolean {
  return (
    MOVED_PLUGINS.some((p) => p.kind === "agent-provider" && p.package === name) &&
    installed.starts.get(name)?.some(({ problem }) => problem === null) === true &&
    ![...(installed.agentPackages?.values() ?? [])].some((pin) => pin.package === name)
  );
}

/* Invariant: The last export installed runs. Null when none is installed. */
function chosenExporter(
  part: "costs" | "monitoring",
  exporters: readonly Exporter[],
): Exporter | null {
  const able = exporters.filter((exporter) => exporter[part]);
  if (able.length > 1)
    journal(
      `More than one ${part === "costs" ? "cost" : "monitoring"} export is installed. Paws uses "${able[0]!.definition.name}", the last one installed.`,
    );
  return able[0] ?? null;
}

type InstalledExporters = Pick<InstalledPlugins, "exporters">;
export const costExporter = ({ exporters }: InstalledExporters) =>
  chosenExporter("costs", exporters);
export const monitoringExporter = ({ exporters }: InstalledExporters) =>
  chosenExporter("monitoring", exporters);

export type PluginState = "running" | "waiting_for_restart" | "failed" | "off";

export function pluginState(
  installed: InstalledPlugins,
  name: string,
  version: string,
  sha256: string,
): { state: PluginState; problem: string | null } {
  if (installed.off) return { state: "off", problem: null };
  const start = installed.starts
    .get(name)
    ?.find((entry) => entry.version === version && entry.sha256 === sha256);
  if (!start) return { state: "waiting_for_restart", problem: null };
  return { state: start.problem === null ? "running" : "failed", problem: start.problem };
}

/* Why: An installed or updated plugin starts, and a removed one stops, only when Paws restarts. */
export function pluginsNeedRestart(
  installed: InstalledPlugins,
  stored: readonly Readonly<{
    manifest: Pick<PluginManifest, "package" | "version" | "sha256">;
  }>[],
): boolean {
  const packages = new Set(stored.map(({ manifest }) => manifest.package));
  return (
    stored.some(
      ({ manifest }) =>
        pluginState(installed, manifest.package, manifest.version, manifest.sha256).state ===
        "waiting_for_restart",
    ) ||
    [...installed.starts].some(
      ([name, tried]) => !packages.has(name) && tried.some(({ problem }) => problem === null),
    )
  );
}

/* Why: Tells the work that waits for a check why the check's plugin doesn't run. */
export function missingStage(
  installed: InstalledPlugins,
  stored: readonly Readonly<{
    kind: string;
    pluginId: string;
    package: string;
    version: string;
    sha256: string;
    installedAt: number;
  }>[],
  stageId: string,
): string {
  const [newest] = stored
    .filter(({ kind, pluginId }) => kind === "stage" && pluginId === stageId)
    .toSorted((a, b) => b.installedAt - a.installedAt);
  if (!newest)
    return "which isn't installed. An admin can install it under Workspace › Plugins and restart Paws.";
  const { state, problem } = pluginState(installed, newest.package, newest.version, newest.sha256);
  if (state === "off")
    return "which is turned off, because Paws was started with PAWS_PLUGINS=off.";
  if (state === "failed") return `which didn't start: ${problem}`;
  return "which is installed but runs only after Paws restarts.";
}

export type PluginSetup = "ready" | "restart" | "missing";

/* Why: A new Paws needs a code host, a coding agent and a place to run work. Says for one kind whether a plugin runs, waits for a restart or is missing. */
export function pluginSetup(
  installed: InstalledPlugins,
  stored: readonly Readonly<{
    manifest: Pick<PluginManifest, "kind" | "package" | "version" | "sha256">;
  }>[],
  kind: "code-host" | "agent-provider" | "vm-provider",
): PluginSetup {
  const running = {
    "code-host": installed.codeHost !== undefined,
    "agent-provider": installed.agentProviders.length > 0,
    "vm-provider": installed.vmProviders.length > 0,
  };
  if (running[kind]) return "ready";
  return stored.some(
    ({ manifest }) =>
      manifest.kind === kind &&
      pluginState(installed, manifest.package, manifest.version, manifest.sha256).state ===
        "waiting_for_restart",
  )
    ? "restart"
    : "missing";
}

export function movedPluginChecks({
  inUse,
  stopped,
}: {
  inUse: readonly MovedPluginInUse[];
  stopped: readonly Readonly<{ label: string; vms: readonly string[] }>[];
}) {
  const missing = inUse.map(({ kind, label, package: name, version, source, vms }) => ({
    name: `Plugin ${label}`,
    ok: false,
    detail: `${label} no longer ships with Paws, but this Paws uses it. ${kind === "exporter" ? "The export has stopped." : "Its work waits."} An admin has to install ${name}${source === null ? " from a file" : ` ${version}`} under Workspace › Plugins, or with "paws plugin install" where Paws runs, and restart Paws.${vms ? ` These VMs still exist: ${vms.join(", ")}.` : ""}`,
  }));
  return [
    ...missing,
    ...stopped.map(({ label, vms }) => ({
      name: `${label} VMs`,
      ok: false,
      detail: `The ${label} plugin is installed but isn't running, so Paws can't wake or delete its VMs. These still exist: ${vms.join(", ")}.`,
    })),
  ];
}

/* Why: Paws doesn't try to start a plugin while they are off, so no other check tells why an installed one does nothing. */
export function pluginsOffChecks(
  { off }: Pick<InstalledPlugins, "off">,
  stored: readonly Readonly<{ manifest: Pick<PluginManifest, "label"> }>[],
) {
  if (!off || !stored.length) return [];
  const labels = [...new Set(stored.map(({ manifest }) => manifest.label))].sort().join(", ");
  return [
    {
      name: "Installed plugins",
      ok: false,
      detail: `PAWS_PLUGINS=off keeps these plugins from running: ${labels}. Their work waits. Remove that setting and restart Paws.`,
    },
  ];
}

export function installedPluginChecks(installed: InstalledPlugins) {
  return [...installed.starts].flatMap(([name, tried]) => {
    const copy = runnersUseOwnCopy(installed, name)
      ? " Runners use their own copy of this agent for now."
      : "";
    return tried.map(({ version, problem }) => ({
      name: `Plugin ${name}`,
      ok: problem === null,
      detail: `Version ${version}${problem === null ? ` is running.${copy}` : `: ${problem}`}`,
    }));
  });
}
