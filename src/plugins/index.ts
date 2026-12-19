import { z } from "zod";

export const PLUGIN_API_VERSION = 1;

const metadata = z.object({
  kind: z.enum(["stage", "vm", "issue-provider"]),
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  apiVersion: z.literal(PLUGIN_API_VERSION),
  version: z.string().trim().min(1),
  needs: z.array(z.string().trim().min(1)),
});

export type PluginDefinition = Readonly<
  Omit<z.infer<typeof metadata>, "needs"> & {
    needs: readonly string[];
    configSchema: z.ZodType;
  }
>;

export function definePlugin<const T extends PluginDefinition>(definition: T): T {
  return definition;
}

type InstalledPlugin = Readonly<{ definition: PluginDefinition; config?: unknown }>;

export function createPluginRegistry(installations: readonly InstalledPlugin[]) {
  const plugins = new Map<string, PluginDefinition>();

  for (const { definition, config } of installations) {
    const name = definition?.name ?? "(unnamed)";
    const parsed = metadata.safeParse(definition);
    if (!parsed.success) {
      const fields = parsed.error.issues.map(({ path }) => path.join(".") || "registration");
      throw new Error(`Plugin "${name}" has invalid metadata: ${fields.join(", ")}.`);
    }
    if (!(definition.configSchema instanceof z.ZodType)) {
      throw new Error(`Plugin "${name}" has an invalid config schema.`);
    }
    const key = `${definition.kind}:${name}`;
    if (plugins.has(key)) throw new Error(`Duplicate plugin "${name}" (${definition.kind}).`);
    // Only check startup config when supplied. Future pipeline selection validates its own input.
    if (config !== undefined) {
      let valid = false;
      try {
        valid = definition.configSchema.safeParse(config).success;
      } catch (error) {
        throw new Error(`Plugin "${name}" config could not be validated synchronously.`, {
          cause: error,
        });
      }
      if (!valid) throw new Error(`Plugin "${name}" has invalid startup config.`);
    }
    plugins.set(key, Object.freeze({ ...definition, needs: Object.freeze([...definition.needs]) }));
  }

  return Object.freeze({
    resolveInstalled(kind: PluginDefinition["kind"], name: string): PluginDefinition | undefined {
      return plugins.get(`${kind}:${name}`);
    },
    list() {
      return [...plugins.values()].map(({ kind, name, apiVersion, version }) => ({
        kind,
        name,
        apiVersion,
        version,
      }));
    },
  });
}

// Only operators shipping Paws can add static registrations here. There are no consumers in v1.
const builtIns: readonly InstalledPlugin[] = [];

export function loadBuiltInPlugins() {
  return createPluginRegistry(builtIns);
}
