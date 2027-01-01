import {
  listWorkspaceIdsSteps,
  pluginPackagesSteps,
  workspacePluginOffSteps,
  type Db,
} from "../db";
import type { PluginPackages } from "./install";
import type { InstalledPlugins } from "./startup";

/* Why: The newest installed catalog supplies all consumers. An unavailable or disabled catalog
 * never causes a request to a different service. */
export async function activeCatalog(
  store: Db,
  installed: Pick<
    InstalledPlugins,
    "off" | "sync" | "modelCatalogs" | "agentProviders" | "inferenceProviders"
  >,
  packages: Pick<PluginPackages, "installOwn">,
) {
  if (installed.off) return;
  if (!installed.modelCatalogs?.length) {
    const used =
      installed.agentProviders.some((agent) => agent.modelsDev || agent.modelsDevModel) ||
      installed.inferenceProviders?.some((provider) => provider.catalogProvider);
    if (!used || !(await packages.installOwn("model-catalog", "models-dev"))) return;
    await installed.sync();
  }
  const source = installed.modelCatalogs?.[0];
  if (!source) return;
  const { name } = source.definition;
  const enabled = await store.run(function* (q) {
    const present = (yield* pluginPackagesSteps(q)).some(
      (row) => row.kind === "model-catalog" && row.pluginId === name,
    );
    if (!present) return false;
    // Why: Public prices are installation-wide. Do not refresh if every workspace opted out.
    for (const workspace of yield* listWorkspaceIdsSteps(q))
      if (!(yield* workspacePluginOffSteps(q, workspace, "model-catalog:" + name))) return true;
    return false;
  });
  return enabled ? source : undefined;
}
