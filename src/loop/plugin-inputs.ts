import { experimentalSettings } from "../config";
import { readSetting, replaceSetting, type Db } from "../db";
import {
  checkPluginInputs,
  createPluginRegistry,
  PluginConfigError,
  resolvePluginInputs,
  runSettingsOf,
  type PluginInputs,
  type PluginInstallation,
} from "../plugins";
import { trustedPluginOverrides, type RepositoryConfig } from "../repository-config";
import { isWorkspaceAdmin } from "../workspace";

export type PluginHost = {
  installations: readonly PluginInstallation[];
  /* Why: True when Paws started without the experimental switch. Other plugins then need a restart. */
  agentsOnly?: boolean;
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
  const enabled = () => !host?.agentsOnly && experimentalSettings(home).pluginSystem;
  const isAgent = (id: string) => id.startsWith("agent-provider:");
  /* Invariant: Installed agents work without the experimental switch. Every other plugin needs it. */
  const available = () => {
    const all = enabled();
    return (host?.installations ?? []).filter(
      ({ definition }) => all || definition.kind === "agent-provider",
    );
  };
  const registry = () => createPluginRegistry(available());
  function admin(role: string) {
    if (!isWorkspaceAdmin(role) || !enabled())
      throw new PluginConfigError("Plugin settings unavailable");
  }
  async function updatedInput(old: PluginInputs, installation: PluginInstallation) {
    const { pluginId, mainCommit, provenanceByKey } = old;
    const saved = parse(await readSetting(store, await storageKey())).values;
    // Security: The repository's values were read from its trusted main branch when the run started.
    const trusted = Object.entries(old.values).filter(
      ([key]) => provenanceByKey[key] === "trusted-main",
    );
    const [next] = resolvePluginInputs(
      createPluginRegistry([installation]),
      Object.hasOwn(saved, pluginId) ? { [pluginId]: saved[pluginId] } : {},
      mainCommit
        ? {
            commit: mainCommit,
            values: { [pluginId]: Object.fromEntries(trusted) },
            source: "trusted-main",
          }
        : undefined,
    );
    if (!next) throw new PluginConfigError("Plugin settings unavailable");
    return next;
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
        Object.entries(parse(previous).values).filter(([id]) => {
          if (!isAgent(id)) return false;
          const name = id.slice("agent-provider:".length);
          const agent = installed.resolveInstalled("agent-provider", name);
          return !agent || !runSettingsOf(agent);
        }),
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
      const all = enabled();
      const installations = available();
      if (!all && !installations.length) return;
      const trusted = file && trustedPluginOverrides(file);
      if (trusted && trusted.commit !== file?.mainCommit)
        throw new PluginConfigError("Plugin settings require matching main");
      // Invariant: Before selection validate explicit overrides. Only the chosen agent belongs to the run.
      const selected = (id: string) =>
        !isAgent(id) || agent === undefined || id === "agent-provider:" + agent;
      // Why: Without the switch only the chosen agent's settings count, so no other plugin's can refuse the work.
      const known = new Set(
        installations
          .map(({ definition }) => definition.kind + ":" + definition.name)
          .filter(selected),
      );
      const running = (values: Record<string, unknown>) =>
        all ? values : Object.fromEntries(Object.entries(values).filter(([id]) => known.has(id)));
      const overrides = trusted && { ...trusted, values: running(trusted.values) };
      const required = (id: string) =>
        selected(id) || (all && Object.hasOwn(overrides?.values ?? {}, id));
      const installed = createPluginRegistry(
        installations.filter(({ definition }) => required(definition.kind + ":" + definition.name)),
      );
      if (!installed.list().length) {
        if (overrides) resolvePluginInputs(installed, {}, { ...overrides, source: "trusted-main" });
        return;
      }
      const settings = parse(await readSetting(store, await storageKey()));
      const inputs = resolvePluginInputs(
        installed,
        Object.fromEntries(Object.entries(running(settings.values)).filter(([id]) => required(id))),
        overrides && { ...overrides, source: "trusted-main" },
      );
      const frozen = inputs.filter(({ pluginId }) => selected(pluginId));
      return frozen.length ? frozen : undefined;
    },
    async launch(
      itemId: string,
      inputs?: PluginInputs[],
      agent?: string | null,
      // Why: A turn that a runner still works on keeps its version, even when the new one can't use its settings.
      working = false,
    ) {
      if (!inputs?.length) return inputs;
      if (!enabled() && inputs.some(({ pluginId }) => !isAgent(pluginId)))
        throw new PluginConfigError("Plugin system disabled. Start a new attempt.");
      const id = "agent-provider:" + agent;
      // Why: Another agent's settings stay saved for a switch back to it, but they can't hold up this run.
      const own = inputs.filter(
        ({ pluginId }) => agent === undefined || !isAgent(pluginId) || pluginId === id,
      );
      const installed = registry();
      const definition = agent ? installed.resolveInstalled("agent-provider", agent) : undefined;
      const old = own.find(
        ({ pluginId, implementationVersion }) =>
          pluginId === id &&
          definition &&
          implementationVersion !== definition.implementationVersion,
      );
      const check = (checked: PluginInputs[]) =>
        checkPluginInputs(
          installed,
          checked,
          async (slotId, slot, kind) =>
            (await host?.granted?.(itemId, slotId, slot, kind)) ?? false,
        );
      await check(own.filter((input) => input !== old));
      if (!old || !definition || working) return inputs;
      // Why: A run can outlive an update of its agent. The next turn then starts on the new version.
      try {
        const next = await updatedInput(old, { definition });
        await check([next]);
        return inputs.map((input) => (input === old ? next : input));
      } catch (error) {
        if (!(error instanceof PluginConfigError)) throw error;
        throw new PluginConfigError(
          `The new version of the agent "${agent}" can't use its saved settings. Check them, then start a new attempt.`,
          { cause: error },
        );
      }
    },
  };
}
