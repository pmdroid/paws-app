import { z } from "zod";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createPluginRegistry,
  validateAgentProvider,
  vmCapabilityProblem,
  inferenceProviderProblem,
  isPluginSettingsError,
  settingNames,
  PLUGIN_API_VERSION,
  TRACKER_BUTTONS,
  type AgentProvider,
  type AgentToolPlugin,
  type Extension,
  type EventSource,
  type SecretsProvider,
  type InferenceProvider,
  type ModelCatalog,
  type CodeHostPlugin,
  type ConnectedApp,
  supportedLanguages,
  type LanguagePlugin,
  type Exporter,
  type IssueSource,
  type PluginDefinition,
  type RepositoryTracker,
  type StagePlugin,
  type StageNeed,
  type PluginHost,
  type VmPluginHost,
  type NetworkPluginHost,
  type NetworkPlugin,
  type VmProviderPlugin,
} from "../plugins";
import { extensionShapeProblem, partsOfExtension } from "./extension-parts";
import { startPluginProcess } from "./extension-process";
import { PluginPackageError, type PluginManifest, type PluginPackage } from "./manifest";

/* Why: Building and checking a package needs no key. */
const NO_VMS: VmPluginHost = Object.freeze({
  readKey: async () => null,
  vmId: async () => null,
});

export type LoadedPlugin =
  | SecretsProvider
  | InferenceProvider
  | ModelCatalog
  | EventSource
  | AgentToolPlugin
  | IssueSource
  | RepositoryTracker
  | AgentProvider
  | VmProviderPlugin
  | NetworkPlugin
  | ConnectedApp
  | LanguagePlugin
  | CodeHostPlugin
  | StagePlugin<StageNeed>
  | Extension
  | Exporter;

type PluginSummary = Pick<
  PluginDefinition,
  "kind" | "name" | "apiVersion" | "needs" | "tools" | "hosts" | "configSchema"
> & {
  implementationVersion: string;
};

const METHODS: Readonly<Record<PluginDefinition["kind"], readonly string[]>> = {
  "issue-provider": ["start", "callback", "disconnect", "provider"],
  "agent-provider": [],
  exporter: [],
  "vm-provider": [],
  "connected-app": ["handle"],
  language: [],
  "code-host": ["connect", "disconnect", "host"],
  stage: ["run"],
  "agent-tool": ["tools", "call"],
  "secrets-provider": ["resolve"],
  "inference-provider": [],
  "model-catalog": ["read"],
  "event-source": [],
  network: [],
  extension: [],
};
const FIELDS: Readonly<Record<PluginDefinition["kind"], readonly string[]>> = {
  "issue-provider": ["label"],
  "agent-provider": ["label", "inference"],
  exporter: [],
  "vm-provider": ["capabilities", "adapter", "catalogue"],
  "connected-app": [],
  language: ["language"],
  "code-host": ["label", "addresses", "texts"],
  stage: ["phase"],
  "agent-tool": [],
  "secrets-provider": [],
  "inference-provider": ["label"],
  "model-catalog": [],
  "event-source": [],
  network: [],
  extension: [],
};

/* Security: Only a whole scheme. A shorter start would make Paws hand ordinary keys to the plugin. */
const isReferenceStart = (start: unknown) =>
  typeof start === "string" && /^[a-z][a-z0-9+.-]{0,31}:\/\/$/.test(start);

const setupHelp = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(/^[^<>\p{Cc}]+$/u);
const appSetup = z.strictObject({
  route: z.string(),
  configurationHelp: setupHelp,
  webhook: z.strictObject({ invite: setupHelp, issued: setupHelp }).optional(),
  revocationHelp: setupHelp.optional(),
});

export async function startPlugin(
  path: string,
  vm: VmPluginHost | null = NO_VMS,
  network: NetworkPluginHost = { readSecret: async () => null, settings: async () => ({}) },
): Promise<LoadedPlugin> {
  let plugin: unknown;
  try {
    const module: { default?: unknown } = await import(pathToFileURL(path).href);
    if (typeof module.default !== "function")
      throw new PluginPackageError("The plugin has no default export that is a function.");
    const host: PluginHost = Object.freeze({
      apiVersion: PLUGIN_API_VERSION,
      network,
      ...(vm ? { vm } : {}),
    });
    plugin = await module.default(host);
  } catch (error) {
    if (error instanceof PluginPackageError) throw error;
    // Why: The author has to know which setting to correct.
    if (isPluginSettingsError(error)) throw new PluginPackageError(error.message);
    throw new PluginPackageError("The plugin failed to start.", { cause: error });
  }
  return checkedPlugin(plugin);
}

/* Invariant: A plugin with its own process ends it through `retire`, after its running calls. */
export type StartedPlugin = Readonly<{ plugin: LoadedPlugin; retire(): void }>;

/* Security: Only the plugin's own process runs its code. Null when the code is of another kind than the general one, which Paws runs itself. */
export async function startExtension(
  options: Parameters<typeof startPluginProcess>[0],
): Promise<StartedPlugin | null> {
  const { of, plugin, retire } = await startPluginProcess(options);
  try {
    if (of === "extension") return { plugin: checkedPlugin(plugin), retire };
  } catch (error) {
    retire();
    throw error;
  }
  retire();
  return null;
}

function checkedPlugin(plugin: unknown): LoadedPlugin {
  const definition = (plugin as { definition?: PluginDefinition } | null | undefined)?.definition;
  if (!definition) throw new PluginPackageError("The plugin returned no definition.");
  try {
    createPluginRegistry([{ definition }]);
  } catch (error) {
    throw new PluginPackageError(
      error instanceof Error ? error.message : "The plugin's definition is invalid.",
      { cause: error },
    );
  }
  const members = plugin as Record<string, unknown>;
  const tracker = definition.kind === "issue-provider" && members.codeHost === "github";
  const missing = [
    ...(tracker ? ["create"] : METHODS[definition.kind]).filter(
      (name) => typeof members[name] !== "function",
    ),
    ...(tracker ? [] : FIELDS[definition.kind]).filter((name) => members[name] == null),
  ];
  // Why: Core answers these itself: a cost export's two, because it has the rows and the storage, and a tracker's sign-in.
  const byCore =
    definition.kind === "issue-provider" && !tracker
      ? TRACKER_BUTTONS
      : members.costs === undefined
        ? []
        : ["check", "run"];
  const own = (definition.settings?.actions ?? []).filter(({ id }) => !byCore.includes(id));
  if ((own.length || members.runAction !== undefined) && typeof members.runAction !== "function")
    missing.push("runAction");
  if (members.settingsStatus !== undefined && typeof members.settingsStatus !== "function")
    missing.push("settingsStatus");
  if (definition.kind === "language") {
    const descriptor = supportedLanguages.byId.get(definition.name);
    if (
      !descriptor ||
      descriptor.version !== definition.implementationVersion ||
      !Bun.deepEquals(descriptor, members.language)
    )
      throw new PluginPackageError(
        "This language plugin needs the matching Paws and runner release.",
      );
  }
  if (definition.kind === "connected-app") {
    const id = definition.name;
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id))
      throw new PluginPackageError("A connected app needs a valid route ID.");
    if (members.setup !== undefined) {
      const setup = appSetup.safeParse(members.setup);
      if (!setup.success || setup.data.route !== `/api/integrations/${id}/v1`)
        throw new PluginPackageError(
          "Invalid connected app setup. Use the app's own route and plain text instructions.",
        );
    }
  }
  if (definition.kind === "network") {
    for (const key of ["check", "forgetMachine", "preview", "acceptsSecret", "computer"])
      if (members[key] !== undefined && typeof members[key] !== "function") missing.push(key);
    const hook = members.join as Record<string, unknown> | undefined;
    if (hook !== undefined)
      for (const key of ["configured", "credential", "steps", "classifyFailure", "sealCommands"])
        if (typeof hook?.[key] !== "function") missing.push("join." + key);
  }
  if (definition.kind === "vm-provider") {
    const catalogue = members.catalogue as Record<string, unknown> | undefined;
    for (const method of ["sizes", "smallest", "price"])
      if (typeof catalogue?.[method] !== "function") missing.push("catalogue." + method);
  }
  if (
    definition.kind === "event-source" &&
    !["webhook", "poll", "codeHostEvent"].some((k) => typeof members[k] === "function")
  )
    missing.push("webhook, poll or codeHostEvent");
  const { references, repositoryEvent } = members;
  if (
    references !== undefined &&
    !(Array.isArray(references) && references.length && references.every(isReferenceStart))
  )
    missing.push("references");
  if (
    repositoryEvent !== undefined &&
    !(typeof repositoryEvent === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(repositoryEvent))
  )
    missing.push("repositoryEvent");
  if (definition.kind === "exporter") {
    const costs = members.costs as Record<string, unknown> | undefined;
    const monitoring = members.monitoring as Record<string, unknown> | undefined;
    const alerts = (plugin as Exporter).alerts;
    if (!costs && !monitoring && !alerts) missing.push("costs, monitoring or alerts");
    if (alerts) {
      if (definition.name !== `alert-${alerts.kind}`) missing.push("alert destination owner");
      if (alerts.kind === "chat") {
        const services = z
          .array(
            z.object({
              id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
              label: z.string().min(1).max(80),
            }),
          )
          .min(1)
          .max(40);
        if (
          !services.safeParse(alerts.services).success ||
          typeof alerts.format !== "function" ||
          typeof alerts.webhook?.label !== "string" ||
          typeof alerts.webhook?.hint !== "string"
        )
          missing.push("chat settings or formatter");
      } else if (alerts.kind === "email") {
        const names = ["host", "port", "user", "password", "sender", "recipients"];
        if (
          !Array.isArray(alerts.fields) ||
          alerts.fields.length !== names.length ||
          !names.every((name) =>
            alerts.fields.some(
              (f) =>
                f.name === name &&
                typeof f.label === "string" &&
                (f.hint === undefined || typeof f.hint === "string") &&
                (name === "password"
                  ? f.type === "password"
                  : ["text", "email", "number"].includes(f.type)),
            ),
          ) ||
          typeof alerts.invalidAddress !== "function" ||
          typeof alerts.send !== "function"
        )
          missing.push("email settings or delivery");
      } else missing.push("alert destination");
    }
    if (costs && typeof costs.export !== "function") missing.push("costs.export");
    // Security: The extension becomes part of the storage key.
    if (costs && !/^[a-z0-9]{1,20}$/.test(String(costs.extension ?? "")))
      missing.push("costs.extension");
    if (costs && !settingNames(definition.settings).includes("enabled"))
      missing.push('the setting "enabled"');
    if (monitoring && typeof monitoring.open !== "function") missing.push("monitoring.open");
  }
  if (
    definition.kind === "stage" &&
    definition.name === "rulecheck" &&
    (members.rulecheckReceiptVersion !== 1 ||
      definition.needs.length !== 1 ||
      definition.needs[0] !== "readCheckResults")
  )
    missing.push("Rulecheck receipt v1 with readCheckResults");
  if (definition.kind === "extension") {
    const problem = extensionShapeProblem(members);
    if (problem) throw new PluginPackageError(problem);
  }
  if (missing.length)
    throw new PluginPackageError(`The plugin is incomplete. Missing: ${missing.join(", ")}.`);
  if (definition.kind === "vm-provider") {
    const problem = vmCapabilityProblem(plugin as VmProviderPlugin);
    if (problem) throw new PluginPackageError(problem);
  }
  if (definition.kind === "agent-provider")
    try {
      validateAgentProvider(plugin as AgentProvider);
    } catch (error) {
      throw new PluginPackageError((error as Error).message, { cause: error });
    }
  if (definition.kind === "inference-provider") {
    const problem = inferenceProviderProblem(plugin as InferenceProvider);
    if (problem) throw new PluginPackageError(problem);
  }
  return plugin as LoadedPlugin;
}

function sameNames(left: readonly string[], right: readonly string[]) {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}

/* Security: The code must be what the approved manifest describes. */
export function definitionProblem(
  definition: PluginSummary,
  manifest: PluginManifest,
): string | null {
  const wrong = [
    definition.kind !== manifest.kind && "kind",
    definition.name !== manifest.id && "ID",
    definition.apiVersion !== manifest.apiVersion && "API version",
    definition.implementationVersion !== manifest.version && "version",
    !sameNames(definition.needs, manifest.needs) && "needs",
    manifest.kind === "extension" &&
      !Bun.deepEquals(definition.configSchema, manifest.check?.configSchema) &&
      "options",
    !Bun.deepEquals(definition.tools ?? [], manifest.tools ?? []) && "tools",
    !sameNames(definition.hosts ?? [], manifest.hosts ?? []) && "hosts",
  ].filter((name) => name !== false);
  return wrong.length ? `The plugin's code and its manifest differ in: ${wrong.join(", ")}.` : null;
}

/* Security: An admin approved the parts in the manifest, so the code holds exactly these. */
function partsProblem(plugin: Extension, manifest: PluginManifest) {
  const parts = partsOfExtension(plugin);
  const wrong = (["events", "agent", "data", "page", "helper", "request"] as const).filter(
    (part) => !Bun.deepEquals(parts[part], manifest[part]),
  );
  return wrong.length ? `The plugin's code and its manifest differ in: ${wrong.join(", ")}.` : null;
}

/* Security: Runs the checked bytes, not whatever is in the package folder by now. `folder` must be private to Paws. */
export async function loadPluginPackage(
  { manifest, code }: PluginPackage,
  folder: string,
  {
    vm = NO_VMS,
    network,
    loadMs,
    onEnd,
  }: {
    vm?: VmPluginHost;
    network?: NetworkPluginHost;
    loadMs?: number;
    onEnd?: (reason: string) => void;
  } = {},
): Promise<StartedPlugin> {
  if (manifest.kind === "extension") {
    const started = await startExtension({ name: manifest.package, code, loadMs, onEnd });
    if (!started)
      throw new PluginPackageError("The plugin's code and its manifest differ in: kind.");
    const extension = started.plugin as Extension;
    const problem =
      definitionProblem(extension.definition, manifest) ?? partsProblem(extension, manifest);
    if (!problem) return started;
    started.retire();
    throw new PluginPackageError(problem);
  }
  const path = join(await mkdtemp(join(folder, `${manifest.id}-`)), "plugin.js");
  await writeFile(path, code, { flag: "wx", mode: 0o600 });
  const plugin = await startPlugin(
    path,
    manifest.kind === "vm-provider" ? vm : null,
    manifest.kind === "network" ? network : undefined,
  );
  const problem = definitionProblem(plugin.definition, manifest);
  if (problem) throw new PluginPackageError(problem);
  return { plugin, retire: () => undefined };
}
