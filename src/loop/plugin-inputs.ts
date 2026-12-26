import { experimentalSettings } from "../config";
import { readSetting, replaceSetting, type Db } from "../db";
import {
  checkPluginInputs,
  createPluginRegistry,
  PluginConfigError,
  resolvePluginInputs,
  type PluginInputs,
  type PluginInstallation,
} from "../plugins";
import { trustedPluginOverrides, type RepositoryConfig } from "../repository-config";
import { isWorkspaceAdmin } from "../workspace";

export type PluginHost = {
  installations: readonly PluginInstallation[];
  granted?: (itemId: string, pluginId: string, slot: string, kind: string) => Promise<boolean>;
};

type Settings = { revision: number; values: Record<string, unknown> };

function parse(raw: string | null): Settings {
  return raw === null ? { revision: 0, values: {} } : JSON.parse(raw);
}

export function pluginSettings(
  store: Db,
  home: string,
  workspace: () => Promise<string | null>,
  host?: PluginHost,
) {
  async function storageKey() {
    const id = await workspace();
    if (!id) throw new PluginConfigError("Plugin settings require a workspace");
    return "plugin-configuration.v1:" + id;
  }
  const enabled = () => experimentalSettings(home).pluginSystem;
  const registry = () => createPluginRegistry(host?.installations ?? []);
  function admin(role: string) {
    if (!isWorkspaceAdmin(role) || !enabled())
      throw new PluginConfigError("Plugin settings unavailable");
  }
  return {
    async current() {
      return parse(await readSetting(store, await storageKey()));
    },
    async read(role: string) {
      admin(role);
      return parse(await readSetting(store, await storageKey()));
    },
    async update(role: string, expectedRevision: number, values: Settings["values"]) {
      admin(role);
      if (!values || Object.getPrototypeOf(values) !== Object.prototype)
        throw new PluginConfigError("Invalid plugin settings");
      const copy = structuredClone(values);
      const installed = registry();
      resolvePluginInputs(installed, copy, undefined, "settings");
      const key = await storageKey();
      const previous = await readSetting(store, key);
      // Invariant: A save cannot erase or edit a removed agent's configuration.
      const kept = Object.fromEntries(
        Object.entries(parse(previous).values).filter(
          ([id]) =>
            id.startsWith("agent-provider:") &&
            !installed.resolveInstalled("agent-provider", id.slice("agent-provider:".length))
              ?.configuration,
        ),
      );
      const next = { revision: expectedRevision + 1, values: { ...kept, ...copy } };
      admin(role);
      if (
        parse(previous).revision !== expectedRevision ||
        !(await replaceSetting(store, key, previous, JSON.stringify(next)))
      )
        throw new PluginConfigError("Plugin settings revision conflict");
      return { revision: next.revision, values: copy };
    },
    async prepare(file?: RepositoryConfig, agent?: string | null) {
      if (!enabled()) return;
      const overrides = file && trustedPluginOverrides(file);
      if (overrides && overrides.commit !== file?.mainCommit)
        throw new PluginConfigError("Plugin settings require matching main");
      // Invariant: Before selection validate explicit overrides. Only the chosen agent belongs to the run.
      const selected = (id: string) =>
        !id.startsWith("agent-provider:") ||
        agent === undefined ||
        id === "agent-provider:" + agent;
      const required = (id: string) => selected(id) || Object.hasOwn(overrides?.values ?? {}, id);
      const installed = createPluginRegistry(
        (host?.installations ?? []).filter(({ definition }) =>
          required(definition.kind + ":" + definition.name),
        ),
      );
      if (!installed.list().length) {
        if (overrides) resolvePluginInputs(installed, {}, { ...overrides, source: "trusted-main" });
        return;
      }
      const settings = parse(await readSetting(store, await storageKey()));
      const inputs = resolvePluginInputs(
        installed,
        Object.fromEntries(Object.entries(settings.values).filter(([id]) => required(id))),
        overrides && { ...overrides, source: "trusted-main" },
      );
      const frozen = inputs.filter(({ pluginId }) => selected(pluginId));
      return frozen.length ? frozen : undefined;
    },
    async launch(itemId: string, inputs?: PluginInputs[]) {
      if (!inputs?.length) return;
      if (!enabled()) throw new PluginConfigError("Plugin system disabled. Start a new attempt.");
      await checkPluginInputs(
        registry(),
        inputs,
        async (id, slot, kind) => (await host?.granted?.(itemId, id, slot, kind)) ?? false,
      );
    },
  };
}
