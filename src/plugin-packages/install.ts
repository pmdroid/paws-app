import { createHash } from "node:crypto";
import {
  agentsUsingProviderSteps,
  auditWorkspaceAccessSteps,
  defaultProviderKey,
  deletePluginDataSteps,
  deletePluginPackageSteps,
  deleteSettingSteps,
  deletePluginVersionSteps,
  endExtensionEventsSteps,
  forgetExtensionFailuresSteps,
  forgetPluginChangesSteps,
  dropConvertedPluginRowsSteps,
  insertPluginPackageSteps,
  lockPluginPackagesSteps,
  lockPluginRowsSteps,
  onlyWorkspaceSteps,
  openVmAllocationsSteps,
  liveInstancesSteps,
  liveIssueVmIdsSteps,
  pluginInUseSteps,
  pluginPackagesSteps,
  pluginPackageSteps,
  pluginProvidedByOtherSteps,
  pluginRowCountsSteps,
  providerServes,
  readSettingSteps,
  updateSettingSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspacePluginOffSteps,
  type Db,
  type Q,
} from "../db";
import { issueVmName } from "../issue-vm";
import { forgetTurnedOffSteps, turnOnAgainSteps } from "../plugin-guard";
import { MOVED_PLUGINS, SHIPPED_PLUGIN_IDS, type MovedPlugin } from "../plugins";
import { readPluginArchive } from "./archive";
import { createPluginClone, type PluginClone } from "./clone";
import { identityMoveOf, moveIdentitySteps } from "./identity-moves";
import {
  exactVersion,
  MAX_PLUGIN_BYTES,
  packageName,
  PluginPackageError,
  type PluginManifest,
  type PluginPackage,
} from "./manifest";
import { NPM_REGISTRY_URL, type NpmRegistry, type RegistryFetch } from "./registry";

export class PluginInstallDenied extends PluginPackageError {
  override name = "PluginInstallDenied";
}

export type PluginActor = Readonly<{ workspaceId: string; userId: string }>;
/* Why: `clone` is one of Paws' own plugins, built from the source that this Paws runs from. */
export type PluginSource = "npm" | "file" | "clone";
export type InstalledPlugin = Readonly<{
  manifest: PluginManifest;
  source: PluginSource;
  integrity: string;
  installedBy: string;
  installedAt: number;
}>;

/* Why: What an entry in paws.yaml names. */
export type NamedPlugins = Readonly<{ agent: string; provider?: string }>;

export type AgentProviderChoice = Readonly<{
  id: string;
  label: string;
  package: string;
  installed: boolean;
  /* Invariant: Null when Paws can't fetch the package itself, so only a file helps. */
  source: "npm" | "clone" | null;
}>;

/* Invariant: A plugin this Paws uses that has moved to its own package, which isn't installed yet. */
export type MovedPluginInUse = Readonly<{
  kind: MovedPlugin["kind"];
  id: string;
  label: string;
  package: string;
  version: string | null;
  /* Why: Where the Install button gets it. Null while only a file can bring it. */
  source: "npm" | "clone" | null;
  /* Why: These VMs still exist at their provider. Without its plugin, Paws can't wake or delete them. */
  vms?: readonly string[];
}>;

function* requireInstallerSteps(q: Q, { workspaceId, userId }: PluginActor) {
  const member = yield* workspaceMemberSteps(q, workspaceId, userId);
  if (!workspaceMemberUsable(member) || member.role !== "admin")
    throw new PluginInstallDenied("Only an admin can install or remove plugins.");
  if ((yield* onlyWorkspaceSteps(q)) !== workspaceId)
    throw new PluginInstallDenied(
      "This Paws has more than one workspace, so no single workspace can install or remove plugins.",
    );
}

type AutomaticKind = "language" | "model-catalog";
const removalKey = (kind: string, id: string) => `plugin-removed:${kind}:${id}`;

/* Security: A repository can request only an approved package on a single workspace. A deliberate
 * removal stays in force until an admin installs that package again. */
export function* automaticInstallBlockedSteps(q: Q, kind: AutomaticKind, id: string) {
  const workspace = yield* onlyWorkspaceSteps(q);
  return (
    !workspace ||
    (yield* workspacePluginOffSteps(q, workspace, kind + ":" + id)) ||
    (yield* readSettingSteps(q, removalKey(kind, id))) !== null
  );
}

const integrityOf = (archive: Uint8Array) =>
  `sha512-${createHash("sha512").update(archive).digest("base64")}`;

function installable(archive: Uint8Array): PluginPackage {
  const plugin = readPluginArchive(archive);
  const { kind, id } = plugin.manifest;
  // Why: Paws delivers code only through GitHub so far, and only our own package may use that ID.
  if (kind === "code-host" && !SHIPPED_PLUGIN_IDS[kind].includes(id))
    throw new PluginPackageError("Paws can only use its own GitHub plugin as a code host.");
  return plugin;
}

/* Security: A file passes every check that a download passes, except the one against npm's checksum. Its package name is what the file says, so it is stored and shown as a file even when that name is one of ours. */
function readPluginFile(file: Uint8Array) {
  if (file.byteLength > MAX_PLUGIN_BYTES)
    throw new PluginPackageError("The file is larger than 10 MB.");
  if (file[0] !== 0x1f || file[1] !== 0x8b)
    throw new PluginPackageError(
      'This isn\'t a plugin file. Make one with "paws plugin pack <folder>".',
    );
  return { ...installable(file), integrity: integrityOf(file), source: "file" as const };
}

/* Security: A version from npm never changes. Only a file or a build from the clone may be rebuilt, and npm may take their place. */
function refuseChanged(
  stored: { source: PluginSource; integrity: string } | null | undefined,
  integrity: string,
) {
  if (stored?.source === "npm" && stored.integrity !== integrity)
    throw new PluginPackageError(
      "Integrity changed: npm now lists other content for a version that is already installed.",
    );
}

function* storePluginSteps(
  q: Q,
  plugin: PluginPackage & { integrity: string; source: PluginSource },
  actor: PluginActor | null,
  now: number,
  /* Invariant: Only the command line gives the folder of the key that opens saved secrets, and only it may move a plugin to a new ID, because a running Paws still reads the rows under the old one. */
  { automatic = false, secretsDir = null as string | null } = {},
) {
  const { manifest, code, integrity, source } = plugin;
  const { package: name, version, kind, id } = manifest;
  yield* lockPluginPackagesSteps(q);
  if (actor) yield* requireInstallerSteps(q, actor);
  const prior = (yield* pluginPackagesSteps(q)).filter((row) => row.package === name);
  const same = prior.find((row) => row.version === version);
  const old = prior.at(-1);
  if (source === "npm") refuseChanged(same, integrity);
  if (same && same === old && same.source === source && same.integrity === integrity)
    return { manifest, replaced: null, unchanged: true };
  // Invariant: Startup retains one version per package. Changing identity would silently remove a connected plugin.
  const changed = prior.some((row) => row.kind !== kind || row.pluginId !== id);
  const move = changed ? identityMoveOf(manifest, prior) : null;
  if (changed && !(move && secretsDir !== null))
    throw new PluginPackageError(
      move
        ? `${manifest.label} ${version} is a new kind of plugin, so Paws can't install it while it runs. Back up the database, stop Paws and run "paws plugin install <file>" with this version's file.`
        : "Every version must provide the same plugin ID and kind. Remove the existing package before changing it.",
    );
  const other = yield* pluginProvidedByOtherSteps(q, { package: name, kind, pluginId: id });
  if (other) throw new PluginPackageError(`The package ${other} already provides "${id}".`);
  if (move && old && secretsDir !== null) {
    // Invariant: An older Paws that still runs keeps the old kind in memory and would go on judging work with it.
    if ((yield* liveInstancesSteps(q, now)).length)
      throw new PluginPackageError(
        "Paws is still running, so the old version stays installed. Stop every Paws process that uses this database and try again. After a crash, wait a minute first.",
      );
    yield* moveIdentitySteps(q, move, old.manifest as PluginManifest, secretsDir, now);
    yield* deletePluginPackageSteps(q, name);
  }
  yield* forgetTurnedOffSteps(q, name);
  // Why: A developer builds one version many times, so a new build takes the place of the one before it.
  if (same) yield* deletePluginVersionSteps(q, name, version);
  yield* dropConvertedPluginRowsSteps(q, name);
  if (!automatic && (kind === "language" || kind === "model-catalog"))
    yield* deleteSettingSteps(q, removalKey(kind, id));
  yield* insertPluginPackageSteps(q, {
    package: name,
    version,
    kind,
    pluginId: id,
    source,
    manifest,
    integrity,
    sha256: manifest.sha256,
    code,
    installedBy: actor?.userId ?? (automatic ? "Paws" : "command line"),
    // Why: Startup and pruning use installation order, even when two writes share a millisecond.
    installedAt: Math.max(now, (old?.installedAt ?? -1) + 1),
  });
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: actor?.workspaceId ?? (yield* onlyWorkspaceSteps(q)),
    userId: actor?.userId ?? null,
    action: "plugin.installed",
    subject:
      source === "npm"
        ? `${name}@${version}`
        : `${name}@${version} from ${source === "clone" ? "this Paws' own source" : "a file"}${actor ? "" : automatic ? " automatically" : " on the command line"}, SHA-256 ${manifest.sha256}${move && old ? `, in place of ${move.from} ${old.version}, SHA-256 ${old.sha256}` : ""}`,
    now,
  });
  return { manifest, replaced: same?.source ?? null, unchanged: false };
}

type NewPlugin = Parameters<typeof storePluginSteps>[1];
/* Why: The provider that an agent works through, with its plugin when that one isn't installed yet. */
type NeededProvider = Readonly<{ id: string; picked: boolean; plugin: NewPlugin | null }>;

const holds = (rows: readonly { kind: string; pluginId: string }[], kind: string, id: string) =>
  rows.some((row) => row.kind === kind && row.pluginId === id);

/* Invariant: What Paws adds by itself never replaces a version that a person installed in the meantime. */
function* storeMissingSteps(q: Q, plugin: NewPlugin, actor: PluginActor | null, now: number) {
  const { kind, id } = plugin.manifest;
  if (!holds(yield* pluginPackagesSteps(q), kind, id))
    yield* storePluginSteps(q, plugin, actor, now);
}

/* Invariant: An agent and the provider that it needs are installed together or not at all. */
function* storeWithProviderSteps(
  q: Q,
  plugin: NewPlugin,
  provider: NeededProvider | null,
  actor: PluginActor | null,
  now: number,
) {
  yield* lockPluginPackagesSteps(q);
  if (provider?.plugin) yield* storeMissingSteps(q, provider.plugin, actor, now);
  const stored = yield* storePluginSteps(q, plugin, actor, now);
  if (provider?.picked)
    yield* saveDefaultProviderSteps(q, plugin.manifest.id, provider.id, actor, now);
  return stored;
}

function* saveDefaultProviderSteps(
  q: Q,
  agent: string,
  provider: string,
  actor: PluginActor | null,
  now: number,
) {
  yield* updateSettingSteps(q, defaultProviderKey(agent), () => provider, now);
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: actor?.workspaceId ?? (yield* onlyWorkspaceSteps(q)),
    userId: actor?.userId ?? null,
    action: "agent.default_provider",
    subject: `${agent}: ${provider}`,
    now,
  });
}

/* Security: For the command line only. Whoever can open this Paws' database already stands above its admins. */
export function installPluginFile(
  store: Db,
  secretsDir: string,
  file: Uint8Array,
  now = Date.now(),
) {
  const plugin = readPluginFile(file);
  return store.transaction((q) => storePluginSteps(q, plugin, null, now, { secretsDir }));
}

async function download(request: RegistryFetch, url: string, signal: AbortSignal) {
  const response = await request(url, { redirect: "error", signal });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new PluginPackageError(`npm answered ${response.status} for the package.`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Security: Counts what arrives, because the length header can be wrong or missing.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_PLUGIN_BYTES) throw new PluginPackageError("The package is larger than 10 MB.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function sha512Of(integrity: string | null): string {
  const value = integrity?.split(/\s+/).find((entry) => /^sha512-[A-Za-z0-9+/]{86}==$/.test(entry));
  if (!value) throw new PluginPackageError("npm lists no SHA-512 checksum for this version.");
  return value;
}

function unreachable(error: unknown): never {
  if (error instanceof PluginPackageError) throw error;
  throw new PluginPackageError("Paws could not download the package from npm. Try again.", {
    cause: error,
  });
}

export function createPluginPackages(options: {
  store: Db;
  registry: NpmRegistry;
  fetch?: RegistryFetch;
  baseUrl?: string;
  timeoutMs?: number;
  now?: () => number;
  moved?: readonly MovedPlugin[];
  /* Why: VM keys are kept with the secrets, so the database can't tell whether a provider has one. */
  savedVmKeys?: () => readonly string[];
  /* Why: The exports that a workspace switched on, by plugin ID. */
  usedExporters?: () => Promise<readonly string[]>;
  /* Why: A tracker that can't start can't be disconnected either, so then its package can go. */
  running?: (name: string) => boolean;
  clone?: PluginClone;
  shutdown?: AbortSignal;
}) {
  const { store, registry, now = Date.now, timeoutMs = 60_000 } = options;
  const request = options.fetch ?? ((url, init) => fetch(url, init));
  const { moved = MOVED_PLUGINS, savedVmKeys = () => [] } = options;
  const { usedExporters = async () => [], running = () => true } = options;
  const { shutdown, clone = createPluginClone({ shutdown }) } = options;
  const base = (options.baseUrl ?? NPM_REGISTRY_URL).replace(/\/+$/, "");

  async function fetchPackage(
    name: string,
    version: string,
    integrity: string,
    signal: AbortSignal,
  ) {
    // Security: The registry's own address for the file. An address from the metadata is never followed.
    const file = `${name.slice(name.indexOf("/") + 1)}-${version}.tgz`;
    const archive = await download(request, `${base}/${name}/-/${file}`, signal);
    if (integrityOf(archive) !== integrity)
      throw new PluginPackageError("The package doesn't match the checksum that npm lists.");
    const plugin = installable(archive);
    if (plugin.manifest.package !== name || plugin.manifest.version !== version)
      throw new PluginPackageError("The plugin's manifest names another package or version.");
    return plugin;
  }

  function checkedInput(input: { package: string; version: string }) {
    if (!packageName.safeParse(input.package).success)
      throw new PluginPackageError("Enter an npm package name, such as @acme/paws-tracker.");
    if (!exactVersion.safeParse(input.version).success)
      throw new PluginPackageError("Enter an exact version, such as 1.2.0.");
    return { name: input.package, version: input.version };
  }

  async function listedIntegrity(name: string, version: string, signal: AbortSignal) {
    const found = await registry.fetchPackage(name, signal).catch(unreachable);
    const listed = found.status === "ok" ? found.versions[version] : undefined;
    if (!listed) throw new PluginPackageError(`npm has no version ${version} of ${name}.`);
    const integrity = sha512Of(listed.integrity);
    const release = moved.find((plugin) => plugin.package === name)?.release;
    if (release?.version === version && release.integrity !== integrity)
      throw new PluginPackageError(
        "The checksum on npm differs from the one that this Paws knows, so it wasn't installed.",
      );
    return integrity;
  }

  /* Invariant: npm takes over once a version is on it. Until then the source beside this Paws has the plugin. */
  async function offered(plugin: MovedPlugin) {
    const { package: name, release } = plugin;
    if (release !== null) return { version: release.version, source: "npm" as const };
    const version = await clone.version(name);
    return version === null
      ? { version: null, source: null }
      : { version, source: "clone" as const };
  }

  async function fetchFromNpm(name: string, version: string): Promise<NewPlugin> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = shutdown ? AbortSignal.any([shutdown, timeout]) : timeout;
    const integrity = await listedIntegrity(name, version, signal);
    const stored = await store.run((q) => pluginPackageSteps(q, name, version));
    refuseChanged(stored, integrity);
    // Why: The same checksum means the same file, so it isn't downloaded again.
    const plugin =
      stored?.integrity === integrity
        ? { manifest: stored.manifest as PluginManifest, code: stored.code }
        : await fetchPackage(name, version, integrity, signal).catch(unreachable);
    return { ...plugin, integrity, source: "npm" };
  }

  /* Security: Only for the fixed names of Paws' own plugins, and only from the source beside the running Paws, which is trusted as much as Paws itself. */
  async function buildFromClone(own: MovedPlugin): Promise<NewPlugin> {
    const plugin = { ...readPluginFile(await clone.pack(own.package)), source: "clone" as const };
    const { manifest } = plugin;
    if (manifest.package !== own.package || manifest.kind !== own.kind || manifest.id !== own.id)
      throw new PluginPackageError("The build gave another plugin, so it wasn't installed.");
    return plugin;
  }

  async function fetchOwn(own: MovedPlugin): Promise<NewPlugin> {
    const { version, source } = await offered(own);
    if (source === null)
      throw new PluginPackageError(
        `Paws can't get the ${own.label} plugin by itself here. Install it from a file first.`,
      );
    return source === "npm" ? fetchFromNpm(own.package, version) : buildFromClone(own);
  }

  const providersFor = (agent: string) => {
    const { usualProvider } =
      moved.find((p) => p.kind === "agent-provider" && p.id === agent) ?? {};
    return moved
      .filter((plugin) => plugin.kind === "inference-provider" && plugin.agents?.includes(agent))
      .toSorted((a, b) => Number(b.id === usualProvider) - Number(a.id === usualProvider));
  };

  /* Why: Without a choice an agent keeps the provider it had, or else gets its usual one, which comes first. */
  async function neededProvider(agent: string, chosen?: string) {
    const fitting = providersFor(agent);
    const { rows, saved } = await store.run(function* (q) {
      return {
        rows: yield* pluginPackagesSteps(q),
        saved: yield* readSettingSteps(q, defaultProviderKey(agent)),
      };
    });
    const id = chosen ?? saved ?? fitting[0]?.id;
    const provider = fitting.find((plugin) => plugin.id === id);
    const missing = provider && !holds(rows, provider.kind, provider.id) ? provider : null;
    return { provider, missing, installed: holds(rows, "agent-provider", agent) };
  }

  async function listProviders(agent: string): Promise<AgentProviderChoice[]> {
    const { rows, saved } = await store.run(function* (q) {
      return {
        rows: yield* pluginPackagesSteps(q),
        saved: yield* readSettingSteps(q, defaultProviderKey(agent)),
      };
    });
    return Promise.all(
      providersFor(agent)
        .toSorted((a, b) => Number(b.id === saved) - Number(a.id === saved))
        .map(async (plugin) => ({
          ...{ id: plugin.id, label: plugin.label, package: plugin.package },
          installed: holds(rows, plugin.kind, plugin.id),
          source: (await offered(plugin)).source,
        })),
    );
  }

  async function storeAgentOrPlugin(plugin: NewPlugin, actor: PluginActor, picked?: string) {
    const { kind, id, label } = plugin.manifest;
    let provider: NeededProvider | null = null;
    if (kind === "agent-provider") {
      const needed = await neededProvider(id, picked);
      if (picked !== undefined && !needed.provider)
        throw new PluginPackageError(`${label} can't use this provider. Pick another one.`);
      // Why: An update without a choice changes only the agent.
      if (needed.provider && (picked !== undefined || !needed.installed))
        provider = {
          id: needed.provider.id,
          picked: picked !== undefined,
          plugin: needed.missing && (await fetchOwn(needed.missing)),
        };
    }
    return store.transaction((q) => storeWithProviderSteps(q, plugin, provider, actor, now()));
  }

  return {
    async installOwn(kind: AutomaticKind, id: string): Promise<boolean> {
      shutdown?.throwIfAborted();
      const own = moved.find((plugin) => plugin.kind === kind && plugin.id === id);
      function* missing(q: Q) {
        if (yield* automaticInstallBlockedSteps(q, kind, id)) return false;
        const rows = yield* pluginPackagesSteps(q);
        if (kind === "model-catalog") return !rows.some((row) => row.kind === kind);
        return !holds(rows, kind, id);
      }
      if (!own || !(await store.run(missing))) return false;
      const plugin = await fetchOwn(own);
      if (plugin.manifest.kind !== kind || plugin.manifest.id !== id)
        throw new PluginPackageError("The offered package has another plugin ID or kind.");
      return store.transaction(function* (q) {
        yield* lockPluginPackagesSteps(q);
        if (!(yield* missing(q))) return false;
        shutdown?.throwIfAborted();
        yield* storePluginSteps(q, plugin, null, now(), { automatic: true });
        return true;
      });
    },

    /* Security: Installs only plugins from the fixed list, because a file in a repository asks for them and no admin. */
    async installNamed({ agent, provider }: NamedPlugins): Promise<void> {
      if ((await store.run(onlyWorkspaceSteps)) === null) return;
      const own = moved.find((plugin) => plugin.kind === "agent-provider" && plugin.id === agent);
      const { missing, installed } = await neededProvider(agent, provider);
      if (!own || (installed && !missing)) return;
      const plugins = [
        ...(missing ? [await fetchOwn(missing)] : []),
        ...(installed ? [] : [await fetchOwn(own)]),
      ];
      await store.transaction(function* (q) {
        yield* lockPluginPackagesSteps(q);
        for (const plugin of plugins) yield* storeMissingSteps(q, plugin, null, now());
      });
    },

    /* Why: What an admin can pick from when an agent is installed. The one that it gets without a pick comes first. */
    async providers({ kind, id }: Pick<PluginManifest, "kind" | "id">) {
      return kind === "agent-provider" ? { providers: await listProviders(id) } : {};
    },

    async setDefaultProvider(actor: PluginActor, agent: string, provider: string): Promise<void> {
      await store.transaction(function* (q) {
        yield* lockPluginPackagesSteps(q);
        yield* requireInstallerSteps(q, actor);
        if (!providerServes(q, agent, provider))
          throw new PluginPackageError("This agent can't use this provider. Pick another one.");
        yield* saveDefaultProviderSteps(q, agent, provider, actor, now());
      });
    },

    /* Why: The packages that a new build from the clone can update, by name. */
    async rebuildable(): Promise<ReadonlySet<string>> {
      const found = await Promise.all(
        moved.map(async (plugin) => [plugin.package, (await offered(plugin)).source] as const),
      );
      return new Set(found.flatMap(([name, source]) => (source === "clone" ? [name] : [])));
    },

    async mayInstall(actor: PluginActor): Promise<boolean> {
      try {
        await store.run((q) => requireInstallerSteps(q, actor));
        return true;
      } catch (error) {
        if (error instanceof PluginInstallDenied) return false;
        throw error;
      }
    },

    /* Why: Shows what a package says about itself before an admin decides. It stores nothing and never runs the plugin's code. */
    async preview(
      actor: PluginActor,
      input: { package: string; version: string },
    ): Promise<PluginManifest> {
      const { name, version } = checkedInput(input);
      await store.run((q) => requireInstallerSteps(q, actor));
      const signal = AbortSignal.timeout(timeoutMs);
      const integrity = await listedIntegrity(name, version, signal);
      return (await fetchPackage(name, version, integrity, signal).catch(unreachable)).manifest;
    },

    async previewFile(actor: PluginActor, file: Uint8Array): Promise<PluginManifest> {
      await store.run((q) => requireInstallerSteps(q, actor));
      return readPluginFile(file).manifest;
    },

    async list(): Promise<InstalledPlugin[]> {
      const rows = await store.run(pluginPackagesSteps);
      return rows.map(({ manifest, source, integrity, installedBy, installedAt }) => ({
        manifest: manifest as PluginManifest,
        source,
        integrity,
        installedBy,
        installedAt,
      }));
    },

    /* Invariant: `inUse` needs its package to go on. `available` is what a new Paws can add from the fixed list. */
    async moved(workspaceId?: string | null): Promise<{
      inUse: MovedPluginInUse[];
      available: MovedPluginInUse[];
      /* Why: These have their package, but it didn't start, so Paws can't reach their VMs. */
      stopped: { label: string; vms: readonly string[] }[];
    }> {
      const keys = savedVmKeys();
      const exporters = await usedExporters();
      const offers = new Map(
        await Promise.all(
          moved.map(async (plugin) => [plugin.package, await offered(plugin)] as const),
        ),
      );
      return store.run(function* (q) {
        const rows = yield* pluginPackagesSteps(q);
        const installed = new Set(rows.map((row) => row.package));
        const inUse: MovedPluginInUse[] = [];
        const available: MovedPluginInUse[] = [];
        const stopped: { label: string; vms: readonly string[] }[] = [];
        for (const plugin of moved) {
          const { kind, id, label, package: name } = plugin;
          const vms = kind === "vm-provider" ? yield* liveIssueVmIdsSteps(q, id, workspaceId) : [];
          const vmNames = vms.map((vm) => issueVmName(vm, id));
          if (installed.has(name) && !running(name) && vms.length)
            stopped.push({ label, vms: vmNames });
          if (installed.has(name)) continue;
          const keyed = kind === "vm-provider" && keys.includes(id);
          const exporting = kind === "exporter" && exporters.includes(id);
          const used = keyed || exporting || (yield* pluginInUseSteps(q, kind, id));
          (used ? inUse : available).push({
            kind,
            id,
            label,
            package: name,
            ...offers.get(name)!,
            ...(vms.length ? { vms: vmNames } : {}),
          });
        }
        return { inUse, available, stopped };
      });
    },

    /* Invariant: Fetches, checks and stores one exact version. It never runs the plugin's code. */
    async install(
      actor: PluginActor,
      input: { package: string; version: string; provider?: string },
    ): Promise<PluginManifest> {
      const { name, version } = checkedInput(input);
      await store.run((q) => requireInstallerSteps(q, actor));
      const plugin = await fetchFromNpm(name, version);
      return (await storeAgentOrPlugin(plugin, actor, input.provider)).manifest;
    },

    async installFile(
      actor: PluginActor,
      file: Uint8Array,
      provider?: string,
    ): Promise<PluginManifest> {
      await store.run((q) => requireInstallerSteps(q, actor));
      return (await storeAgentOrPlugin(readPluginFile(file), actor, provider)).manifest;
    },

    async installClone(actor: PluginActor, name: string, provider?: string) {
      await store.run((q) => requireInstallerSteps(q, actor));
      const own = moved.find((plugin) => plugin.package === name);
      if (own === undefined || (await offered(own)).source !== "clone")
        throw new PluginPackageError("Paws can't build this plugin from its own source here.");
      const { manifest, unchanged } = await storeAgentOrPlugin(
        await buildFromClone(own),
        actor,
        provider,
      );
      return { manifest, unchanged };
    },

    /* Why: Paws turns a plugin off that keeps it from working. A person may try the same build again. */
    async turnOnAgain(actor: PluginActor, name: string): Promise<boolean> {
      return store.transaction(function* (q) {
        yield* lockPluginPackagesSteps(q);
        yield* requireInstallerSteps(q, actor);
        return yield* turnOnAgainSteps(q, actor, name, now());
      });
    },

    /* Why: What the dialog says before a person deletes a plugin's data with it. */
    rowCounts: () => store.run(pluginRowCountsSteps),

    /* Invariant: The plugin's rows stay for a later install unless the admin asks to delete them. */
    async remove(actor: PluginActor, name: string, deleteData = false): Promise<boolean> {
      return store.transaction(function* (q) {
        yield* lockPluginPackagesSteps(q);
        yield* requireInstallerSteps(q, actor);
        const stored = yield* pluginPackagesSteps(q);
        const rows = stored.filter((row) => row.package === name);
        if (!rows.length) return false;
        // Invariant: Before the changes below, because the plugin's own writes take this lock first.
        if (deleteData) yield* lockPluginRowsSteps(q, name);
        for (const { kind, pluginId } of rows) {
          if (kind === "vm-provider") {
            const [open] = yield* openVmAllocationsSteps(q, pluginId);
            if (open)
              throw new PluginPackageError(
                `Server ${open.name} still has an open billing record. Wait for confirmed deletion before removing the plugin.`,
              );
          }
          // Why: Its connection or its accounts stay stored, and its work goes on once a package that starts is installed. A code host's connection has no other end.
          if (
            kind === "code-host" ||
            (["issue-provider", "agent-provider", "inference-provider"].includes(kind) &&
              !running(name))
          )
            continue;
          const agents =
            kind === "inference-provider"
              ? (yield* agentsUsingProviderSteps(q, pluginId))
                  .filter(({ id }) => holds(stored, "agent-provider", id))
                  .map(({ label }) => label)
              : [];
          if (agents.length)
            throw new PluginPackageError(
              `${agents.join(" and ")} ${agents.length === 1 ? "uses" : "use"} this provider. Pick another one on the agent's page first, or remove the agent.`,
            );
          if (yield* pluginInUseSteps(q, kind, pluginId))
            throw new PluginPackageError(
              kind === "issue-provider"
                ? "This plugin is still in use. Disconnect it or turn it off on its page first."
                : kind === "vm-provider"
                  ? "This plugin still has VMs. Wait until Paws has deleted them."
                  : kind === "extension"
                    ? "Open work still needs this check. Finish or cancel that work first."
                    : "This plugin still has accounts. Remove them first.",
            );
          if (kind === "extension") {
            yield* endExtensionEventsSteps(q, { plugin: pluginId }, "The plugin was removed.");
            yield* forgetExtensionFailuresSteps(q, name);
            yield* forgetPluginChangesSteps(q, `${kind}:${pluginId}`, now());
          }
        }
        for (const { kind, pluginId } of rows)
          if (kind === "language" || kind === "model-catalog")
            yield* updateSettingSteps(q, removalKey(kind, pluginId), () => "removed", now());
        yield* deletePluginPackageSteps(q, name);
        yield* forgetTurnedOffSteps(q, name);
        const gone = deleteData ? yield* deletePluginDataSteps(q, name) : null;
        yield* auditWorkspaceAccessSteps(q, {
          ...actor,
          action: "plugin.removed",
          subject:
            gone === null
              ? name
              : `${name} with ${gone} ${gone === 1 ? "row" : "rows"} of its data`,
          now: now(),
        });
        return true;
      });
    },
  };
}

export type PluginPackages = ReturnType<typeof createPluginPackages>;
