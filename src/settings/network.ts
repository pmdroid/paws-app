import { readTailscaleAuthKey, tailscaleAuthKeyPath } from "../config";
import { openSecret, sealSecret, removeSecret } from "../credentials";
import {
  readSecretSteps,
  replaceSecretSteps,
  readSettingSteps,
  updateSettingSteps,
  type Db,
} from "../db";
import { networkSchema, addressesOf, registerNetwork } from "../network";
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
    urls: readonly (string | null)[],
  ) {
    installed = plugins;
    if (definition("tailscale")) {
      const legacy = readTailscaleAuthKey(paths.home);
      if (legacy) {
        const name = binding("tailscale", "credential");
        const value = sealSecret(paths.secretsDir, name, legacy);
        const moved = await store.transaction(function* (q) {
          const existing = yield* readSecretSteps(q, name);
          if (existing?.value) return openSecret(paths.secretsDir, name, existing.value) === legacy;
          if ((yield* replaceSecretSteps(q, name, value, existing?.version ?? 0)) === null)
            return false;
          yield* updateSettingSteps(
            q,
            "network.v1",
            (old) => old ?? JSON.stringify({ network: "tailscale" }),
            Date.now(),
          );
          return true;
        });
        if (moved) await removeSecret(tailscaleAuthKeyPath(paths.home));
      }
    }
    const raw = await store.run((q) => readSettingSteps(q, "network.v1"));
    const saved = networkSchema.parse(raw ? JSON.parse(raw) : {});
    const plugin = plugins.find((p) => p.definition.name === saved.network);
    const settings = { ...saved, network: plugin?.definition.name ?? "direct" };
    const active = {
      settings,
      plugin,
      choices: ["direct", ...plugins.map((p) => p.definition.name)],
      addresses: addressesOf(saved.direct, plugin),
      urls,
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
