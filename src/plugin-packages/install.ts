import { createHash } from "node:crypto";
import { NPM_REGISTRY_URL, type NpmRegistry, type RegistryFetch } from "../agent-catalog";
import {
  auditWorkspaceAccessSteps,
  deletePluginPackageSteps,
  insertPluginPackageSteps,
  lockPluginPackagesSteps,
  onlyWorkspaceSteps,
  openVmAllocationsSteps,
  pluginInUseSteps,
  pluginPackagesSteps,
  pluginPackageSteps,
  pluginProvidedByOtherSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
  type Q,
} from "../db";
import { BUNDLED_PLUGINS, MOVED_PLUGINS, type MovedPlugin } from "../plugins";
import { unpackPluginArchive } from "./archive";
import {
  exactVersion,
  MAX_PLUGIN_BYTES,
  packageName,
  parsePluginManifest,
  PLUGIN_MANIFEST,
  PluginPackageError,
  replacesBundled,
  requireStageNeeds,
  verifyPluginPackage,
  type PluginManifest,
} from "./manifest";

export class PluginInstallDenied extends PluginPackageError {
  override name = "PluginInstallDenied";
}

export type PluginActor = Readonly<{ workspaceId: string; userId: string }>;
export type InstalledPlugin = Readonly<{
  manifest: PluginManifest;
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
  /* Why: While true, the copy inside Paws still runs. When false, the plugin's work waits for the package. */
  bundled: boolean;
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
}) {
  const { store, registry, now = Date.now, timeoutMs = 60_000 } = options;
  const request = options.fetch ?? ((url, init) => fetch(url, init));
  const { moved = MOVED_PLUGINS, bundled = BUNDLED_PLUGINS, savedVmKeys = () => [] } = options;
  const { usedExporters = async () => [] } = options;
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
    if (`sha512-${createHash("sha512").update(archive).digest("base64")}` !== integrity)
      throw new PluginPackageError("The package doesn't match the checksum that npm lists.");
    const files = unpackPluginArchive(archive);
    const manifestBytes = files.get(PLUGIN_MANIFEST);
    if (!manifestBytes) throw new PluginPackageError("This package isn't a Paws plugin.");
    const { entry } = parsePluginManifest(manifestBytes);
    const code = files.get(entry);
    if (!code) throw new PluginPackageError(`The package has no ${entry}.`);
    const plugin = verifyPluginPackage(manifestBytes, code);
    if (plugin.manifest.package !== name || plugin.manifest.version !== version)
      throw new PluginPackageError("The plugin's manifest names another package or version.");
    if (plugin.manifest.kind === "code-host")
      throw new PluginPackageError("Paws can't install plugins of this kind yet.");
    if (plugin.manifest.kind === "stage") requireStageNeeds(plugin.manifest.needs);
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

  return {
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

    async list(): Promise<InstalledPlugin[]> {
      const rows = await store.run(pluginPackagesSteps);
      return rows.map(({ manifest, integrity, installedBy, installedAt }) => ({
        manifest: manifest as PluginManifest,
        integrity,
        installedBy,
        installedAt,
      }));
    },

    /* Invariant: `inUse` needs its package to go on. `available` is what a new Paws can add from the fixed list. */
    async moved(): Promise<{ inUse: MovedPluginInUse[]; available: MovedPluginInUse[] }> {
      const keys = savedVmKeys();
      const exporters = await usedExporters();
      return store.run(function* (q) {
        const installed = new Set((yield* pluginPackagesSteps(q)).map((row) => row.package));
        const inUse: MovedPluginInUse[] = [];
        const available: MovedPluginInUse[] = [];
        for (const { kind, id, label, package: name, release } of moved) {
          const ships = bundled.some((entry) => entry.kind === kind && entry.id === id);
          if (installed.has(name) || (ships && release === null)) continue;
          const keyed = kind === "vm-provider" && keys.includes(id);
          const exporting = kind === "exporter" && exporters.includes(id);
          const used = keyed || exporting || (yield* pluginInUseSteps(q, kind, id));
          if (!used && (ships || release === null)) continue;
          (used ? inUse : available).push({
            kind,
            id,
            label,
            package: name,
            version: release?.version ?? null,
            bundled: ships,
          });
        }
        return { inUse, available };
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
      const same = (stored: { integrity: string; manifest: unknown }) => {
        if (stored.integrity !== integrity)
          throw new PluginPackageError(
            "Integrity changed: npm now lists other content for a version that is already installed.",
          );
        return stored.manifest as PluginManifest;
      };
      const stored = await store.run((q) => pluginPackageSteps(q, name, version));
      if (stored) return same(stored);
      const { manifest, code } = await fetchPackage(name, version, integrity, signal).catch(
        unreachable,
      );
      return store.transaction(function* (q) {
        yield* lockPluginPackagesSteps(q);
        yield* requireInstallerSteps(q, actor);
        const winner = yield* pluginPackageSteps(q, name, version);
        if (winner) return same(winner);
        // Invariant: Startup retains one version per package. Changing identity would silently remove a connected plugin.
        const prior = (yield* pluginPackagesSteps(q)).filter((row) => row.package === name);
        if (prior.some((row) => row.kind !== manifest.kind || row.pluginId !== manifest.id))
          throw new PluginPackageError(
            "Every version must provide the same plugin ID and kind. Remove the existing package before changing it.",
          );
        const other = yield* pluginProvidedByOtherSteps(q, {
          package: name,
          kind: manifest.kind,
          pluginId: manifest.id,
        });
        if (other)
          throw new PluginPackageError(`The package ${other} already provides "${manifest.id}".`);
        yield* insertPluginPackageSteps(q, {
          package: name,
          version,
          kind: manifest.kind,
          pluginId: manifest.id,
          manifest,
          integrity,
          sha256: manifest.sha256,
          code,
          installedBy: actor.userId,
          // Why: Startup and pruning use installation order, even when two writes share a millisecond.
          installedAt: Math.max(now(), (prior.at(-1)?.installedAt ?? -1) + 1),
        });
        yield* auditWorkspaceAccessSteps(q, {
          ...actor,
          action: "plugin.installed",
          subject: `${name}@${version}`,
          now: now(),
        });
        return manifest;
      });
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
          // Why: The bundled copy takes over again, so nothing in use loses its plugin.
          if (
            !replacesBundled(kind as PluginManifest["kind"], pluginId, name) &&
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
