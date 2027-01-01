import type { PluginDefinition } from "../../../plugins";

type Kind = PluginDefinition["kind"];

export const PLUGIN_GROUPS = [
  "Trackers and code",
  "Agents and models",
  "Checks",
  "Machines",
  "Tools and secrets",
  "Reports",
] as const;

/* Invariant: Typed over every plugin kind, so a new kind without a group fails the type check. */
const kinds: Record<Kind, readonly [label: string, group: (typeof PLUGIN_GROUPS)[number]]> = {
  "issue-provider": ["Tracker", "Trackers and code"],
  "code-host": ["Code host", "Trackers and code"],
  "agent-provider": ["Coding agent", "Agents and models"],
  "inference-provider": ["Inference provider", "Agents and models"],
  "model-catalog": ["Model catalog", "Agents and models"],
  stage: ["Check", "Checks"],
  "vm-provider": ["Cloud VMs", "Machines"],
  network: ["Network", "Machines"],
  "agent-tool": ["Agent tool", "Tools and secrets"],
  "secrets-provider": ["Secrets provider", "Tools and secrets"],
  "connected-app": ["Connected app", "Tools and secrets"],
  extension: ["Extension", "Tools and secrets"],
  language: ["Language", "Checks"],
  exporter: ["Export", "Reports"],
};

/* Why: An extension can do many things. One that checks work stands with the other checks. */
const entryOf = (kind: string, check = false) =>
  Object.hasOwn(kinds, kind) ? kinds[check ? "stage" : (kind as Kind)] : null;

/* Why: A Paws newer than this dashboard can list a kind it has no name for. "undefined" would show in its place. */
export const pluginKindLabel = (kind: string, check?: boolean) =>
  entryOf(kind, check)?.[0] ?? "Plugin";

/* Invariant: Each plugin is in exactly one group, and a group without a plugin is left out. */
export function groupPlugins<T extends { id: string; label: string; check?: boolean }>(
  plugins: readonly T[],
) {
  const sorted = plugins.toSorted((a, b) => a.label.localeCompare(b.label));
  return [...PLUGIN_GROUPS, "Other plugins"]
    .map((name) => ({
      name,
      plugins: sorted.filter(
        ({ id, check }) => (entryOf(id.split(":")[0]!, check)?.[1] ?? "Other plugins") === name,
      ),
    }))
    .filter((group) => group.plugins.length > 0);
}
