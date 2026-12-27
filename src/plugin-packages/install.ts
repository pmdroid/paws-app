import { createHash } from "node:crypto";
import { NPM_REGISTRY_URL, type NpmRegistry, type RegistryFetch } from "../agent-catalog";
import {
  auditWorkspaceAccessSteps,
  deletePluginPackageSteps,
  deletePluginVersionSteps,
  insertPluginPackageSteps,
  lockPluginPackagesSteps,
  onlyWorkspaceSteps,
  openVmAllocationsSteps,
  liveIssueVmIdsSteps,
  pluginInUseSteps,
  pluginPackagesSteps,
  pluginPackageSteps,
  pluginProvidedByOtherSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
  type Q,
} from "../db";
import { issueVmName } from "../issue-vm";
import { BUNDLED_PLUGINS, MOVED_PLUGINS, type MovedPlugin } from "../plugins";
import { readPluginArchive } from "./archive";
import { createPluginClone, type PluginClone } from "./clone";
import {
  exactVersion,
  MAX_PLUGIN_BYTES,
  packageName,
  PluginPackageError,
  replacesBundled,
  requireStageNeeds,
  type PluginManifest,
  type PluginPackage,
} from "./manifest";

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

/* Invariant: A plugin this Paws uses that has moved to its own package, which isn't installed yet. */
export type MovedPluginInUse = Readonly<{
  kind: MovedPlugin["kind"];
  id: string;
  label: string;
  package: string;
  version: string | null;
  /* Why: Where the Install button gets it. Null while only a file can bring it. */
  source: "npm" | "clone" | null;
  /* Why: While true, the copy inside Paws still runs. When false, the plugin's work waits for the package. */
  bundled: boolean;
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

const integrityOf = (archive: Uint8Array) =>
  `sha512-${createHash("sha512").update(archive).digest("base64")}`;

function installable(archive: Uint8Array): PluginPackage {
  const plugin = readPluginArchive(archive);
  if (plugin.manifest.kind === "code-host")
    throw new PluginPackageError("Paws can't install plugins of this kind yet.");
  if (plugin.manifest.kind === "stage") requireStageNeeds(plugin.manifest.needs);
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
) {
  const { manifest, code, integrity, source } = plugin;
  const { package: name, version, kind, id } = manifest;
  yield* lockPluginPackagesSteps(q);
  if (actor) yield* requireInstallerSteps(q, actor);
  const prior = (yield* pluginPackagesSteps(q)).filter((row) => row.package === name);
  const same = prior.find((row) => row.version === version);
  if (source === "npm") refuseChanged(same, integrity);
  if (same && same === prior.at(-1) && same.source === source && same.integrity === integrity)
    return { manifest, replaced: null, unchanged: true };
  // Invariant: Startup retains one version per package. Changing identity would silently remove a connected plugin.
  if (prior.some((row) => row.kind !== kind || row.pluginId !== id))
    throw new PluginPackageError(
      "Every version must provide the same plugin ID and kind. Remove the existing package before changing it.",
    );
  const other = yield* pluginProvidedByOtherSteps(q, { package: name, kind, pluginId: id });
  if (other) throw new PluginPackageError(`The package ${other} already provides "${id}".`);
  // Why: A developer builds one version many times, so a new build takes the place of the one before it.
  if (same) yield* deletePluginVersionSteps(q, name, version);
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
    installedBy: actor?.userId ?? "command line",
    // Why: Startup and pruning use installation order, even when two writes share a millisecond.
    installedAt: Math.max(now, (prior.at(-1)?.installedAt ?? -1) + 1),
  });
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: actor?.workspaceId ?? (yield* onlyWorkspaceSteps(q)),
    userId: actor?.userId ?? null,
    action: "plugin.installed",
    subject:
      source === "npm"
        ? `${name}@${version}`
        : `${name}@${version} from ${source === "clone" ? "this Paws' own source" : "a file"}${actor ? "" : " on the command line"}, SHA-256 ${manifest.sha256}`,
    now,
  });
  return { manifest, replaced: same?.source ?? null, unchanged: false };
}

/* Security: For the command line only. Whoever can open this Paws' database already stands above its admins. */
export function installPluginFile(store: Db, file: Uint8Array, now = Date.now()) {
  const plugin = readPluginFile(file);
  return store.transaction((q) => storePluginSteps(q, plugin, null, now));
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
  bundled?: readonly Readonly<{ kind: string; id: string }>[];
  /* Why: VM keys are kept with the secrets, so the database can't tell whether a provider has one. */
  savedVmKeys?: () => readonly string[];
  /* Why: The exports that a workspace switched on, by plugin ID. */
  usedExporters?: () => Promise<readonly string[]>;
  /* Why: A tracker that can't start can't be disconnected either, so then its package can go. */
  running?: (name: string) => boolean;
  clone?: PluginClone;
  /* Why: What this Paws can't use, so it isn't offered. */
  refused?: (plugin: Readonly<{ kind: string; id: string }>) => boolean;
}) {
  const { store, registry, now = Date.now, timeoutMs = 60_000 } = options;
  const request = options.fetch ?? ((url, init) => fetch(url, init));
  const { moved = MOVED_PLUGINS, bundled = BUNDLED_PLUGINS, savedVmKeys = () => [] } = options;
  const { usedExporters = async () => [], running = () => true } = options;
  const { clone = createPluginClone(), refused = () => false } = options;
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
    const found = await registry.fetchPackage(name, null, signal).catch(unreachable);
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
    const version = refused(plugin) ? null : await clone.version(name);
    return version === null
      ? { version: null, source: null }
      : { version, source: "clone" as const };
  }

  return {
    included<Plugin extends Readonly<{ kind: string; id: string }>>(shipped: readonly Plugin[]) {
      return shipped.filter((plugin) => !refused(plugin));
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
        const installed = new Set((yield* pluginPackagesSteps(q)).map((row) => row.package));
        const inUse: MovedPluginInUse[] = [];
        const available: MovedPluginInUse[] = [];
        const stopped: { label: string; vms: readonly string[] }[] = [];
        for (const plugin of moved) {
          const { kind, id, label, package: name, release } = plugin;
          const ships = bundled.some((entry) => entry.kind === kind && entry.id === id);
          const vms = kind === "vm-provider" ? yield* liveIssueVmIdsSteps(q, id, workspaceId) : [];
          const vmNames = vms.map((vm) => issueVmName(vm, id));
          if (installed.has(name) && !ships && !running(name) && vms.length)
            stopped.push({ label, vms: vmNames });
          if (installed.has(name) || (ships && release === null)) continue;
          const keyed = kind === "vm-provider" && keys.includes(id);
          const exporting = kind === "exporter" && exporters.includes(id);
          const used = keyed || exporting || (yield* pluginInUseSteps(q, kind, id));
          if (!used && (ships || refused(plugin))) continue;
          (used ? inUse : available).push({
            kind,
            id,
            label,
            package: name,
            ...offers.get(name)!,
            bundled: ships,
            ...(vms.length ? { vms: vmNames } : {}),
          });
        }
        return { inUse, available, stopped };
      });
    },

    /* Invariant: Fetches, checks and stores one exact version. It never runs the plugin's code. */
    async install(
      actor: PluginActor,
      input: { package: string; version: string },
    ): Promise<PluginManifest> {
      const { name, version } = checkedInput(input);
      await store.run((q) => requireInstallerSteps(q, actor));
      const signal = AbortSignal.timeout(timeoutMs);
      const integrity = await listedIntegrity(name, version, signal);
      const stored = await store.run((q) => pluginPackageSteps(q, name, version));
      refuseChanged(stored, integrity);
      // Why: The same checksum means the same file, so it isn't downloaded again.
      const plugin =
        stored?.integrity === integrity
          ? { manifest: stored.manifest as PluginManifest, code: stored.code }
          : await fetchPackage(name, version, integrity, signal).catch(unreachable);
      const stores = { ...plugin, integrity, source: "npm" as const };
      return (await store.transaction((q) => storePluginSteps(q, stores, actor, now()))).manifest;
    },

    async installFile(actor: PluginActor, file: Uint8Array): Promise<PluginManifest> {
      await store.run((q) => requireInstallerSteps(q, actor));
      const plugin = readPluginFile(file);
      return (await store.transaction((q) => storePluginSteps(q, plugin, actor, now()))).manifest;
    },

    /* Security: Only for the fixed names of Paws' own plugins, and only from the source beside the running Paws, which is trusted as much as Paws itself. */
    async installClone(actor: PluginActor, name: string) {
      await store.run((q) => requireInstallerSteps(q, actor));
      const own = moved.find((plugin) => plugin.package === name);
      if (own === undefined || own.kind === "code-host" || (await offered(own)).source !== "clone")
        throw new PluginPackageError("Paws can't build this plugin from its own source here.");
      const plugin = { ...readPluginFile(await clone.pack(name)), source: "clone" as const };
      const { manifest } = plugin;
      if (manifest.package !== name || manifest.kind !== own.kind || manifest.id !== own.id)
        throw new PluginPackageError("The build gave another plugin, so it wasn't installed.");
      const { unchanged } = await store.transaction((q) =>
        storePluginSteps(q, plugin, actor, now()),
      );
      return { manifest, unchanged };
    },

    async remove(actor: PluginActor, name: string): Promise<boolean> {
      return store.transaction(function* (q) {
        yield* lockPluginPackagesSteps(q);
        yield* requireInstallerSteps(q, actor);
        const rows = (yield* pluginPackagesSteps(q)).filter((row) => row.package === name);
        if (!rows.length) return false;
        for (const { kind, pluginId } of rows) {
          if (kind === "vm-provider") {
            const [open] = yield* openVmAllocationsSteps(q, pluginId);
            if (open)
              throw new PluginPackageError(
                `Server ${open.name} still has an open billing record. Wait for confirmed deletion before removing the plugin.`,
              );
          }
          // Why: Where Paws still ships a copy, that copy takes over again, so nothing in use loses its plugin.
          const ships = bundled.some((entry) => entry.kind === kind && entry.id === pluginId);
          // Why: Its connection or its accounts stay stored, and its work goes on once a package that starts is installed.
          if ((kind === "issue-provider" || kind === "agent-provider") && !running(name)) continue;
          if (
            !(ships && replacesBundled(kind as PluginManifest["kind"], pluginId, name)) &&
            (yield* pluginInUseSteps(q, kind, pluginId))
          )
            throw new PluginPackageError(
              kind === "issue-provider"
                ? "This plugin is still connected. Disconnect it first."
                : kind === "vm-provider"
                  ? "This plugin still has VMs. Wait until Paws has deleted them."
                  : kind === "stage"
                    ? "Open work still needs this check. Finish or cancel that work first."
                    : "This plugin still has accounts. Remove them first.",
            );
        }
        yield* deletePluginPackageSteps(q, name);
        yield* auditWorkspaceAccessSteps(q, {
          ...actor,
          action: "plugin.removed",
          subject: name,
          now: now(),
        });
        return true;
      });
    },
  };
}

export type PluginPackages = ReturnType<typeof createPluginPackages>;
