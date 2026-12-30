import { openSecret } from "../credentials";
import { readSecretSteps, readSettingSteps, type Db } from "../db";
import { networkSchema, addressesOf, chooseNetwork, registerNetwork } from "../network";
import type { NetworkSettings } from "../network";
import { readPluginSettingsSteps } from "../plugin-settings";
import { runSettingsOf, type NetworkPlugin, type NetworkPluginHost } from "../plugins";
import { bindingName } from "./plugin-administration";

export function createNetworkHost(store: Db, paths: { home: string; secretsDir: string }) {
  let installed: readonly NetworkPlugin[] = [];
  const definition = (id: string) => installed.find((p) => p.definition.name === id)?.definition;
  const binding = (id: string, key: string) => {
    const slot = definition(id)?.settings?.secrets?.find((s) => s.id === key);
    if (!slot) throw new Error("Unknown network credential.");
    return bindingName("", "network:" + id, key, slot.credentialKind);
  };
  const host = (id: string): NetworkPluginHost => ({
    async readSecret(key) {
      const name = binding(id, key);
      const row = await store.run((q) => readSecretSteps(q, name));
      return row?.value ? openSecret(paths.secretsDir, name, row.value) : null;
    },
    async settings() {
      const plugin = definition(id);
      if (!plugin) return {};
      const { values } = await store.run((q) =>
        readPluginSettingsSteps(q, { definition: plugin, workspaceId: null }),
      );
      return { ...runSettingsOf(plugin)?.defaults, ...values };
    },
  });
  async function activate(
    db: Db,
    plugins: readonly NetworkPlugin[],
    { enrollmentUrl, publicUrl }: { enrollmentUrl: string | null; publicUrl: string | null },
  ) {
    installed = plugins;
    const raw = await store.run((q) => readSettingSteps(q, "network.v1"));
    const saved = networkSchema.parse(raw ? JSON.parse(raw) : {});
    const choose = (settings: NetworkSettings) => chooseNetwork(settings, plugins, enrollmentUrl);
    const settings = { ...saved, network: (await choose(saved)).network };
    const plugin = plugins.find((p) => p.definition.name === settings.network);
    const active = {
      settings,
      plugin,
      choices: ["auto", "direct", ...plugins.map((p) => p.definition.name)],
      addresses: addressesOf(saved.direct, plugin),
      urls: [enrollmentUrl ?? publicUrl],
      choose,
    };
    registerNetwork(db, paths.home, active);
    registerNetwork(store, paths.home, active);
    return active;
  }
  async function revision(id: string) {
    const plugin = definition(id);
    if (!plugin) return null;
    return store.run(function* (q) {
      const { revision: savedRevision } = yield* readPluginSettingsSteps(q, {
        definition: plugin,
        workspaceId: null,
      });
      const versions = [savedRevision];
      for (const slot of plugin.settings?.secrets ?? []) {
        const row = yield* readSecretSteps(q, binding(id, slot.id));
        versions.push(row?.version ?? 0);
      }
      return versions.join(".");
    });
  }
  return { host, activate, revision };
}
