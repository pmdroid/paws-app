import type { AgentToolPlugin, EventSource, InferenceProvider, SecretsProvider } from "../plugins";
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
  isImageVm,
  isPreparedVm,
  isSetupVm,
  lacksOwnVmParts,
  type ImageVm,
  type PreparedVm,
} from "../issue-vm";
import { journal, journalCaught } from "../journal";
import {
  type CheckExtension,
  type Extension,
  usualAgentOf,
  createAgentProviderRegistry,
  knownVm,
  type AgentProvider,
  type CodeHostPlugin,
  type ConnectedApp,
  type LanguagePlugin,
  type AlertAdapter,
  type Exporter,
  type IssueSource,
  type ModelCatalog,
  type RepositoryTracker,
  type SetupVmPlugin,
  type StageNeed,
  type StagePlugin,
  type VmPluginHost,
  type NetworkPluginHost,
  type NetworkPlugin,
  type VmProviderPlugin,
} from "../plugins";
import {
  turnedOffPluginsSteps,
  turnOffEndedPluginSteps,
  whyTurnedOff,
  type PluginGuard,
} from "../plugin-guard";
import type { MovedPluginInUse } from "./install";
import { loadPluginPackage, type StartedPlugin } from "./load";
import {
  isOwnPackage,
  PluginPackageError,
  requireStageNeeds,
  verifyPluginPackage,
  type PluginManifest,
} from "./manifest";
import { importFindings } from "./import-findings";
import { convertRows } from "./rows";
import { within } from "./within";

const LOAD_TIMEOUT_MS = 10_000;

/* Why: A file can be rebuilt with the same version, so the checksum says which build was started. */
export type PluginStart = Readonly<{
  version: string;
  sha256: string;
  problem: string | null;
  /* Why: Paws turned this build off, because it kept Paws from working or its process kept ending. */
  turnedOff?: boolean;
  kind: string;
  pluginId: string;
  label: string;
}>;
type InstalledStage = Readonly<{
  plugin: StagePlugin<StageNeed> | CheckExtension;
  displayName: string;
  build?: string;
}>;
export type InstalledExtension = Readonly<{
  extension: Extension;
  package: string;
  label: string;
  build: string;
}>;
export type InstalledPlugins = Readonly<{
  off: boolean;
  languages?: readonly LanguagePlugin[];
  connectedApps?: readonly {
    app: ConnectedApp;
    id: string;
    package: string;
    current(): Promise<boolean>;
  }[];
  issueSources: readonly IssueSource[];
  repositoryTracker?: RepositoryTracker;
  codeHost?: CodeHostPlugin;
  agentProviders: readonly AgentProvider[];
  inferenceProviders?: readonly InferenceProvider[];
  modelCatalogs?: readonly ModelCatalog[];
  vmProviders: readonly VmProviderPlugin[];
  networks?: readonly NetworkPlugin[];
  extensions?: readonly HostedPlugin[];
  /* Invariant: The running extensions. One with a check is also among the stages. */
  ownExtensions?: readonly InstalledExtension[];
  exporters: readonly Exporter[];
  alertAdapter?: (kind: AlertAdapter["kind"]) => Promise<AlertAdapter | null>;
  stages: readonly InstalledStage[];
  starts: ReadonlyMap<string, readonly PluginStart[]>;
  /* Why: Removed plugins, as "kind:id", whose last turns still run. No new work may use them. */
  leaving: ReadonlySet<string>;
  onChange(listener: () => unknown): void;
  /* Invariant: Starts and stops plugins until the running ones match the stored ones, as far as that works without a restart. */
  sync(retry?: "failed"): Promise<boolean>;
}>;

const referencesOf = (plugin: HostedPlugin) => ("references" in plugin && plugin.references) || [];

type HostedPlugin = AgentToolPlugin | EventSource | SecretsProvider;
const MAX_ENDS = 3;
const ENDS_MS = 10 * 60_000;
type StoredRow = Omit<StoredPluginPackage, "code">;
type Running = { kind: string; pluginId: string; put: () => () => void; take: () => void };

const LIVE_KINDS: ReadonlySet<string> = new Set([
  "agent-provider",
  "inference-provider",
  "model-catalog",
  "agent-tool",
  "event-source",
  "secrets-provider",
  "exporter",
  "stage",
  "extension",
  "connected-app",
  "language",
]);

/* Why: Paws sets up its code host, issue trackers, network and VM providers once, when it starts: their
 * sign-in pages, webhook addresses, listeners and running VMs depend on them. */
export const startsLive = ({ kind }: { kind: string }) => LIVE_KINDS.has(kind);

/* Invariant: An admin approved one build of a check. When it can't start, the check waits with the reason, and no older build judges work instead. */
const onlyNewestRuns = ({ kind }: { kind: string }) => kind === "extension";

/* Invariant: Loads the newest stored version of each package. A plugin that fails never stops Paws: the version before it runs instead, if it is still stored and isn't an extension. */
export async function startInstalledPlugins(options: {
  store: Db;
  folder: string;
  off: boolean;
  vmHost?: (provider: string) => VmPluginHost;
  networkHost?: (id: string) => NetworkPluginHost;
  /* Why: GitHub Issues finds people by their GitHub sign-in, or by the account that the owner of a local Paws linked. Any other sign-in keeps it off and says so. */
  githubPeople?: boolean;
  /* Why: True when a test brings the code host itself, so GitHub Issues needs no package for it. */
  codeHost?: boolean;
  /* Why: Says whether this Paws can deliver code with the installed GitHub package. */
  runsCodeHost?: (plugin: object) => boolean;
  /* Why: A removed plugin stays loaded until the turns that use it have ended. */
  busy?: (plugin: { kind: string; pluginId: string }) => Promise<boolean>;
  timeoutMs?: number;
  /* Why: Notices when a plugin keeps Paws from working. */
  guard?: PluginGuard;
}): Promise<InstalledPlugins> {
  const { store, folder, off, timeoutMs = LOAD_TIMEOUT_MS, busy = async () => false } = options;
  const issueSources: IssueSource[] = [];
  const languages: LanguagePlugin[] = [];
  const agentProviders: AgentProvider[] = [];
  const inferenceProviders: InferenceProvider[] = [];
  const modelCatalogs: ModelCatalog[] = [];
  const vmProviders: VmProviderPlugin[] = [];
  const networks: NetworkPlugin[] = [];
  const extensions: HostedPlugin[] = [];
  const ownExtensions: InstalledExtension[] = [];
  const exporters: Exporter[] = [];
  const alerts = new Map<string, { adapter: AlertAdapter; row: StoredPluginPackage }>();
  const stages: InstalledStage[] = [];
  const starts = new Map<string, PluginStart[]>();
  const leaving = new Set<string>();
  const connectedApps: NonNullable<InstalledPlugins["connectedApps"]>[number][] = [];
  const running = new Map<string, Running>();
  const listeners: (() => unknown)[] = [];
  const ends = new Map<string, number[]>();
  let started = false;
  let untold = false;
  let last: Promise<unknown> = Promise.resolve();
  const result: { -readonly [K in keyof InstalledPlugins]: InstalledPlugins[K] } = {
    off,
    extensions,
    ownExtensions,
    connectedApps,
    languages,
    issueSources,
    agentProviders,
    inferenceProviders,
    modelCatalogs,
    vmProviders,
    networks,
    exporters,
    async alertAdapter(kind) {
      const entry = alerts.get(kind);
      if (!entry) return null;
      const { row, adapter } = entry;
      // Security: Another Paws process may have removed or replaced this build since startup.
      const tried = starts.get(row.package);
      const current = (await store.run(pluginPackagesSteps)).findLast(
        (p) =>
          p.package === row.package &&
          !tried?.some(
            (attempt) =>
              attempt.version === p.version &&
              attempt.sha256 === p.sha256 &&
              attempt.problem !== null,
          ),
      );
      return current?.sha256 === row.sha256 &&
        current.version === row.version &&
        current.kind === "exporter" &&
        current.pluginId === row.pluginId &&
        alerts.get(kind) === entry
        ? adapter
        : null;
    },
    stages,
    starts,
    leaving,
    onChange(listener) {
      listeners.push(listener);
    },
    sync(retry) {
      const next = last.then(() => sync(retry === "failed"));
      last = next.catch(() => undefined);
      return next;
    },
  };
  if (off) {
    journal("installed plugins are off: PAWS_PLUGINS=off");
    return result;
  }

  /* Why: Each end interrupts what the plugin was doing. One that ends again and again stays off until an admin acts. */
  function processEnded(build: { package: string; sha256: string }, reason: string) {
    const now = Date.now();
    const times = [...(ends.get(build.sha256) ?? []), now].filter((at) => at > now - ENDS_MS);
    ends.set(build.sha256, times);
    if (times.length < MAX_ENDS) return;
    ends.delete(build.sha256);
    const minutes = ENDS_MS / 60_000;
    store
      .transaction((q) =>
        turnOffEndedPluginSteps(q, build, { at: now, ended: { times: MAX_ENDS, minutes, reason } }),
      )
      .then(() => result.sync())
      .catch((error: unknown) => journalCaught(error, "pluginPackages.turnOff", null));
  }

  async function load(row: StoredPluginPackage): Promise<StartedPlugin> {
    const { package: name } = row;
    // Security: The stored manifest and code are checked again, also against this Paws version's rules.
    const checked = verifyPluginPackage(
      new TextEncoder().encode(JSON.stringify(row.manifest)),
      row.code,
    );
    const scratch = await mkdtemp(join(folder, "plugins-"));
    try {
      const loaded = await within(
        loadPluginPackage(checked, scratch, {
          vm: options.vmHost?.(checked.manifest.id),
          network: options.networkHost?.(checked.manifest.id),
          loadMs: timeoutMs,
          onEnd: (reason) => processEnded({ package: name, sha256: row.sha256 }, reason),
        }),
        timeoutMs,
        "The plugin took too long to start.",
      );
      const { plugin } = loaded;
      if (plugin.definition.kind === "inference-provider") {
        const { definition, signIns } = plugin as InferenceProvider;
        const agent = usualAgentOf(definition.name);
        // Security: Without its plan login, Paws would take the plan accounts for missing and let a key pay.
        if (agent && !signIns?.some((method) => method.agent === agent.id))
          throw new PluginPackageError(
            `This version has no login for ${agent.label}. Install the version that was made for this Paws.`,
          );
      }
      if (plugin.definition.kind === "agent-provider") {
        const provider = plugin as AgentProvider;
        const { name: id } = provider.definition;
        // Security: Only our own package may carry the ID of one of Paws' own agents.
        const replacement = isOwnPackage("agent-provider", id, name);
        createAgentProviderRegistry({
          builtins: replacement ? [provider] : [],
          installed: () => (replacement ? [] : [provider]),
          allowed: new Set([id]),
        });
      }
      return loaded;
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  /* Invariant: The rest of Paws holds these lists, so they change in place. The plugin installed last comes first. */
  function add<T>(list: T[], entry: T) {
    if (started) list.unshift(entry);
    else list.push(entry);
    return () => {
      const at = list.indexOf(entry);
      if (at >= 0) list.splice(at, 1);
    };
  }

  /* Invariant: A Closeout file names a check by its ID alone, so one plugin has it. */
  function addCheck(entry: InstalledStage) {
    const { name } = entry.plugin.definition;
    if (stages.some(({ plugin }) => plugin.definition.name === name))
      throw new PluginPackageError("Another installed plugin has the same ID.");
    return add(stages, entry);
  }

  function place({ plugin, retire }: StartedPlugin, row: StoredPluginPackage): () => void {
    const { package: name, version, pluginId, manifest } = row;
    const { kind } = plugin.definition;
    if (kind === "issue-provider" && plugin.definition.name === "github-issues") {
      if (!("codeHost" in plugin && plugin.codeHost === "github"))
        throw new PluginPackageError("The plugin doesn't work through GitHub's connection.");
      if (!options.codeHost && !result.codeHost)
        throw new PluginPackageError(
          "GitHub Issues needs the GitHub plugin, which isn't running. Install or update it, then restart Paws.",
        );
      if (!options.githubPeople)
        throw new PluginPackageError(
          "GitHub Issues needs sign-in with GitHub or a local Paws. Set it up, then restart Paws.",
        );
      result.repositoryTracker = plugin;
      return () => undefined;
    }
    if (kind === "issue-provider") {
      if ("codeHost" in plugin)
        throw new PluginPackageError("Only GitHub Issues can work through GitHub's connection.");
      const source = plugin as IssueSource;
      // Security: An old tracker without fixed-address verification cannot receive signed deliveries.
      if (
        source.definition.name === "linear" &&
        ([
          source.receive,
          source.sessionStart?.start,
          source.sessionStart?.target,
          source.identify?.start,
          source.identify?.callback,
        ].some((part) => typeof part !== "function") ||
          [
            source.member,
            source.testIssues,
            source.webhookReady,
            source.identify?.ready,
            source.sessionMirror,
          ].some((part) => part !== undefined && typeof part !== "function"))
      )
        throw new PluginPackageError("This Paws can't use this version of Linear.");
      return add(issueSources, source);
    }
    if (kind === "language") return add(languages, plugin as LanguagePlugin);
    if (kind === "connected-app") {
      if (connectedApps.some((entry) => entry.id === pluginId))
        throw new PluginPackageError("Another connected app already uses this route.");
      const app = plugin as ConnectedApp;
      return add(connectedApps, {
        app,
        id: pluginId,
        async current() {
          const installed = await store.run(pluginPackagesSteps);
          // Security: Reinstalling the same version must not revive a removed handler.
          if (!connectedApps.some((entry) => entry.app === app)) return false;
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
    }
    if (kind === "agent-provider") return add(agentProviders, plugin as AgentProvider);
    if (kind === "network") return add(networks, plugin as NetworkPlugin);
    if (kind === "vm-provider") {
      if (lacksOwnVmParts(plugin as VmProviderPlugin))
        throw new PluginPackageError(
          "This version lacks parts that Paws needs. Install another version.",
        );
      return add(vmProviders, plugin as VmProviderPlugin);
    }
    if (kind === "exporter") {
      const exporter = plugin as Exporter;
      const adapter = exporter.alerts;
      if (!adapter) return add(exporters, exporter);
      // Security: Only the package that owns a legacy destination may use its saved credentials.
      if (
        name !== `@pmdroid/paws-plugin-alert-${adapter.kind}` ||
        pluginId !== `alert-${adapter.kind}` ||
        alerts.has(adapter.kind)
      )
        throw new PluginPackageError("This package cannot use that alert destination.");
      alerts.set(adapter.kind, { adapter, row });
      const remove = add(exporters, exporter);
      return () => {
        alerts.delete(adapter.kind);
        remove();
      };
    }
    if (kind === "agent-tool" || kind === "event-source" || kind === "secrets-provider") {
      const extension = plugin as HostedPlugin;
      for (const address of referencesOf(extension)) {
        const reader = extensions.find((other) => referencesOf(other).includes(address));
        if (reader)
          throw new PluginPackageError(
            `Another plugin, "${reader.definition.name}", already reads secrets that start with ${address}. Remove one of the two.`,
          );
      }
      return add(extensions, extension);
    }
    if (kind === "inference-provider") return add(inferenceProviders, plugin as InferenceProvider);
    if (kind === "model-catalog") return add(modelCatalogs, plugin as ModelCatalog);
    if (kind === "stage") {
      const stage = plugin as StagePlugin<StageNeed>;
      if (stage.phase !== "verify")
        throw new PluginPackageError("Paws only runs plugins that check finished work.");
      requireStageNeeds(stage.definition.needs, pluginId);
      return addCheck({ plugin: stage, displayName: (manifest as PluginManifest).label });
    }
    if (kind === "extension") {
      const extension = plugin as Extension;
      const { label } = manifest as PluginManifest;
      // Invariant: Data, pages and tools stand under the ID, so one running extension has it.
      if (ownExtensions.some((other) => other.extension.definition.name === pluginId))
        throw new PluginPackageError("Another installed plugin has the same ID.");
      const takeCheck =
        extension.check &&
        addCheck({
          plugin: extension as CheckExtension,
          displayName: label,
          build: row.sha256,
        });
      const take = add(ownExtensions, { extension, package: name, label, build: row.sha256 });
      return () => {
        takeCheck?.();
        take();
        retire();
      };
    }
    if (kind === "code-host") {
      if (!options.runsCodeHost?.(plugin))
        throw new PluginPackageError("This Paws can't use this version of GitHub.");
      result.codeHost = plugin as CodeHostPlugin;
      return () => undefined;
    }
    throw new PluginPackageError("Paws can't run plugins of this kind yet.");
  }

  async function start({ package: name, version, pluginId, ...listed }: StoredRow) {
    const about = { kind: listed.kind, pluginId, label: labelOf(listed.manifest, name) };
    let { sha256 } = listed;
    let loaded: StartedPlugin | undefined;
    const alone = onlyNewestRuns(listed);
    const record = (problem: string | null, turnedOff = false) => {
      const kept = alone || (problem === null && started) ? [] : (starts.get(name) ?? []);
      starts.set(name, [
        ...kept,
        { version, sha256, problem, ...(turnedOff ? { turnedOff } : {}), ...about },
      ]);
    };
    try {
      const row = await store.run((q) => pluginPackageSteps(q, name, version));
      if (!row) throw new PluginPackageError("The plugin was removed.");
      // Why: Another process may have stored a new build of this version since the list was read.
      sha256 = row.sha256;
      const stopped = (await store.run(turnedOffPluginsSteps)).get(name);
      if (stopped?.sha256 === sha256) return record(whyTurnedOff(stopped), true);
      const build = { package: name, sha256 };
      // Why: A plugin in its own process can't keep Paws from working, so the guard must not suspect it.
      const guard = row.kind === "extension" ? undefined : options.guard;
      const began = guard?.starting(build);
      try {
        loaded = await load(row);
      } finally {
        began?.();
      }
      const plugin = guard?.watch(loaded.plugin, build) ?? loaded.plugin;
      const next: StartedPlugin = { ...loaded, plugin };
      if (plugin.definition.kind === "extension") {
        const data = (plugin as Extension).data ?? [];
        await convertRows(store, row, data, timeoutMs);
        await importFindings(store, row, data);
      }
      const before = running.get(name);
      before?.take();
      try {
        const put = () => place(next, row);
        running.set(name, { kind: listed.kind, pluginId, put, take: put() });
      } catch (error) {
        // Why: The version that ran until now goes on when the new one can't take its place.
        if (before && !alone) running.set(name, { ...before, take: before.put() });
        throw error;
      }
      record(null);
      journal(`plugin started: ${name}@${version}`);
      await store.run((q) => deleteOlderPluginPackagesSteps(q, name, row.installedAt));
    } catch (error) {
      journalCaught(error, "pluginPackages.start", null);
      loaded?.retire();
      if (alone) {
        running.get(name)?.take();
        running.delete(name);
      }
      record(error instanceof PluginPackageError ? error.message : "The plugin failed to start.");
    }
  }

  /* Invariant: The rest of Paws hears of every change, also when a step after it fails or it isn't listening yet. */
  async function sync(retryFailed: boolean): Promise<boolean> {
    if (off) return false;
    try {
      const changed = await startAndStop(retryFailed);
      untold ||= changed;
      return changed;
    } finally {
      if (untold && listeners.length) {
        untold = false;
        for (const listener of listeners)
          try {
            await listener();
          } catch (error) {
            untold = true;
            journalCaught(error, "pluginPackages.onChange", null);
          }
      }
    }
  }

  async function startAndStop(retryFailed: boolean): Promise<boolean> {
    // Why: The list is in installation order, so the newest version of a package wins.
    const stored = new Map(
      (await store.run(pluginPackagesSteps)).map((row) => [row.package, row] as const),
    );
    const turnedOff = await store.run(turnedOffPluginsSteps);
    let changed = false;
    let removed = false;
    // Why: An admin turned it on again, here or in another process.
    for (const [name, tried] of starts) {
      const kept = tried.filter(
        (entry) => !entry.turnedOff || turnedOff.get(name)?.sha256 === entry.sha256,
      );
      if (kept.length === tried.length) continue;
      starts.set(name, kept);
      changed = true;
    }
    // Why: Paws turned this build off, here or in another process, so it doesn't go on.
    for (const [name, entry] of running) {
      const build = starts.get(name)?.find(({ problem }) => problem === null)?.sha256;
      if (!startsLive(entry) || !build || turnedOff.get(name)?.sha256 !== build) continue;
      untold = true;
      entry.take();
      running.delete(name);
      starts.delete(name);
      journal(`plugin stopped: ${name}`);
    }
    if (retryFailed)
      for (const [name, tried] of starts)
        if (tried.every(startsLive))
          starts.set(
            name,
            tried.filter(({ problem }) => problem === null),
          );
    for (const [name, entry] of running) {
      const id = `${entry.kind}:${entry.pluginId}`;
      if (stored.has(name)) changed = leaving.delete(id) || changed;
      else if (startsLive(entry)) {
        if (await busy(entry)) {
          if (!leaving.has(id)) changed = untold = true;
          leaving.add(id);
          continue;
        }
        untold = true;
        entry.take();
        leaving.delete(id);
        running.delete(name);
        starts.delete(name);
        changed = removed = true;
        journal(`plugin stopped: ${name}`);
      }
    }
    for (const [name, tried] of starts) {
      if (!tried.some(startsLive) || running.has(name)) continue;
      // Why: One that failed may start once another is gone.
      if (removed || !stored.has(name)) starts.delete(name);
    }
    for (const row of stored.values()) {
      if (!startsLive(row)) continue;
      const tried = starts.get(row.package) ?? [];
      if (tried.some((entry) => entry.version === row.version && entry.sha256 === row.sha256))
        continue;
      // Invariant: A plugin that is being removed keeps its ID until its last turns have ended.
      if (leaving.has(`${row.kind}:${row.pluginId}`)) continue;
      untold = true;
      await start(row);
      changed = true;
    }
    return changed;
  }

  const stored = await store.run(pluginPackagesSteps);
  // Invariant: The code host starts first, so GitHub Issues finds it whichever was installed first.
  // Security: Paws' own secrets plugins start before others, so no other one takes over the addresses they read.
  const ownSecrets = ({ kind, pluginId, package: name }: StoredRow) =>
    kind === "secrets-provider" && isOwnPackage(kind, pluginId, name);
  const rows = stored.toSorted(
    (a, b) =>
      Number(b.kind === "code-host") - Number(a.kind === "code-host") ||
      Number(ownSecrets(b)) - Number(ownSecrets(a)) ||
      b.installedAt - a.installedAt,
  );
  for (const row of rows) {
    if (running.has(row.package)) continue;
    if (starts.has(row.package) && onlyNewestRuns(row)) continue;
    await start(row);
  }
  started = true;
  return result;
}

/* Why: Paws drives its own providers itself, so they aren't among the other ones. */
export function takeInstalledVms<T extends Pick<InstalledPlugins, "vmProviders">>(
  installed: T,
): T & {
  imageVms: readonly ImageVm[];
  preparedVms: readonly PreparedVm[];
  setupVms: readonly SetupVmPlugin[];
} {
  return {
    ...installed,
    imageVms: installed.vmProviders.filter(isImageVm),
    preparedVms: installed.vmProviders.filter(isPreparedVm),
    setupVms: installed.vmProviders.filter(isSetupVm),
    vmProviders: installed.vmProviders.filter(({ definition }) => !knownVm(definition.name)),
  };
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

export type PluginState = "running" | "waiting_for_restart" | "failed" | "turned_off" | "off";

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
  const { problem, turnedOff } = start;
  return { state: problem === null ? "running" : turnedOff ? "turned_off" : "failed", problem };
}

/* Why: Some kinds start and stop only when Paws restarts. */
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
      ([name, tried]) =>
        !packages.has(name) && tried.some((entry) => entry.problem === null && !startsLive(entry)),
    )
  );
}

const CHECK_KINDS: ReadonlySet<string> = new Set(["stage", "extension"]);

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
    .filter(({ kind, pluginId }) => CHECK_KINDS.has(kind) && pluginId === stageId)
    .toSorted((a, b) => b.installedAt - a.installedAt);
  if (!newest) return "which isn't installed. An admin can install it under Workspace › Plugins.";
  const { state, problem } = pluginState(installed, newest.package, newest.version, newest.sha256);
  if (state === "off")
    return "which is turned off, because Paws was started with PAWS_PLUGINS=off.";
  if (state === "failed") return `which didn't start: ${problem}`;
  if (state === "turned_off") return `which is off: ${problem}`;
  return "which is installed and starts in a moment.";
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
    detail: `${label} isn't installed, but this Paws uses it. ${kind === "exporter" ? "The export has stopped." : "Its work waits."} An admin has to install ${name}${source === null ? " from a file" : ` ${version}`} under Workspace › Plugins, or with "paws plugin install" where Paws runs${LIVE_KINDS.has(kind) ? "" : ", and restart Paws"}.${vms ? ` These VMs still exist: ${vms.join(", ")}.` : ""}`,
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

function labelOf(manifest: unknown, name: string): string {
  const label = (manifest as Partial<PluginManifest> | null)?.label;
  return typeof label === "string" && label.trim() !== "" ? label : name;
}
