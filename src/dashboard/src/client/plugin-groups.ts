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
  extension: ["Check", "Checks"],
  "vm-provider": ["Cloud VMs", "Machines"],
  network: ["Network", "Machines"],
  "agent-tool": ["Agent tool", "Tools and secrets"],
  "secrets-provider": ["Secrets provider", "Tools and secrets"],
  "connected-app": ["Connected app", "Tools and secrets"],
  language: ["Language", "Checks"],
  "event-source": ["Event source", "Tools and secrets"],
  exporter: ["Export", "Reports"],
};

const entryOf = (kind: string) => (Object.hasOwn(kinds, kind) ? kinds[kind as Kind] : null);

/* Why: A Paws newer than this dashboard can list a kind it has no name for. "undefined" would show in its place. */
export const pluginKindLabel = (kind: string) => entryOf(kind)?.[0] ?? "Plugin";

/* Invariant: Each plugin is in exactly one group, and a group without a plugin is left out. */
export function groupPlugins<T extends { id: string; label: string }>(plugins: readonly T[]) {
  const sorted = plugins.toSorted((a, b) => a.label.localeCompare(b.label));
  return [...PLUGIN_GROUPS, "Other plugins"]
    .map((name) => ({
      name,
      plugins: sorted.filter(
        ({ id }) => (entryOf(id.split(":")[0]!)?.[1] ?? "Other plugins") === name,
      ),
    }))
    .filter((group) => group.plugins.length > 0);
}
