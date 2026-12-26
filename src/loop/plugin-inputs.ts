import { experimentalSettings } from "../config";
import type { Db } from "../db";
import {
  pluginIdOf,
  pluginSettingsRowSteps,
  readPluginSettingsSteps,
  savePluginSettingsSteps,
  type PluginValues,
} from "../plugin-settings";
import {
  checkPluginInputs,
  createPluginRegistry,
  PluginConfigError,
  pluginSettingsOf,
  resolvePluginInputs,
  runSettingsOf,
  settingNames,
  type PluginDefinition,
  type PluginId,
  type PluginInputs,
  type PluginInstallation,
  pluginInputOutdated,
} from "../plugins";
import { trustedPluginOverrides, type RepositoryConfig } from "../repository-config";
import { isWorkspaceAdmin } from "../workspace";

export type PluginHost = {
  installations: readonly PluginInstallation[];
  /* Why: True when Paws started without the experimental switch. Other plugins then need a restart. */
  agentsOnly?: boolean;
  granted?: (itemId: string, pluginId: string, slot: string, kind: string) => Promise<boolean>;
};

export type SavedPluginSettings = { revision: number; values: PluginValues };

/* Why: One row holds all of a plugin's settings. What it declares only for its VMs isn't part of a run. Neither is a VM provider's value that it no longer declares, so an old VM setting can't hold up work. */
function splitValues(definition: PluginDefinition, values: PluginValues) {
  const all = settingNames(pluginSettingsOf(definition));
  const own = settingNames(runSettingsOf(definition));
  const forRuns = (key: string) =>
    own.includes(key) || (definition.kind !== "vm-provider" && !all.includes(key));
  const pick = (runs: boolean) =>
    Object.fromEntries(Object.entries(values).filter(([key]) => forRuns(key) === runs));
  return { run: pick(true), rest: pick(false) };
}

export function pluginSettings(
  store: Db,
  home: string,
  workspace: () => Promise<string | null>,
  host?: PluginHost,
) {
  async function workspaceId() {
    const id = await workspace();
    if (!id) throw new PluginConfigError("Plugin settings require a workspace");
    return id;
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
  /* Invariant: Only installed plugins with settings for runs. A removed plugin's values stay stored and hold nothing up. */
  async function saved(installations: readonly PluginInstallation[]) {
    const id = await workspaceId();
    return store.run(function* (q) {
      const found: Record<PluginId, SavedPluginSettings> = {};
      for (const { definition } of installations) {
        if (!runSettingsOf(definition)) continue;
        const target = { definition, workspaceId: id };
        const { revision, values } = yield* readPluginSettingsSteps(q, target);
        found[pluginIdOf(definition)] = { revision, values: splitValues(definition, values).run };
      }
      return found;
    });
  }
  const valuesOf = (settings: Record<string, SavedPluginSettings>) =>
    Object.fromEntries(
      Object.entries(settings).flatMap(([id, { values }]) =>
        Object.keys(values).length ? [[id, values]] : [],
      ),
    );
  async function updatedInput(old: PluginInputs, installation: PluginInstallation) {
    const { pluginId, mainCommit, provenanceByKey } = old;
    // Security: The repository's values were read from its trusted main branch when the run started.
    const trusted = Object.entries(old.values).filter(
      ([key]) => provenanceByKey[key] === "trusted-main",
    );
    const [next] = resolvePluginInputs(
      createPluginRegistry([installation]),
      valuesOf(await saved([installation])),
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
    /* Why: Each plugin's settings have a revision of their own, so admins can save two plugins at once. */
    async current() {
      return saved(available());
    },
    async read(role: string) {
      admin(role);
      return saved(available());
    },
    async stored(pluginId: PluginId) {
      const id = await workspaceId();
      return (await store.run((q) => pluginSettingsRowSteps(q, pluginId, id))).values;
    },
    async update(
      role: string,
      pluginId: string,
      expectedRevision: number,
      values: Record<string, unknown>,
    ) {
      admin(role);
      const installation = available().find(
        ({ definition }) => pluginIdOf(definition) === pluginId && runSettingsOf(definition),
      );
      if (!installation) throw new PluginConfigError("Unknown plugin namespace");
      if (!values || Object.getPrototypeOf(values) !== Object.prototype)
        throw new PluginConfigError("Invalid plugin settings");
      const { definition } = installation;
      const copy = structuredClone(values) as PluginValues;
      const only = createPluginRegistry([installation]);
      resolvePluginInputs(only, { [pluginId]: copy }, undefined, "settings");
      const id = await workspaceId();
      const next = await store.transaction((q) =>
        savePluginSettingsSteps(q, {
          definition,
          workspaceId: id,
          now: Date.now(),
          expectedRevision,
          next(current) {
            admin(role);
            return { ...splitValues(definition, current).rest, ...copy };
          },
        }),
      );
      return { revision: next.revision, values: splitValues(definition, next.values).run };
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
      const known = new Set<string>(
        installations.map(({ definition }) => pluginIdOf(definition)).filter(selected),
      );
      const running = (values: Record<string, unknown>) =>
        all ? values : Object.fromEntries(Object.entries(values).filter(([id]) => known.has(id)));
      const overrides = trusted && { ...trusted, values: running(trusted.values) };
      const required = (id: string) =>
        selected(id) || (all && Object.hasOwn(overrides?.values ?? {}, id));
      const wanted = installations.filter(({ definition }) => required(pluginIdOf(definition)));
      const installed = createPluginRegistry(wanted);
      if (!installed.list().length) {
        if (overrides) resolvePluginInputs(installed, {}, { ...overrides, source: "trusted-main" });
        return;
      }
      const inputs = resolvePluginInputs(
        installed,
        valuesOf(await saved(wanted)),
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
        ({ pluginId }) =>
          // Why: A run never reads a tracker's settings, so a tracker without its package can't stop it.
          !pluginId.startsWith("issue-provider:") &&
          (agent === undefined || !isAgent(pluginId) || pluginId === id),
      );
      const installed = registry();
      const definition = agent ? installed.resolveInstalled("agent-provider", agent) : undefined;
      const old = own.find(
        (input) => input.pluginId === id && definition && pluginInputOutdated(installed, input),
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
