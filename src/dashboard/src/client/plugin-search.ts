import { useEffect, useState } from "react";
import { journalCaught } from "../journal";
import { pluginSettingsRequest } from "./plugin-requests";
import { workspaceReader } from "./workspace-identity";

type Described = {
  id: string;
  label: string;
  package?: string;
  schema?: false | { properties?: Record<string, { title?: string; description?: string }> };
  fields?: { id: string; label?: string; help?: string }[];
  secrets?: { label: string; help?: string }[];
  bindings?: { label: string; help?: string }[];
};
export type PluginMatch = { id: string; label: string; section: string | null };

let known: { reader: string; plugins: readonly Described[] } | null = null;

/* Why: The menu and the overview search what the plugins say about themselves, so a new plugin is found without a change here. */
export async function loadPlugins(): Promise<readonly Described[]> {
  const reader = workspaceReader();
  try {
    const { entries } = await pluginSettingsRequest(location.href, "GET");
    if (reader === workspaceReader()) known = { reader, plugins: entries ?? [] };
  } catch (error) {
    journalCaught(error, "plugin-search.load", null);
  }
  return knownPlugins();
}

const knownPlugins = () => (known?.reader === workspaceReader() ? known.plugins : []);

function sectionsOf({ schema, fields = [], secrets = [], bindings = [] }: Described) {
  const properties = Object.entries((schema && schema.properties) || {});
  return [
    ...properties.map(([key, { title, description }]) => {
      const field = fields.find(({ id }) => id === key);
      const label = field?.label ?? title ?? key;
      return { label, texts: [label, field?.help ?? description ?? ""] };
    }),
    ...[...secrets, ...bindings].map(({ label, help = "" }) => ({ label, texts: [label, help] })),
  ];
}

export function searchPlugins(query: string, plugins = knownPlugins()): PluginMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const has = (text: string) => text.toLowerCase().includes(needle);
  return plugins.flatMap((plugin): PluginMatch[] => {
    const { id, label } = plugin;
    if (has(label) || has(plugin.package ?? "")) return [{ id, label, section: null }];
    const found = sectionsOf(plugin).find(({ texts }) => texts.some(has));
    return found ? [{ id, label, section: found.label }] : [];
  });
}

/* Why: The plugins are read again whenever a search starts, so one that was just installed is found. */
export function usePluginMatches(query: string): PluginMatch[] {
  const [plugins, setPlugins] = useState(knownPlugins);
  const searching = query.trim() !== "";
  useEffect(() => {
    if (!searching) return;
    let active = true;
    void loadPlugins().then((next) => active && setPlugins(next));
    return () => {
      active = false;
    };
  }, [searching]);
  return searchPlugins(query, plugins);
}
