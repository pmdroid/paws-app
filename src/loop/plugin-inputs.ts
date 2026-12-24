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
      if (!enabled()) throw new PluginConfigError("Plugin settings unavailable");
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
      resolvePluginInputs(registry(), copy);
      const key = await storageKey();
      const previous = await readSetting(store, key);
      const next = { revision: expectedRevision + 1, values: copy };
      admin(role);
      if (
        parse(previous).revision !== expectedRevision ||
        !(await replaceSetting(store, key, previous, JSON.stringify(next)))
      )
        throw new PluginConfigError("Plugin settings revision conflict");
      return next;
    },
    async prepare(file?: RepositoryConfig) {
      if (!enabled()) return;
      const overrides = file && trustedPluginOverrides(file);
      if (overrides && overrides.commit !== file?.mainCommit)
        throw new PluginConfigError("Plugin settings require matching main");
      const installed = registry();
      if (!installed.list().length) {
        if (overrides) resolvePluginInputs(installed, {}, { ...overrides, source: "trusted-main" });
        return;
      }
      const settings = parse(await readSetting(store, await storageKey()));
      const inputs = resolvePluginInputs(
        installed,
        settings.values,
        overrides && { ...overrides, source: "trusted-main" },
      );
      return inputs.length ? inputs : undefined;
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
