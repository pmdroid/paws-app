import { readBody, send } from "../http-contract";
import { packageContracts as routes } from "./http-contracts";
import type { Db } from "../db";
import { workspaceMemberSteps, workspaceMemberUsable } from "../db";
import { localRequest, sameToken } from "../settings";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { createBodyReader } from "../webhook-body";
import { PluginInstallDenied, type PluginActor, type PluginPackages } from "./install";
import { partsOf, vmWordsOf } from "./shown";
import { MAX_PLUGIN_BYTES, PluginPackageError, type PluginManifest } from "./manifest";
import { pluginsNeedRestart, pluginState, type InstalledPlugins } from "./startup";

const readFile = createBodyReader({ slots: 2 });
const shown = (manifest: PluginManifest) => {
  const { package: name, version, id, kind, label, needs, data } = manifest;
  return {
    package: name,
    version,
    id,
    kind,
    label,
    needs,
    ...(data ? { data: data.map((of) => ({ name: of.name, version: of.version })) } : {}),
    parts: partsOf(manifest),
    words: vmWordsOf(manifest),
  };
};

async function installFromFile(request: Request, packages: PluginPackages, actor: PluginActor) {
  const op = routes.install;
  const file = await readFile(request, MAX_PLUGIN_BYTES, 60_000);
  if (file instanceof Response)
    return send(op, file.status, {
      error:
        file.status === 413
          ? "The file is larger than 10 MB."
          : "Paws could not read the file. Try again.",
    });
  const query = new URL(request.url).searchParams;
  if (query.get("preview") === "1") {
    const manifest = await packages.previewFile(actor, file);
    return send(op, 200, {
      preview: { ...shown(manifest), ...(await packages.providers(manifest)) },
    });
  }
  const provider = query.get("provider") ?? undefined;
  const { package: name, version } = await packages.installFile(actor, file, provider);
  return send(op, 200, { installed: { package: name, version } });
}

export async function handlePluginPackages(
  request: Request,
  options: {
    store: Db;
    packages: PluginPackages;
    installed: InstalledPlugins;
    languageStatus?: (workspace: string) => Promise<Record<string, string>>;
    principal: WorkspacePrincipal;
    csrfToken: string;
    trustedOrigin?: string;
  },
): Promise<Response> {
  const { packages, principal } = options;
  const actor = { workspaceId: principal.workspaceId, userId: principal.userId };
  const op =
    request.method === "GET"
      ? routes.list
      : request.method === "POST"
        ? routes.install
        : request.method === "PUT"
          ? routes.provider
          : request.method === "PATCH"
            ? routes.turnOn
            : routes.remove;
  const denied = (error = "Workspace access denied.") => send(op, 403, { error });
  if (!localRequest(request, options.trustedOrigin)) return denied();
  const member = await options.store.run((q) =>
    workspaceMemberSteps(q, actor.workspaceId, actor.userId),
  );
  if (!workspaceMemberUsable(member) || !isWorkspaceAdmin(member.role)) return denied();
  if (request.method === "GET") {
    const plugins = await packages.list();
    const languages = await options.languageStatus?.(actor.workspaceId);
    const detection = ({ kind, id }: { kind: string; id: string }) =>
      kind === "language" && languages?.[id] ? { detection: languages[id] } : {};
    const moved = await packages.moved();
    const rebuildable = await packages.rebuildable();
    const canInstall = await packages.mayInstall(actor);
    // Security: The numbers are of all workspaces, so only who may delete the rows sees them.
    const rows = canInstall ? await packages.rowCounts() : new Map<string, number>();
    const withProviders = (list: typeof moved.available) =>
      Promise.all(
        list.map(async ({ vms: _vms, ...plugin }) => ({
          ...plugin,
          ...detection(plugin),
          ...(await packages.providers(plugin)),
        })),
      );
    return send(op, 200, {
      moved: await withProviders(moved.inUse),
      available: await withProviders(moved.available),
      canInstall,
      pluginsOff: options.installed.off,
      needsRestart: pluginsNeedRestart(options.installed, plugins),
      plugins: plugins.map(({ manifest, source, installedAt, installedBy }) => ({
        ...shown(manifest),
        ...detection(manifest),
        ...(installedBy === "Paws" ? { automatic: true } : {}),
        rows: rows.get(manifest.package),
        sha256: manifest.sha256,
        source,
        rebuildable: source === "clone" && rebuildable.has(manifest.package),
        installedAt,
        ...pluginState(options.installed, manifest.package, manifest.version, manifest.sha256),
      })),
    });
  }
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken)) return denied();
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method))
    return send(op, 405, { error: "Method not allowed." });
  try {
    const answer = await change(request, packages, actor);
    if (answer instanceof Response) {
      // Why: The page that asked shows the plugins as they run after its change.
      if (answer.ok) await options.installed.sync("failed");
      return answer;
    }
    await options.installed.sync("failed");
    return send(op, 200, { removed: true, stops: removalEnds(options.installed, answer.removed) });
  } catch (error) {
    if (error instanceof PluginInstallDenied) return denied(error.message);
    if (error instanceof PluginPackageError) return send(op, 400, { error: error.message });
    throw error;
  }
}

/* Why: The page says whether a removed plugin is gone, finishes its work first or runs until a restart. */
function removalEnds({ starts, leaving }: InstalledPlugins, name: string) {
  const running = starts.get(name)?.find(({ problem }) => problem === null);
  if (!running) return "now";
  return leaving.has(`${running.kind}:${running.pluginId}`) ? "after_work" : "at_restart";
}

async function change(
  request: Request,
  packages: PluginPackages,
  actor: PluginActor,
): Promise<Response | { removed: string }> {
  if (request.method === "POST" && request.headers.get("content-type") === "application/gzip")
    return installFromFile(request, packages, actor);

  if (request.method === "PUT") {
    const input = await readBody(routes.provider, request, 128 * 1024).catch(() => null);
    if (!input) return send(routes.provider, 400, { error: "Name the agent and its provider." });
    await packages.setDefaultProvider(actor, input.agent, input.provider);
    return send(routes.provider, 200, { saved: true });
  }
  if (request.method === "POST") {
    const input = await readBody(routes.install, request, 128 * 1024).catch(() => null);
    if (!input)
      return send(routes.install, 400, { error: "Enter a package name and an exact version." });
    if ("source" in input) {
      const { package: wanted, provider } = input;
      const { manifest, unchanged } = await packages.installClone(actor, wanted, provider);
      const { package: name, version } = manifest;
      return send(routes.install, 200, { installed: { package: name, version }, unchanged });
    }
    const { preview, ...wanted } = input;
    if (preview) {
      const manifest = await packages.preview(actor, wanted);
      return send(routes.install, 200, {
        preview: { ...shown(manifest), ...(await packages.providers(manifest)) },
      });
    }
    const manifest = await packages.install(actor, wanted);
    return send(routes.install, 200, {
      installed: { package: manifest.package, version: manifest.version },
    });
  }
  if (request.method === "PATCH") {
    const input = await readBody(routes.turnOn, request, 128 * 1024).catch(() => null);
    if (!input) return send(routes.turnOn, 400, { error: "Name the package to turn on." });
    return (await packages.turnOnAgain(actor, input.package))
      ? send(routes.turnOn, 200, { turnedOn: true })
      : send(routes.turnOn, 404, { error: "Paws didn't turn this plugin off." });
  }
  const input = await readBody(routes.remove, request, 128 * 1024).catch(() => null);
  if (!input) return send(routes.remove, 400, { error: "Name the package to remove." });
  return (await packages.remove(actor, input.package, input.deleteData))
    ? { removed: input.package }
    : send(routes.remove, 404, { error: "This plugin isn't installed." });
}
