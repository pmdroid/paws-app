import { z } from "zod";
import type { Db } from "../db";
import { workingRunnerVersionsSteps, workspaceMemberSteps, workspaceMemberUsable } from "../db";
import { runnerInstallsAgentPackages } from "../runner-protocol";
import { json, localRequest, readJson, sameToken } from "../settings";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { BUNDLED_PLUGINS } from "../plugins";
import { PluginInstallDenied, type PluginPackages } from "./install";
import { PluginPackageError } from "./manifest";
import { bundledCopy, pluginState, type InstalledPlugins } from "./startup";

const install = z.strictObject({
  package: z.string().max(214),
  version: z.string().max(64),
  preview: z.literal(true).optional(),
});
const remove = z.strictObject({ package: z.string().max(214) });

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
    const runners = moved.inUse.some(({ kind }) => kind === "agent-provider")
      ? await options.store.run((q) => workingRunnerVersionsSteps(q, actor.workspaceId))
      : [];
    return json({
      moved: moved.inUse,
      outdatedRunners: runners
        .filter(({ version }) => version !== null && !runnerInstallsAgentPackages(version))
        .map(({ name }) => name),
      available: moved.available,
      canInstall: admin && (await packages.mayInstall(actor)),
      bundled: BUNDLED_PLUGINS.filter(
        ({ kind, id }) =>
          !plugins.some(({ manifest }) => manifest.kind === kind && manifest.id === id),
      ).map((plugin) => ({
        ...plugin,
        version:
          (plugin.kind === "agent-provider" && options.installed.bundledAgents?.get(plugin.id)) ||
          null,
      })),
      plugins: plugins.map(({ manifest, installedAt }) => ({
        package: manifest.package,
        version: manifest.version,
        id: manifest.id,
        kind: manifest.kind,
        label: manifest.label,
        needs: manifest.needs,
        installedAt,
        ...pluginState(options.installed, manifest.package, manifest.version),
        bundledCopy: bundledCopy(options.installed, manifest.package),
        // Security: The reason can quote a plugin's own text, so only admins get it.
        ...(admin ? {} : { problem: null }),
      })),
    });
  }
  if (!isWorkspaceAdmin(member.role)) return denied();
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken)) return denied();
  if (request.method !== "POST" && request.method !== "DELETE")
    return json({ error: "Method not allowed." }, 405);
  const body = await readJson(request).catch(() => null);
  try {
    if (request.method === "POST") {
      const input = install.safeParse(body);
      if (!input.success) return json({ error: "Enter a package name and an exact version." }, 400);
      const { preview, ...wanted } = input.data;
      if (preview) {
        const {
          package: name,
          version,
          id,
          kind,
          label,
          needs,
        } = await packages.preview(actor, wanted);
        return json({ preview: { package: name, version, id, kind, label, needs } });
      }
      const manifest = await packages.install(actor, wanted);
      return json({ installed: { package: manifest.package, version: manifest.version } });
    }
    const input = remove.safeParse(body);
    if (!input.success) return json({ error: "Name the package to remove." }, 400);
    return (await packages.remove(actor, input.data.package))
      ? json({ removed: true })
      : json({ error: "This plugin isn't installed." }, 404);
  } catch (error) {
    if (error instanceof PluginInstallDenied) return denied(error.message);
    if (error instanceof PluginPackageError) return json({ error: error.message }, 400);
    throw error;
  }
}
