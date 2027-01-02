import { createHash } from "node:crypto";
import type { JsonValue, PluginDefinition } from "./api";
import { runSettingsOf } from "./settings";
import { slotId } from "./settings-check";
import { wrongSetting } from "./vm-settings";

type Values = Readonly<Record<string, JsonValue>>;
type Source = "default" | "workspace" | "trusted-main";
export type PluginInputs = {
  pluginId: string;
  implementationVersion: string;
  schemaVersion: number;
  values: Values;
  provenanceByKey: Record<string, Source>;
  mainCommit?: string;
  digest: string;
};
type Registry = {
  validateConfig(id: string, values: unknown): boolean;
  resolveInstalled(kind: PluginDefinition["kind"], name: string): PluginDefinition | undefined;
  list(): Pick<PluginDefinition, "name" | "kind">[];
};

export class PluginConfigError extends Error {}

/* Why: An admin didn't finish the plugin's settings. It is no mistake of the repository's paws.yaml. */
export class PluginNotSetUp extends PluginConfigError {}

/* Why: Someone else saved the same form in between, so the answer is to reload it. */
export class PluginSettingsChanged extends PluginConfigError {
  constructor() {
    super("Plugin settings revision conflict");
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

function safe(value: unknown, slots: Set<string>, seen = new Set<object>()): value is JsonValue {
  if (value === null || typeof value === "boolean" || Number.isFinite(value)) return true;
  if (typeof value === "string")
    return !/(?:\$\{[^}]*\}|bearer\s|-----BEGIN .*PRIVATE KEY|\w+:\/\/[^/\s]+@|^(?:sk-|gh[pousr]_|github_pat_))/i.test(
      value,
    );
  if (!Array.isArray(value) && !record(value)) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  return Object.entries(value).every(
    ([key, v]) =>
      !slots.has(key) &&
      !/(^cmd$|^script$|^install$|^providerAccess$|^enabledProviders$|constructor|prototype|secret|token|password|credential|authorization|apiKey|command|shell|executable|pluginSystem|packages|permissions|grants|^env$|^exec$|^argv$|^auth$)/i.test(
        key.replace(/[-_]/g, ""),
      ) &&
      key !== "__proto__" &&
      safe(v, slots, seen),
  );
}

/* Security: A repository's key can be any text, so only one that looks like a setting's name and like no secret is shown. */
function shownKey(key: string): string {
  return slotId.safeParse(key).success && safe(key, new Set()) ? ` "${key}"` : "";
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function digest(value: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_, v: unknown) =>
        record(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    )
    .digest("hex");
}

export function resolvePluginInputs(
  registry: Registry,
  workspace: Record<string, unknown>,
  repository?: { source: string; commit: string; values: Record<string, unknown> },
  mode: "run" | "settings" = "run",
): PluginInputs[] {
  if (repository && (repository.source !== "trusted-main" || !repository.commit))
    throw new PluginConfigError("Plugin overrides require trusted main");
  const known = new Set<string>();
  const settings: PluginInputs[] = [];
  for (const { kind, name } of registry.list()) {
    const definition = registry.resolveInstalled(kind, name)!;
    const spec = runSettingsOf(definition);
    const pluginId = kind + ":" + name;
    if (!spec) continue;
    known.add(pluginId);
    if (!Number.isSafeInteger(spec.schemaVersion) || spec.schemaVersion < 1)
      throw new PluginConfigError(pluginId + " invalid schema version");
    const keys = spec.schema.properties;
    const allowed = spec.repoOverrideKeys ?? [];
    const slots = new Set(spec.secrets?.map((s) => s.id));
    const values: Record<string, JsonValue> = {};
    const unsaved =
      !Object.hasOwn(workspace, pluginId) && !Object.hasOwn(repository?.values ?? {}, pluginId);
    if (mode === "run" && kind === "extension" && unsaved) continue;
    const provenanceByKey: Record<string, Source> = {};
    function checked(source: Source, input: unknown): Values {
      if (input === undefined) return {};
      if (!record(input) || !safe(input, slots))
        throw new PluginConfigError(pluginId + " forbidden " + source + " settings");
      for (const key of Object.keys(input)) {
        const shown = source === "trusted-main" ? shownKey(key) : "";
        if (!record(keys) || !Object.hasOwn(keys, key))
          throw new PluginConfigError(pluginId + " unknown setting" + shown);
        if (source === "trusted-main" && !allowed.includes(key))
          throw new PluginConfigError(pluginId + " forbidden repository override" + shown);
      }
      return input as Values;
    }
    function merge(source: Source, input: Values) {
      for (const [key, value] of Object.entries(input)) {
        values[key] = value;
        provenanceByKey[key] = source;
      }
    }
    // Why: What a repository may not set is its own mistake, so it shows before an admin has set the plugin up too.
    const overrides = checked("trusted-main", repository?.values[pluginId]);
    merge("default", checked("default", spec.defaults));
    merge("workspace", checked("workspace", workspace[pluginId]));
    if (!registry.validateConfig(pluginId, values)) {
      // Why: An admin needs the settings form before supplying the first required value.
      if (
        mode === "settings" &&
        [
          "agent-provider",
          "agent-tool",
          "extension",
          "secrets-provider",
          "inference-provider",
          "issue-provider",
        ].includes(kind) &&
        unsaved
      )
        continue;
      const wrong = mode === "settings" ? wrongSetting(spec, values) : null;
      if (wrong !== null) throw new PluginConfigError(`Check "${wrong}" and try again.`);
      throw new PluginNotSetUp(pluginId + " invalid workspace configuration");
    }
    merge("trusted-main", overrides);
    if (!registry.validateConfig(pluginId, values))
      throw new PluginConfigError(pluginId + " invalid resolved configuration");
    const inputs = {
      pluginId,
      implementationVersion: definition.implementationVersion,
      schemaVersion: spec.schemaVersion,
      values: structuredClone(values),
      provenanceByKey,
      ...(Object.values(provenanceByKey).includes("trusted-main")
        ? { mainCommit: repository!.commit }
        : {}),
    };
    settings.push(freeze({ ...inputs, digest: digest(inputs) }));
  }
  for (const id of [...Object.keys(workspace), ...Object.keys(repository?.values ?? {})])
    if (!known.has(id))
      throw new PluginConfigError(
        `${id} isn't installed or has no settings that Paws can use here`,
      );
  return settings;
}

export function validatePluginInput(registry: Registry, input: PluginInputs) {
  const { digest: saved, ...data } = input;
  const entry = registry.list().find(({ kind, name }) => kind + ":" + name === input.pluginId);
  const plugin = entry && registry.resolveInstalled(entry.kind, entry.name);
  const settings = plugin && runSettingsOf(plugin);
  if (
    !settings ||
    plugin.implementationVersion !== input.implementationVersion ||
    settings.schemaVersion !== input.schemaVersion ||
    saved !== digest(data) ||
    !registry.validateConfig(input.pluginId, input.values)
  )
    throw new PluginConfigError("Plugin inputs changed. Start a new attempt.");
  return plugin;
}

/* Why: An installed file can change a plugin's settings without a new version, so the version alone doesn't tell. Changed inputs aren't outdated and stay refused. */
export function pluginInputOutdated(registry: Registry, input: PluginInputs): boolean {
  const { digest: saved, ...data } = input;
  const entry = registry.list().find(({ kind, name }) => kind + ":" + name === input.pluginId);
  const plugin = entry && registry.resolveInstalled(entry.kind, entry.name);
  if (!plugin) return false;
  if (plugin.implementationVersion !== input.implementationVersion) return true;
  return (
    saved === digest(data) &&
    (runSettingsOf(plugin)?.schemaVersion !== input.schemaVersion ||
      !registry.validateConfig(input.pluginId, input.values))
  );
}

export async function checkPluginInputs(
  registry: Registry,
  inputs: PluginInputs[],
  grant?: (pluginId: string, slot: string, kind: string) => Promise<boolean>,
) {
  for (const input of inputs) {
    const plugin = validatePluginInput(registry, input);
    for (const slot of runSettingsOf(plugin)?.secrets ?? [])
      if (!(await grant?.(input.pluginId, slot.id, slot.credentialKind)))
        throw new PluginConfigError(input.pluginId + " credential grant unavailable");
    freeze(input);
  }
}
