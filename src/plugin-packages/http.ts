import { z } from "zod";
import type { Db } from "../db";
import { workspaceMemberSteps, workspaceMemberUsable } from "../db";
import { json, localRequest, readJson, sameToken } from "../settings";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { createBodyReader } from "../webhook-body";
import { PluginInstallDenied, type PluginActor, type PluginPackages } from "./install";
import { MAX_PLUGIN_BYTES, PluginPackageError, type PluginManifest } from "./manifest";
import { pluginsNeedRestart, pluginState, type InstalledPlugins } from "./startup";

const install = z.union([
  z.strictObject({
    package: z.string().max(214),
    source: z.literal("clone"),
    provider: z.string().max(64).optional(),
  }),
  z.strictObject({
    package: z.string().max(214),
    version: z.string().max(64),
    preview: z.literal(true).optional(),
    provider: z.string().max(64).optional(),
  }),
]);
const defaultProvider = z.strictObject({
  agent: z.string().max(64),
  provider: z.string().max(64),
});
const remove = z.strictObject({ package: z.string().max(214) });

const readFile = createBodyReader({ slots: 2 });
const shown = ({ package: name, version, id, kind, label, needs }: PluginManifest) => ({
  package: name,
  version,
  id,
  kind,
  label,
  needs,
});

async function installFromFile(request: Request, packages: PluginPackages, actor: PluginActor) {
  const file = await readFile(request, MAX_PLUGIN_BYTES, 60_000);
  if (file instanceof Response)
    return json(
      {
        error:
          file.status === 413
            ? "The file is larger than 10 MB."
            : "Paws could not read the file. Try again.",
      },
      file.status,
    );
  const query = new URL(request.url).searchParams;
  if (query.get("preview") === "1") {
    const manifest = await packages.previewFile(actor, file);
    return json({ preview: { ...shown(manifest), ...(await packages.providers(manifest)) } });
  }
  const provider = query.get("provider") ?? undefined;
  const { package: name, version } = await packages.installFile(actor, file, provider);
  return json({ installed: { package: name, version } });
}

export async function handlePluginPackages(
  request: Request,
  options: {
    store: Db;
    packages: PluginPackages;
    installed: InstalledPlugins;
    principal: WorkspacePrincipal;
    csrfToken: string;
    trustedOrigin?: string;
  },
): Promise<Response> {
  const { packages, principal } = options;
  const actor = { workspaceId: principal.workspaceId, userId: principal.userId };
  const denied = (error = "Workspace access denied.") => json({ error }, 403);
  if (!localRequest(request, options.trustedOrigin)) return denied();
  const member = await options.store.run((q) =>
    workspaceMemberSteps(q, actor.workspaceId, actor.userId),
  );
  if (!workspaceMemberUsable(member)) return denied();
  if (request.method === "GET") {
    const admin = isWorkspaceAdmin(member.role);
    const plugins = await packages.list();
    const moved = await packages.moved();
    const rebuildable = await packages.rebuildable();
    const withProviders = (list: typeof moved.available) =>
      Promise.all(
        list.map(async ({ vms: _vms, ...plugin }) => ({
          ...plugin,
          ...(await packages.providers(plugin)),
        })),
      );
    return json({
      moved: await withProviders(moved.inUse),
      available: await withProviders(moved.available),
      canInstall: admin && (await packages.mayInstall(actor)),
      pluginsOff: options.installed.off,
      needsRestart: pluginsNeedRestart(options.installed, plugins),
      plugins: plugins.map(({ manifest, source, installedAt }) => ({
        package: manifest.package,
        version: manifest.version,
        id: manifest.id,
        kind: manifest.kind,
        label: manifest.label,
        needs: manifest.needs,
        source,
        rebuildable: source === "clone" && rebuildable.has(manifest.package),
        installedAt,
        ...pluginState(options.installed, manifest.package, manifest.version, manifest.sha256),
        // Security: The reason can quote a plugin's own text, so only admins get it.
        ...(admin ? {} : { problem: null }),
      })),
    });
  }
  if (!isWorkspaceAdmin(member.role)) return denied();
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken)) return denied();
  if (!["POST", "PUT", "DELETE"].includes(request.method))
    return json({ error: "Method not allowed." }, 405);
  try {
    const answer = await change(request, packages, actor);
    if (answer instanceof Response) {
      // Why: The page that asked shows the plugins as they run after its change.
      if (answer.ok) await options.installed.sync("failed");
      return answer;
    }
    await options.installed.sync("failed");
    return json({ removed: true, stops: removalEnds(options.installed, answer.removed) });
  } catch (error) {
    if (error instanceof PluginInstallDenied) return denied(error.message);
    if (error instanceof PluginPackageError) return json({ error: error.message }, 400);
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
  const body = await readJson(request).catch(() => null);
  if (request.method === "PUT") {
    const input = defaultProvider.safeParse(body);
    if (!input.success) return json({ error: "Name the agent and its provider." }, 400);
    await packages.setDefaultProvider(actor, input.data.agent, input.data.provider);
    return json({ saved: true });
  }
  if (request.method === "POST") {
    const input = install.safeParse(body);
    if (!input.success) return json({ error: "Enter a package name and an exact version." }, 400);
    if ("source" in input.data) {
      const { package: wanted, provider } = input.data;
      const { manifest, unchanged } = await packages.installClone(actor, wanted, provider);
      const { package: name, version } = manifest;
      return json({ installed: { package: name, version }, unchanged });
    }
    const { preview, ...wanted } = input.data;
    if (preview) {
      const manifest = await packages.preview(actor, wanted);
      return json({ preview: { ...shown(manifest), ...(await packages.providers(manifest)) } });
    }
    const manifest = await packages.install(actor, wanted);
    return json({ installed: { package: manifest.package, version: manifest.version } });
  }
  const input = remove.safeParse(body);
  if (!input.success) return json({ error: "Name the package to remove." }, 400);
  return (await packages.remove(actor, input.data.package))
    ? { removed: input.data.package }
    : json({ error: "This plugin isn't installed." }, 404);
}
