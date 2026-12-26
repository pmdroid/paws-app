import { journal } from "../journal";
import { usesOldSettings } from "../plugins";
import type { InstalledPlugins } from "./startup";

/* Why: The old ways to declare settings go away with the next plugin API version. The journal names each installed plugin that has to move first. */
export function journalOldPluginSettings(installed: InstalledPlugins) {
  const plugins = [
    ...installed.issueSources,
    ...installed.agentProviders,
    ...(installed.agentPackages?.keys() ?? []),
    ...installed.vmProviders,
    ...installed.exporters,
    ...(installed.connectedApps ?? []).map(({ app }) => app),
    ...(installed.repositoryTracker ? [installed.repositoryTracker] : []),
  ];
  const old = new Map(
    plugins
      .filter(({ definition }) => usesOldSettings(definition))
      .map(({ definition }) => [`${definition.kind}:${definition.name}`, definition]),
  );
  for (const [id, { implementationVersion }] of old)
    journal(
      `plugin_old_settings plugin=${id} version=${implementationVersion} fix="declare settings instead of configuration, vm.settings and vm.secret"`,
    );
}
