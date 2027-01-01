import {
  pluginScopedValuesSteps,
  savePluginScopedValueSteps,
  type Q,
  type PluginValueScope,
} from "../db";
import {
  createPluginRegistry,
  PluginConfigError,
  resolvePluginInputs,
  settingNames,
  settingsPart,
  vmSettingValues,
  type JsonValue,
  type PluginDefinition,
} from "../plugins";
import { pluginIdOf, readPluginSettingsSteps, type PluginValues } from "./rows";

type Scoped = {
  definition: PluginDefinition;
  workspaceId: string;
  scope: PluginValueScope;
};

/* Why: Checking one person's or one repository's values is checking a small form of its own, whose defaults are what counts without them. */
function* scopedFormSteps(q: Q, { definition, workspaceId, scope }: Scoped) {
  const { settings } = definition;
  if (!settings) return null;
  const { schemaVersion, schema, defaults, fields, secrets } = settingsPart(settings, scope);
  const names = settingNames({ schemaVersion, scope: "workspace", schema });
  if (!names.length) return null;
  const saved = yield* readPluginSettingsSteps(q, { definition, workspaceId });
  const workspace = Object.entries(vmSettingValues(definition, saved.values).values);
  const { name, apiVersion, implementationVersion } = definition;
  return {
    kind: "extension",
    name,
    apiVersion,
    implementationVersion,
    needs: [],
    settings: {
      schemaVersion,
      scope: "workspace",
      schema,
      defaults: {
        ...defaults,
        ...Object.fromEntries(workspace.filter(([k]) => names.includes(k))),
      },
      fields: fields?.map(({ id, label, help }) => ({ id, label, help })),
      secrets,
    },
  } satisfies PluginDefinition;
}

/* Invariant: `values` is what the person or repository saved, `defaults` what counts without it, and `effective` what the plugin gets. A saved value that no longer fits the plugin counts as not set. */
export function* readScopedPluginSettingsSteps(q: Q, target: Scoped, ids: readonly string[]) {
  const form = yield* scopedFormSteps(q, target);
  if (!form) return null;
  const names = settingNames(form.settings);
  const pluginId = pluginIdOf(target.definition);
  const rows = yield* pluginScopedValuesSteps(q, { ...target, pluginId }, ids);
  return {
    defaults: form.settings.defaults as PluginValues,
    rows: ids.map((id) => {
      const row = rows.find((entry) => entry.id === id);
      const values = Object.fromEntries(
        Object.entries(row?.values ?? {}).filter(([key]) => names.includes(key)),
      ) as PluginValues;
      const effective = vmSettingValues(form, values).values;
      return { id, revision: row?.revision ?? 0, values, effective };
    }),
  };
}

/* Invariant: Returns the values to save, without empty fields, and what the plugin gets with them. Refuses the rest with words for the person. */
export function* checkScopedPluginSettingsSteps(
  q: Q,
  target: Scoped,
  given: Readonly<Record<string, unknown>>,
) {
  const form = yield* scopedFormSteps(q, target);
  if (!form) throw new PluginConfigError("This plugin has no such setting. Reload and try again.");
  const values = Object.fromEntries(
    Object.entries(given).filter(([, value]) => value !== ""),
  ) as Record<string, JsonValue>;
  const [checked] = resolvePluginInputs(
    createPluginRegistry([{ definition: form }]),
    { [pluginIdOf(form)]: values },
    undefined,
    "settings",
  );
  return { values, effective: checked!.values };
}

export function* saveScopedPluginSettingsSteps(
  q: Q,
  target: Scoped & { id: string; expectedRevision: number },
  given: Readonly<Record<string, unknown>>,
) {
  const { values } = yield* checkScopedPluginSettingsSteps(q, target, given);
  const pluginId = pluginIdOf(target.definition);
  const revision = yield* savePluginScopedValueSteps(q, { ...target, pluginId, values });
  if (revision === null) throw new PluginConfigError("Plugin settings revision conflict");
  return { revision, values };
}
