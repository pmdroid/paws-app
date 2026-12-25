import { z } from "zod";
import type { Db } from "../db";
import { workspaceMemberSteps, workspaceMemberUsable } from "../db";
import {
  PluginInstallDenied,
  PluginPackageError,
  pluginState,
  type InstalledPlugins,
  type PluginPackages,
} from "../plugin-packages";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const PLUGIN_PACKAGES_PATH = "/api/settings/plugin-packages";

const install = z.strictObject({ package: z.string().max(214), version: z.string().max(64) });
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
  if (!workspaceMemberUsable(member) || !isWorkspaceAdmin(member.role)) return denied();
  if (request.method === "GET") {
    const plugins = await packages.list();
    return json({
      plugins: plugins.map(({ manifest, installedAt }) => ({
        package: manifest.package,
        version: manifest.version,
        id: manifest.id,
        kind: manifest.kind,
        label: manifest.label,
        needs: manifest.needs,
        installedAt,
        ...pluginState(options.installed, manifest.package, manifest.version),
      })),
    });
  }
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken)) return denied();
  if (request.method !== "POST" && request.method !== "DELETE")
    return json({ error: "Method not allowed." }, 405);
  const body = await readJson(request).catch(() => null);
  try {
    if (request.method === "POST") {
      const input = install.safeParse(body);
      if (!input.success) return json({ error: "Enter a package name and an exact version." }, 400);
      const manifest = await packages.install(actor, input.data);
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
