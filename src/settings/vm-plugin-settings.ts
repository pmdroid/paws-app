import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { vmProviderTokenPath } from "../config";
import { secretFileExists } from "../credentials";
import type { Db } from "../db";
import {
  pluginIdOf,
  readPluginSettingsSteps,
  savePluginSettingsSteps,
  type PluginValues,
} from "../plugin-settings";
import {
  createPluginRegistry,
  PluginConfigError,
  pluginSettingsOf,
  resolvePluginInputs,
  runSettingsOf,
  settingNames,
  setupSettingsOf,
  vmSettingValues,
  type JsonValue,
  type PluginDefinition,
  type PluginSecretSlot,
  type PluginSettingsDeclaration,
  type VmProviderPlugin,
} from "../plugins";

export type VmFormPlugin = Pick<VmProviderPlugin, "definition" | "setup">;

export type VmPluginForm = {
  definition: PluginDefinition;
  // Why: A plugin that keeps its own settings checks its key together with them, so one form takes both.
  secrets: readonly PluginSecretSlot[];
  canEdit(): boolean;
  // Invariant: `fits` is false when Paws would leave out one of these values, or misses a required one, when it makes a VM.
  read(workspaceId: string): Promise<{ revision: number; values: PluginValues; fits: boolean }>;
  save(input: {
    workspaceId: string;
    expectedRevision: number;
    values: Record<string, unknown>;
    secrets: Readonly<Record<string, string>>;
  }): Promise<{ revision: number }>;
};

function pick(values: PluginValues, names: readonly string[]) {
  return Object.fromEntries(Object.entries(values).filter(([key]) => names.includes(key)));
}

function vmFit(definition: PluginDefinition, saved: PluginValues, oldPatterns?: boolean) {
  const { values, complete } = vmSettingValues(definition, saved, oldPatterns);
  // Why: An older plugin's settings for runs have their own schema, which is checked with them.
  const forRuns = settingNames(definition.settings ? null : runSettingsOf(definition));
  const wrong = Object.keys(saved).find(
    (key) => !forRuns.includes(key) && !isDeepStrictEqual(values[key], saved[key]),
  );
  const missing = (required: readonly string[]) =>
    required.find((key) => !Object.hasOwn(values, key) && !forRuns.includes(key));
  return { wrong, complete, missing };
}

/* Invariant: Returns what to save, without empty fields, or refuses it with words for the admin. */
function checked(
  definition: PluginDefinition,
  settings: PluginSettingsDeclaration,
  input: Record<string, unknown>,
  oldPatterns = definition.settings === undefined,
): PluginValues {
  const names = settingNames(settings);
  const label = (key: string) => settings.fields?.find(({ id }) => id === key)?.label ?? key;
  // Why: Pasted text often ends in a space, which a pattern would refuse without a visible reason.
  const given = Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key,
      typeof value === "string" ? value.trim() : structuredClone(value as JsonValue),
    ]),
  );
  if (!Object.keys(given).every((key) => names.includes(key)))
    throw new PluginConfigError("This plugin has no such setting. Reload and try again.");
  const next = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== ""));
  const { wrong, complete, missing: missingOf } = vmFit(definition, next, oldPatterns);
  if (wrong !== undefined) throw new PluginConfigError(`Check "${label(wrong)}" and try again.`);
  if (!complete) {
    const missing = missingOf((settings.schema.required ?? []) as readonly string[]);
    throw new PluginConfigError(
      missing === undefined
        ? "Check the plugin settings and try again."
        : `Enter "${label(missing)}" and try again.`,
    );
  }
  const run = runSettingsOf(definition);
  if (run)
    resolvePluginInputs(
      createPluginRegistry([{ definition }]),
      { [pluginIdOf(definition)]: pick(next, settingNames(run)) },
      undefined,
      "settings",
    );
  return next;
}

function setupForm(home: string, plugin: Required<VmFormPlugin>): VmPluginForm {
  const { setup } = plugin;
  const settings = setupSettingsOf(plugin);
  const definition: PluginDefinition = { ...plugin.definition, settings };
  const { name } = definition;
  // Why: The plugin stores its settings in its own format, so what the form showed stands for its revision.
  const revisionOf = (values: unknown) =>
    Number.parseInt(
      createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 12),
      16,
    );
  const canEdit = () => !(setup.firstKeyOnly && secretFileExists(vmProviderTokenPath(home, name)));
  return {
    definition,
    secrets: settings.secrets ?? [],
    canEdit,
    async read() {
      const shown = await setup.values();
      const names = settingNames(settings);
      const values = Object.fromEntries(
        Object.entries(shown).flatMap(([key, value]) =>
          value === null || value === "" || !names.includes(key) ? [] : [[key, value]],
        ),
      );
      return { revision: revisionOf(shown), values, fits: true };
    },
    async save({ expectedRevision, values, secrets }) {
      if (!canEdit())
        throw new PluginConfigError("The operator of this Paws manages these settings.");
      const shown = await setup.values();
      if (revisionOf(shown) !== expectedRevision)
        throw new PluginConfigError("Plugin settings revision conflict");
      const next = checked(definition, settings, values, plugin.definition.settings === undefined);
      const properties = settings.schema.properties as Readonly<Record<string, { type?: string }>>;
      const all = settingNames(settings).map((key) => [
        key,
        next[key] ?? (properties[key]!.type === "boolean" ? false : ""),
      ]);
      const refused = await setup.save({ ...Object.fromEntries(all), ...secrets }, shown);
      if (refused !== null) throw new PluginConfigError(refused);
      return { revision: revisionOf(await setup.values()) };
    },
  };
}

/* Why: One form for a VM provider, whether Paws or the plugin stores its settings. */
export function vmPluginForm(store: Db, home: string, plugin: VmFormPlugin): VmPluginForm {
  const { definition, setup } = plugin;
  if (setup) return setupForm(home, { definition, setup });
  const settings = pluginSettingsOf(definition);
  const names = settingNames(settings);
  return {
    definition,
    secrets: [],
    canEdit: () => true,
    async read(workspaceId) {
      const { revision, values } = await store.run((q) =>
        readPluginSettingsSteps(q, { definition, workspaceId }),
      );
      const shown = pick(values, names);
      const { wrong, complete } = vmFit(definition, shown);
      return { revision, values: shown, fits: wrong === undefined && complete };
    },
    async save({ workspaceId, expectedRevision, values }) {
      if (!settings) throw new PluginConfigError("This plugin has no settings.");
      const next = checked(definition, settings, values);
      const { revision } = await store.transaction((q) =>
        savePluginSettingsSteps(q, {
          definition,
          workspaceId,
          now: Date.now(),
          expectedRevision,
          // Why: A value the plugin no longer declares stays saved, as an older version may need it again.
          next: (current) => ({
            ...Object.fromEntries(Object.entries(current).filter(([key]) => !names.includes(key))),
            ...next,
          }),
        }),
      );
      return { revision };
    },
  };
}
