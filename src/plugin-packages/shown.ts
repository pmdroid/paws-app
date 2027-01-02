import { pluginPackagesSteps, type Q } from "../db";
import { journalCaught } from "../journal";
import {
  createPluginRegistry,
  knownVm,
  lineOutside,
  type PluginDefinition,
  type PluginSettingsDeclaration,
  type StepState,
} from "../plugins";
import type { PluginManifest } from "./manifest";
import { pluginState, type InstalledPlugins, type PluginState } from "./startup";

export type ShownPlugin = Readonly<{
  id: string;
  package: string;
  label: string;
  version: string;
  state: PluginState;
  problem: string | null;
  /* Why: An update runs only after a restart, and one that can't start leaves the version before it running. */
  runningVersion: string | null;
  /* Why: What the package declares about itself. Paws knows it without running the plugin's code. */
  definition: PluginDefinition;
  /* Why: Such a plugin stores its settings itself, so only its running code can show them. */
  ownSettings: boolean;
  /* Security: The tools that change something. They work only after an admin allowed it. */
  changingTools: readonly string[];
}>;

/* Security: What an extension may do, so an admin sees it before the install. */
export function partsOf(manifest: PluginManifest) {
  const { kind, check, tools, events, agent, data, page, needs } = manifest;
  const { request, requests, workflows } = manifest;
  if (kind !== "extension") return;
  return {
    check: check !== undefined,
    programs: (tools ?? []).map(({ name, version, httpsHosts }) => ({
      ...{ name, version },
      hosts: httpsHosts ?? [],
    })),
    events: events ?? [],
    tools: (agent?.tools ?? []).map(({ name, changes }) => ({ name, changes: changes === true })),
    skills: (agent?.skills ?? []).map(({ name }) => name),
    data: (data ?? []).map(({ name }) => name),
    page: page?.title ?? null,
    request: request === true,
    requests: requests === true,
    signals: needs.includes("signals"),
    triggers: (workflows?.triggers ?? []).map(({ title }) => title),
    steps: (workflows?.steps ?? []).map(({ title, by, outside, states = {} }) => ({
      ...{ title, by, outside: outside === true },
      states: Object.entries(states).map(([name, state]) => ({
        ...{ name, means: state.means, line: state.line, detail: state.detail ?? null },
        outside: lineOutside(state as StepState),
        facts: Object.entries(state.facts ?? {}).map(([fact, of]) => ({ name: fact, kind: of })),
        who: "who" in state ? state.who : null,
      })),
    })),
    servers: agent?.servers === true,
  };
}

/* Security: What Paws says in the words of a VM provider, so an admin sees it before the install. */
export function vmWordsOf({ words }: PluginManifest) {
  if (!words) return;
  return {
    stages: Object.values(words.stages ?? {}),
    failures: Object.values(words.failures ?? {}).map(({ line, who }) => ({
      ...{ line, who: who ?? null },
    })),
  };
}

function definitionOf(manifest: PluginManifest, ownSettings: boolean): PluginDefinition {
  const { kind, id, apiVersion, version, needs, hosts, worksWith, repositoryEvent } = manifest;
  const definition = {
    ...{ kind, name: id, apiVersion, implementationVersion: version, needs },
    ...(hosts ? { hosts } : {}),
    ...(worksWith ? { worksWith } : {}),
    ...(repositoryEvent ? { repositoryEvent } : {}),
  };
  const settings = manifest.settings as PluginSettingsDeclaration | undefined;
  if (!settings || ownSettings) return definition;
  try {
    createPluginRegistry([{ definition: { ...definition, settings } }]);
    return { ...definition, settings };
  } catch (error) {
    // Why: One package with a broken form must not take the other plugins' pages down.
    journalCaught(error, "pluginPackages.shown", null);
    return definition;
  }
}

/* Invariant: The newest build of each installed extension, also while it is stopped or being updated. */
export function* storedExtensionsSteps(q: Q) {
  const rows = (yield* pluginPackagesSteps(q)).filter(({ kind }) => kind === "extension");
  return [...new Map(rows.map((row) => [row.package, row])).values()].map((row) => {
    const manifest = row.manifest as PluginManifest;
    const definition = definitionOf(manifest, false);
    return { package: row.package, build: row.sha256, definition, events: manifest.events ?? [] };
  });
}

/* Invariant: Every installed package once, in its newest version. `removed` are the plugins that run until the next restart although their package is gone. */
export function shownPlugins(
  installed: InstalledPlugins,
  stored: readonly Readonly<{ manifest: PluginManifest; installedAt: number }>[],
): { plugins: ShownPlugin[]; removed: string[] } {
  const newest = new Map<string, PluginManifest>();
  for (const { manifest } of stored.toSorted((a, b) => a.installedAt - b.installedAt))
    newest.set(manifest.package, manifest);
  const plugins = [...newest.values()].map((manifest) => {
    const { kind, id, package: name, label, version, sha256 } = manifest;
    const ownSettings = kind === "vm-provider" && knownVm(id)?.allocationLedger === true;
    const running = installed.starts.get(name)?.find(({ problem }) => problem === null);
    return {
      id: `${kind}:${id}`,
      package: name,
      label,
      version,
      ...pluginState(installed, name, version, sha256),
      runningVersion: running?.version ?? null,
      definition: definitionOf(manifest, ownSettings),
      ownSettings,
      changingTools: (partsOf(manifest)?.tools ?? [])
        .filter(({ changes }) => changes)
        .map(({ name: tool }) => tool),
    };
  });
  const shown = new Set(plugins.map(({ id }) => id));
  const removed = [...installed.starts].flatMap(([name, tried]) =>
    newest.has(name)
      ? []
      : tried.map(({ kind, pluginId }) => `${kind}:${pluginId}`).filter((id) => !shown.has(id)),
  );
  return { plugins, removed: [...new Set(removed)] };
}
