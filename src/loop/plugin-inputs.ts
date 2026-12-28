import type { Db, Q, Steps } from "../db";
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
  /* Why: Agents with a sign-in that one of their settings allows. Every run stores these settings, because such an agent can also review the work or take it over. */
  everyRun?: ReadonlySet<PluginId>;
  /* Security: Runs before an admin's values are saved, in the same transaction. It throws to refuse them. */
  saving?: (
    q: Q,
    change: { pluginId: PluginId; workspaceId: string; values: PluginValues },
  ) => Steps<void>;
  granted?: (itemId: string, pluginId: string, slot: string, kind: string) => Promise<boolean>;
};

export type SavedPluginSettings = { revision: number; values: PluginValues };

/* Why: A saved value that a VM provider no longer declares stays out of runs, so an old VM setting can't hold up work. */
function splitValues(definition: PluginDefinition, values: PluginValues) {
  const names = settingNames(runSettingsOf(definition));
  const forRuns = (key: string) => definition.kind !== "vm-provider" || names.includes(key);
  const pick = (runs: boolean) =>
    Object.fromEntries(Object.entries(values).filter(([key]) => forRuns(key) === runs));
  return { run: pick(true), rest: pick(false) };
}

export function pluginSettings(
  store: Db,
  workspace: () => Promise<string | null>,
  host?: PluginHost,
) {
  async function workspaceId() {
    const id = await workspace();
    if (!id) throw new PluginConfigError("Plugin settings require a workspace");
    return id;
  }
  const isAgent = (id: string) => id.startsWith("agent-provider:");
  const installations = host?.installations ?? [];
  function admin(role: string) {
    if (!isWorkspaceAdmin(role)) throw new PluginConfigError("Plugin settings unavailable");
  }
  /* Invariant: Only installed plugins with settings for runs. A removed plugin's values stay stored and hold nothing up. */
  async function saved(wanted: readonly PluginInstallation[], workspaceIsOptional = false) {
    const id = workspaceIsOptional ? await workspace() : await workspaceId();
    if (!id) return {};
    return store.run(function* (q) {
      const found: Record<PluginId, SavedPluginSettings> = {};
      for (const { definition } of wanted) {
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
  /* Security: Settings that don't fit are left out of the list, never replaced by a default. Placement then refuses the sign-ins that need them. */
  async function everyRunInputs(
    trusted: ReturnType<typeof trustedPluginOverrides>,
    selected: (id: string) => boolean,
  ): Promise<PluginInputs[] | undefined> {
    const kept = installations.filter(({ definition }) => {
      const id = pluginIdOf(definition);
      return host?.everyRun?.has(id) && !selected(id);
    });
    if (!kept.length) return;
    const stored = await saved(kept, true);
    return kept.flatMap((installation) => {
      const id = pluginIdOf(installation.definition);
      const only = (values: Record<string, unknown>) =>
        Object.hasOwn(values, id) ? { [id]: values[id] } : {};
      try {
        return resolvePluginInputs(
          createPluginRegistry([installation]),
          only(valuesOf(stored)),
          trusted && { ...trusted, values: only(trusted.values), source: "trusted-main" },
        );
      } catch (error) {
        if (!(error instanceof PluginConfigError)) throw error;
        return [];
      }
    });
  }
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
      return saved(installations);
    },
    async read(role: string) {
      admin(role);
      return saved(installations);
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
      const installation = installations.find(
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
      const next = await store.transaction(function* (q) {
        if (host?.saving)
          yield* host.saving(q, {
            pluginId: pluginIdOf(definition),
            workspaceId: id,
            values: copy,
          });
        return yield* savePluginSettingsSteps(q, {
          definition,
          workspaceId: id,
          now: Date.now(),
          expectedRevision,
          next(current) {
            admin(role);
            return { ...splitValues(definition, current).rest, ...copy };
          },
        });
      });
      return { revision: next.revision, values: splitValues(definition, next.values).run };
    },
    async prepare(file?: RepositoryConfig, agent?: string | null) {
      const trusted = file && trustedPluginOverrides(file);
      if (trusted && trusted.commit !== file?.mainCommit)
        throw new PluginConfigError("Plugin settings require matching main");
      // Invariant: Before selection validate explicit overrides. Only the chosen agent belongs to the run.
      const selected = (id: string) =>
        !isAgent(id) || agent === undefined || id === "agent-provider:" + agent;
      const required = (id: string) => selected(id) || Object.hasOwn(trusted?.values ?? {}, id);
      const wanted = installations.filter(({ definition }) => required(pluginIdOf(definition)));
      const installed = createPluginRegistry(wanted);
      const others = agent ? await everyRunInputs(trusted, selected) : undefined;
      if (!installed.list().length) {
        if (trusted) resolvePluginInputs(installed, {}, { ...trusted, source: "trusted-main" });
        return others;
      }
      const inputs = resolvePluginInputs(
        installed,
        valuesOf(await saved(wanted, true)),
        trusted && { ...trusted, source: "trusted-main" },
      );
      const frozen = inputs.filter(({ pluginId }) => selected(pluginId));
      return frozen.length || others ? [...frozen, ...(others ?? [])] : undefined;
    },
    async launch(
      itemId: string,
      inputs?: PluginInputs[],
      agent?: string | null,
      // Why: A turn that a runner still works on keeps its version, even when the new one can't use its settings.
      working = false,
    ) {
      if (!inputs?.length) return inputs;
      const id = "agent-provider:" + agent;
      // Why: Another agent's settings stay saved for a switch back to it, but they can't hold up this run.
      const own = inputs.filter(
        ({ pluginId }) =>
          // Why: A run never reads a tracker's settings, so a tracker without its package can't stop it.
          !pluginId.startsWith("issue-provider:") &&
          (agent === undefined || !isAgent(pluginId) || pluginId === id),
      );
      const installed = createPluginRegistry(installations);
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
