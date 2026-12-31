import { pluginIdOf } from "../plugin-settings";
import type { PluginDefinition, PluginInstallation } from "../plugins";

type InstalledPackage = Readonly<{
  id: string;
  package: string;
  label: string;
  version: string;
  state: "running" | "waiting_for_restart" | "failed" | "turned_off" | "off";
  problem: string | null;
  runningVersion: string | null;
  definition: PluginDefinition;
  ownSettings: boolean;
  changingTools?: readonly string[];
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
    changingTools: (id: string) => packages.get(id)?.changingTools ?? [],
    /* Why: The newest package says what it works with, also while it waits for a restart. */
    worksWith: (id: string, running: PluginDefinition) =>
      (packages.get(id)?.definition ?? running).worksWith,
    stateOf: (id: string) => packages.get(id)?.state ?? "running",
    ownSettings: (id: string) => packages.get(id)?.ownSettings === true && !known.has(id),
    about(id: string) {
      const plugin = packages.get(id);
      if (!plugin) return {};
      const { package: name, version, state, problem, runningVersion } = plugin;
      const reason = problem ? { reason: problem } : {};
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

/* Why: The Health page already checks every running plugin, so the list shows the worst of those results. */
export function pluginHealth(checks: readonly PluginCheck[]) {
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
    const text = state === "working" ? {} : { text: detail, ...(fix === undefined ? {} : { fix }) };
    health[plugin.id] = { state, checkedAt: plugin.checkedAt, ...text };
  }
  return health;
}
