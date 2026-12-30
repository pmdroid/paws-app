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

/* Why: Checks that ask the code host or an issue source take seconds. The page shows the last answer and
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

const stamp = (at: number) => new Date(at).toISOString();
const slug = (name: string) =>
  name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "") || "check";

/* Why: A plugin's own check, as its settings page runs it: each fact is a row. Without settings it
 * has nothing to check yet, and says so.
 */
export function pluginHealthRows(
  owner: string,
  health: Readonly<{
    state: StoredPluginCheck["state"];
    facts: readonly Readonly<{ name: string; text: string; level?: "ok" | "warn" | "error" }>[];
  }>,
): DoctorCheck[] {
  const base = owner.slice(owner.indexOf(":") + 1);
  if (health.facts.length === 0)
    return health.state === "working"
      ? []
      : [
          {
            name: `${base}-settings`,
            label: "Settings",
            owner,
            ok: true,
            warn: true,
            detail: "not set up for this workspace yet",
            fix: "Save its settings on its page under Workspace › Plugins.",
          },
        ];
  return health.facts.slice(0, 12).map((fact) => {
    const level =
      fact.level ??
      (fact.text === "Unavailable" ? (health.state === "rejected" ? "error" : "warn") : "ok");
    return {
      name: `${base}-${slug(fact.name)}`,
      label: fact.name,
      owner,
      detail: fact.text,
      ok: level !== "error",
      ...(level === "warn" ? { warn: true } : {}),
    };
  });
}

export function telemetryRows(
  owner: string,
  input: Readonly<{
    enabled: boolean;
    error: string | null;
    signals: readonly Readonly<{ lastExportAt: number | null; failuresLastHour: number }>[];
  }>,
): DoctorCheck[] {
  const name = `${owner.slice(owner.indexOf(":") + 1)}-export`;
  if (!input.enabled)
    return [{ name, label: "Export", owner, ok: true, note: true, detail: "export is off" }];
  if (input.error !== null)
    return [
      {
        name,
        label: "Export",
        owner,
        ok: false,
        detail: input.error,
        fix: "Check the address and the header on the plugin's page under Workspace › Plugins.",
      },
    ];
  const failures = input.signals.reduce((sum, signal) => sum + signal.failuresLastHour, 0);
  const last = Math.max(0, ...input.signals.map((signal) => signal.lastExportAt ?? 0));
  if (failures > 0)
    return [
      {
        name,
        label: "Export",
        owner,
        ok: true,
        warn: true,
        detail: `${failures} ${failures === 1 ? "export" : "exports"} failed in the last hour`,
      },
    ];
  return [
    {
      name,
      label: "Export",
      owner,
      ok: true,
      detail: last > 0 ? `last export at ${stamp(last)}` : "no export yet",
    },
  ];
}

export function costExportRows(
  owner: string,
  input: Readonly<{
    enabled: boolean;
    storage: boolean;
    last: Readonly<{ status: string; error: string | null; finishedAt: number | null }> | null;
  }>,
): DoctorCheck[] {
  const name = `${owner.slice(owner.indexOf(":") + 1)}-export`;
  if (!input.enabled)
    return [{ name, label: "Export", owner, ok: true, note: true, detail: "export is off" }];
  if (!input.storage)
    return [
      {
        name,
        label: "Export",
        owner,
        ok: false,
        detail: "the export is on, but it needs S3 storage",
        fix: "Set the storage up under Workspace › Storage or with PAWS_S3_*, or turn the export off.",
      },
    ];
  if (input.last === null)
    return [{ name, label: "Export", owner, ok: true, note: true, detail: "no daily export yet" }];
  if (input.last.status === "failed")
    return [
      {
        name,
        label: "Export",
        owner,
        ok: false,
        detail: `the last daily export failed${input.last.error ? `: ${input.last.error}` : ""}`,
        fix: "Press Check connection on its page under Workspace › Plugins.",
      },
    ];
  return [
    {
      name,
      label: "Export",
      owner,
      ok: true,
      detail:
        input.last.finishedAt === null
          ? "the last daily export finished"
          : `last daily export at ${stamp(input.last.finishedAt)}`,
    },
  ];
}

/* Why: A plugin that starts work from the code host's events gets nothing while the code host
 * isn't running or no webhook has arrived.
 */
export function codeHostEventRows(
  owner: string,
  input: Readonly<{ codeHost: string | null; delivery: Readonly<{ receivedAt: number }> | null }>,
): DoctorCheck[] {
  const base = owner.slice(owner.indexOf(":") + 1);
  const row = { name: `${base}-code-host`, label: "Check results", owner };
  if (input.codeHost === null)
    return [
      {
        ...row,
        ok: false,
        detail: "no code host plugin is running, so no check results arrive",
        fix: "Install a code host plugin under Workspace › Plugins, then restart Paws.",
      },
    ];
  if (input.delivery === null)
    return [
      {
        ...row,
        ok: true,
        warn: true,
        detail: `no ${input.codeHost} webhook has arrived yet, so check results don't reach it`,
      },
    ];
  return [
    {
      ...row,
      ok: true,
      detail: `${input.codeHost} webhooks arrive; last at ${stamp(input.delivery.receivedAt)}`,
    },
  ];
}
