import type { DoctorCheck } from "./doctor";

export type InstalledPlugin = {
  package: string;
  kind: string;
  pluginId: string;
  label: string;
  version: string;
  problem: string | null;
};

export type StoredPluginCheck = {
  name: string;
  state: "working" | "limited" | "rejected" | "unreachable";
  message: string;
  facts: readonly { name: string; text: string; level: "ok" | "warn" | "error" }[];
  checkedAt: number;
};

export const PLUGIN_CHECK_CACHE_MS = 300_000;

const pluginIdOf = ({ kind, pluginId }: Pick<InstalledPlugin, "kind" | "pluginId">) =>
  `${kind}:${pluginId}`;

/* Why: A package can be stored in several versions. The one that runs counts; without one, the
 * last version Paws tried says why nothing runs.
 */
export function runningPlugins(
  starts: ReadonlyMap<
    string,
    readonly Readonly<{
      kind: string;
      pluginId: string;
      label: string;
      version: string;
      problem: string | null;
    }>[]
  >,
): InstalledPlugin[] {
  return [...starts].flatMap(([name, tried]) => {
    const start = tried.find(({ problem }) => problem === null) ?? tried.at(-1);
    if (!start) return [];
    const { kind, pluginId, label, version, problem } = start;
    return [{ package: name, kind, pluginId, label, version, problem }];
  });
}

function ownerOf(row: DoctorCheck, plugins: readonly InstalledPlugin[]): InstalledPlugin | null {
  if (row.owner !== undefined)
    return (
      plugins.find((plugin) => pluginIdOf(plugin) === row.owner) ??
      plugins.find((plugin) => plugin.kind === row.owner && plugin.problem === null) ??
      plugins.find((plugin) => plugin.kind === row.owner) ??
      null
    );
  const name = row.name.toLowerCase();
  const named = plugins.filter(({ pluginId }) => {
    const id = pluginId.toLowerCase();
    return name === id || name.startsWith(`${id}-`) || name.startsWith(`${id} `);
  });
  return named.toSorted((a, b) => b.pluginId.length - a.pluginId.length)[0] ?? null;
}

/* Invariant: Each installed plugin gets its own rows, and a plugin that isn't installed or is off
 * for the workspace gets none. A row that names a plugin that isn't installed is dropped when it
 * says so (owner or owned), and stays Paws' own when only its name could match.
 */
export function groupPluginChecks(input: {
  rows: readonly DoctorCheck[];
  plugins: readonly InstalledPlugin[];
  off?: ReadonlySet<string>;
  checkedAt?: ReadonlyMap<string, number>;
}): DoctorCheck[] {
  const off = input.off ?? new Set<string>();
  const shown = input.plugins
    .filter((plugin) => !off.has(pluginIdOf(plugin)))
    .toSorted((a, b) => a.label.localeCompare(b.label) || a.package.localeCompare(b.package));
  const core: DoctorCheck[] = [];
  const owned = new Map<InstalledPlugin, DoctorCheck[]>();
  for (const row of input.rows) {
    const owner = ownerOf(row, input.plugins);
    if (owner === null) {
      if (row.owner === undefined && !row.owned) core.push(row);
      continue;
    }
    owned.set(owner, [...(owned.get(owner) ?? []), row]);
  }
  const sections = shown.flatMap((plugin) => {
    const id = pluginIdOf(plugin);
    const checkedAt = input.checkedAt?.get(id) ?? input.checkedAt?.get(plugin.kind) ?? null;
    const section = { id, label: plugin.label, version: plugin.version, checkedAt };
    const start = { name: `plugin:${id}`, label: "Plugin" };
    // Why: A plugin that didn't start runs no checks, so its other rows would only repeat that.
    if (plugin.problem !== null)
      return [
        {
          ...start,
          ok: false,
          detail: `Version ${plugin.version}: ${plugin.problem}`,
          plugin: section,
        },
      ];
    const rows = owned.get(plugin) ?? [];
    if (rows.length === 0)
      return [
        {
          ...start,
          ok: true,
          detail: `Version ${plugin.version} is running.`,
          plugin: section,
        },
      ];
    return rows.map(({ owner: _owner, owned: _owned, ...row }) => ({ ...row, plugin: section }));
  });
  return [...core.map(({ owner: _owner, owned: _owned, ...row }) => row), ...sections];
}

/* Why: VM providers and networks keep their last setup check. Each fact is a row, so the person
 * sees which part works and which part needs them.
 */
export function storedPluginCheckRows(stored: readonly StoredPluginCheck[]): DoctorCheck[] {
  return stored.flatMap(({ name, state, message, facts }) => {
    const owner = name.includes(":") ? name : `vm-provider:${name}`;
    const base = owner.slice(owner.indexOf(":") + 1);
    const summary: DoctorCheck = {
      name: `${base}-check`,
      label: "Setup check",
      owner,
      ...checkState(state, message),
    };
    const rows = facts.slice(0, 12).map((fact): DoctorCheck => ({
      name: `${base}-${fact.name}`,
      label: sentence(fact.name),
      owner,
      detail: fact.text,
      ok: fact.level !== "error",
      ...(fact.level === "warn" ? { warn: true } : {}),
    }));
    return [summary, ...rows];
  });
}

function checkState(state: StoredPluginCheck["state"], message: string) {
  switch (state) {
    case "working":
      return { ok: true, detail: message };
    case "limited":
    case "unreachable":
      return { ok: true, warn: true, detail: message };
    case "rejected":
      return { ok: false, detail: message };
  }
}

function sentence(name: string): string {
  const text = name.replaceAll(/[_-]+/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function checkStoredAt(stored: readonly StoredPluginCheck[]): Map<string, number> {
  return new Map(
    stored.map(({ name, checkedAt }) => [
      name.includes(":") ? name : `vm-provider:${name}`,
      checkedAt,
    ]),
  );
}

/* Why: Checks that ask GitHub or an issue source take seconds. The page shows the last answer and
 * asks again only when it is old or the person presses Check again.
 */
export function createPluginCheckCache(options: { ttlMs?: number; now?: () => number } = {}) {
  const ttlMs = options.ttlMs ?? PLUGIN_CHECK_CACHE_MS;
  const now = options.now ?? Date.now;
  const kept = new Map<string, { at: number; value: Promise<unknown> }>();
  return {
    async read<T>(
      key: string,
      fresh: boolean,
      run: () => Promise<T>,
    ): Promise<{ value: T; at: number }> {
      const hit = kept.get(key);
      if (!fresh && hit && now() - hit.at < ttlMs)
        return { value: (await hit.value) as T, at: hit.at };
      const at = now();
      const value = run();
      kept.set(key, { at, value });
      value.catch(() => {
        if (kept.get(key)?.value === value) kept.delete(key);
      });
      return { value: await value, at };
    },
    forget(): void {
      kept.clear();
    },
  };
}

export type PluginCheckCache = ReturnType<typeof createPluginCheckCache>;
