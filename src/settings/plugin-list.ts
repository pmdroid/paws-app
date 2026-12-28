import { pluginIdOf } from "../plugin-settings";
import type { PluginDefinition, PluginInstallation } from "../plugins";

type InstalledPackage = Readonly<{
  id: string;
  package: string;
  label: string;
  version: string;
  state: "running" | "waiting_for_restart" | "failed" | "off";
  problem: string | null;
  runningVersion: string | null;
  definition: PluginDefinition;
  ownSettings: boolean;
}>;
export type InstalledPackages = Readonly<{
  plugins: readonly InstalledPackage[];
  removed: readonly string[];
}>;

/* Why: `installations` holds the running plugins that Paws starts with settings. The page also lists the others, such as trackers, exports and plugins that don't run. */
export function pluginList(
  installations: readonly PluginInstallation[],
  own: readonly Readonly<{ definition: PluginDefinition }>[],
  { plugins, removed }: InstalledPackages,
) {
  const known = new Set<string>(
    [...installations, ...own].map((entry) => pluginIdOf(entry.definition)),
  );
  const stopped = plugins.flatMap(({ id, definition }) => (known.has(id) ? [] : [{ definition }]));
  const packages = new Map(plugins.map((plugin) => [plugin.id, plugin]));
  const gone = new Set(removed);
  return {
    stopped,
    gone: (id: string) => gone.has(id),
    labelOf: (id: string) => packages.get(id)?.label,
    packageOf: (id: string) => packages.get(id)?.package ?? null,
    ownSettings: (id: string) => packages.get(id)?.ownSettings === true && !known.has(id),
    about(id: string, admin: boolean) {
      const plugin = packages.get(id);
      if (!plugin) return {};
      const { package: name, version, state, problem, runningVersion } = plugin;
      // Security: The reason can quote a plugin's own text, so only admins get it.
      const reason = admin && problem ? { reason: problem } : {};
      return { package: name, version, state, runningVersion, ...reason };
    },
  };
}

export type PluginCheck = Readonly<{
  ok: boolean;
  warn?: boolean;
  detail: string;
  fix?: string;
  plugin?: Readonly<{ id: string; checkedAt: number | null }>;
}>;
export type PluginHealth = "working" | "attention" | "failing";

/* Why: The Health page already checks every running plugin, so the list shows the worst of those results. Members get the word without the details. */
export function pluginHealth(checks: readonly PluginCheck[], admin: boolean) {
  const health: Record<
    string,
    { state: PluginHealth; checkedAt: number | null; text?: string; fix?: string }
  > = {};
  const rank = { working: 0, attention: 1, failing: 2 };
  for (const { ok, warn, detail, fix, plugin } of checks) {
    if (!plugin) continue;
    const state = !ok ? "failing" : warn ? "attention" : "working";
    const known = health[plugin.id];
    if (known && rank[known.state] >= rank[state]) continue;
    const text =
      admin && state !== "working" ? { text: detail, ...(fix === undefined ? {} : { fix }) } : {};
    health[plugin.id] = { state, checkedAt: plugin.checkedAt, ...text };
  }
  return health;
}
