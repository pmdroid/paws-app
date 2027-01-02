import { runner as javascriptLanguage } from "../../packages/plugin-language-javascript/src/runner";
import { runner as pythonLanguage } from "../../packages/plugin-language-python/src/runner";
import { runner as goLanguage, parseGoJson } from "../../packages/plugin-language-go/src/runner";
import {
  runner as rustLanguage,
  rust,
  type CargoMetadata,
} from "../../packages/plugin-language-rust/src/runner";
import { runner as rubyLanguage } from "../../packages/plugin-language-ruby/src/runner";
import { claudeRunner } from "../../packages/plugin-claude/src/runner";
import { codexRunner } from "../../packages/plugin-codex/src/runner";
import { openCodeSide } from "../../packages/plugin-opencode/src/runner";

import type { RunnerAgentCredentialFiles, RunnerAgentRules } from "../runner-protocol";
import { isOwnAgent, validateAgentProvider as checkAgentProvider } from "./agent-provider";
import { signInEnd, withoutRenewal } from "./agent-sign-in";
import type { AgentProvider, AgentRunnerSide } from "./api";
import Ajv2020 from "ajv/dist/2020";
import { z } from "zod";

import { PLUGIN_API_VERSION, PLUGIN_KINDS, type JsonValue, type PluginDefinition } from "./api";
import { isPluginHost, pluginAddress } from "./plugin-host";
import { misplacedConfigSchema, settingsPart, VM_KEY_SLOT, vmKeyOf } from "./settings";
import { validSettings } from "./settings-check";
import { worksWithProblem } from "./works-with";

export { isPluginHost, pluginAddress } from "./plugin-host";
export {
  runSettingsOf,
  VM_KEY_SLOT,
  settingNames,
  settingScope,
  settingsPart,
  TRACKER_BUTTONS,
  vmKeyOf,
  entrySlot,
  movedSecret,
  secretSlots,
  settingEntries,
  type EntrySecretSlot,
  type SettingsEntry,
} from "./settings";
export { vmSettingsOf, vmSettingValues, wrongSetting } from "./vm-settings";
export { isPluginSettingsError } from "./settings-schema";
export { validSettings } from "./settings-check";
export { BACKGROUND_HELPERS, workLineKey, worksWithProblem, type WorksWith } from "./works-with";

export {
  PLUGIN_API_VERSION,
  PLUGIN_KINDS,
  definePlugin,
  type PluginId,
  type PluginSecretSlot,
  type PluginSettingsDeclaration,
  type PluginSettingsField,
  type PluginAction,
  type PluginActionContext,
  type PluginActionResult,
  type PluginFact,
  type PluginActions,
  type PluginSettingsStatus,
  type ConnectedApp,
  type JsonValue,
  type PluginDefinition,
  type VmRunnerBootstrap,
  type PluginHost,
  type VmPluginHost,
  type VmPluginSetupHost,
  type VmErrorCode,
  type VmExecResult,
  type VmNetwork,
  type VmOperation,
  CodeHostError,
  isCodeHostError,
  isVmProviderError,
  VmProviderError,
  type VmFailureWords,
  type VmLifecycleReporter,
  type VmLifecycleStage,
  type VmLifecycleFailureCode,
  type VmWords,
  type IssueLifecycleEvent,
  type IssuePollResult,
  isIssueSourceRateLimit,
  type IssueConnectionChange,
  type IssueCreateRequest,
  type IssueCreateResult,
  type IssueProvider,
  type IssueProviderActor,
  type IssueDependency,
  type IssueProviderBrief,
  type IssueProviderConnection,
  type IssueProviderEvent,
  type IssueProviderHealthRow,
  type IssueProviderInstance,
  type IssueProviderStatus,
  type IssuePullRequestLink,
  type IssueRequestOptions,
  type IssueSource,
  type IssueSourceHost,
  type IssueSessionStart,
  type IssueSessionTarget,
  type StartedIssueSession,
  type IssueProjectScope,
  type IssueSourceAccount,
  type IssueSourceBudget,
  type IssueSourceCallback,
  type IssueSourceConnected,
  type IssueSourceConnectRequest,
  type IssueSourceConnectStart,
  type IssueSourceContext,
  type IssueSourceIdentities,
  type IssueSourceSpend,
  type IssueSourceState,
  type IssueWebhookRequest,
  type IssueWebhookResult,
  type ResolvedIssueActor,
  type SessionMirror,
  type SessionMirrorEvent,
  type SessionMirrorEventKind,
  type SessionMirrorLevel,
  type SessionMirrorInboundEvent,
  type SessionMirrorStatus,
} from "./api";

const metadata = z.object({
  kind: z.enum(PLUGIN_KINDS),
  name: z.string().regex(/^(?:1password|[a-z][a-z0-9-]*)$/),
  apiVersion: z.literal(PLUGIN_API_VERSION),
  implementationVersion: z.string().trim().min(1),
  needs: z.array(z.string().trim().min(1)),
  hosts: z.array(z.string().refine(isPluginHost)).max(16).optional(),
});

const NO_SETTINGS = { type: "object", additionalProperties: false };

export type PluginInstallation = Readonly<{ definition: PluginDefinition; config?: JsonValue }>;

export function createPluginRegistry(installations: readonly PluginInstallation[]) {
  const plugins = new Map<string, PluginDefinition>();
  const validators = new Map<string, (values: unknown) => boolean>();
  let ajv: Ajv2020 | undefined;

  for (const { definition, config } of installations) {
    const name = definition?.name ?? "(unnamed)";
    const parsed = metadata.safeParse(definition);
    if (!parsed.success) {
      const fields = parsed.error.issues.map(({ path }) => path.join(".") || "registration");
      throw new Error(`Plugin "${name}" has invalid metadata: ${fields.join(", ")}.`);
    }
    if (misplacedConfigSchema(definition))
      throw new Error(
        `Plugin "${name}" declares its settings in "configSchema". Declare them in "settings".`,
      );
    if (definition.settings !== undefined && !validSettings(definition.settings))
      throw new Error(`Plugin "${name}" has invalid settings.`);
    const unfit = worksWithProblem(definition.kind, definition.worksWith);
    if (unfit) throw new Error(`Plugin "${name}": ${unfit}`);
    if (definition.kind !== "extension" && definition.settings?.secrets?.some(({ per }) => per))
      throw new Error(`Plugin "${name}" isn't an extension, so it can't have a secret per entry.`);
    const stray = definition.settings?.links?.find(
      ({ url }) => !pluginAddress(url, definition.hosts),
    );
    if (stray)
      throw new Error(
        `Plugin "${name}" links "${stray.label}" to an address that isn't https on one of its hosts.`,
      );
    if (definition.kind === "vm-provider" && !vmKeyOf(definition))
      throw new Error(`VM provider "${name}" needs a secret with the ID "${VM_KEY_SLOT}".`);
    if (
      definition.kind === "vm-provider" &&
      (name.length > 64 ||
        ["host", "constructor", "plugins", "nextCheckAt"].includes(name) ||
        (definition.vm && !definition.vm.label?.trim()))
    )
      throw new Error(`Invalid VM provider identity "${name}".`);
    const key = `${definition.kind}:${name}`;
    if (plugins.has(key)) throw new Error(`Duplicate plugin "${name}" (${definition.kind}).`);
    const own = definition.settings && settingsPart(definition.settings, "workspace");
    const schema = own?.schema ?? definition.configSchema ?? NO_SETTINGS;
    let validate;
    let validateInput;
    try {
      const validator = (ajv ??= new Ajv2020({ addUsedSchema: false, strictTypes: false }));
      const compile = (from: typeof schema) => {
        const compiled = validator.compile(from);
        if ("$async" in compiled) throw new Error("Async config schemas aren't supported.");
        return compiled;
      };
      validate = compile(schema);
      // Why: Beside its settings, a check describes its input. Paws would stop later on a broken one.
      validateInput = definition.settings ? compile(definition.configSchema ?? schema) : validate;
    } catch (error) {
      throw new Error(`Plugin "${name}" has an invalid config schema.`, { cause: error });
    }
    // Why: Defaults and a preset may leave out what an admin has to fill in, but they must fit the schema.
    const { defaults, presets = [], schema: whole } = definition.settings ?? {};
    for (const values of [defaults, ...presets.map((preset) => preset.values)])
      if (values && !ajv.validate({ ...whole, required: [] }, values))
        throw new Error(`Plugin "${name}" has invalid settings.`);
    if (config !== undefined && !validateInput(config)) {
      throw new Error(`Plugin "${name}" has invalid startup config.`);
    }
    validators.set(key, validate);
    plugins.set(key, Object.freeze({ ...definition, needs: Object.freeze([...definition.needs]) }));
  }

  return Object.freeze({
    validateConfig(id: string, values: unknown) {
      return validators.get(id)?.(values) === true;
    },
    resolveInstalled(kind: PluginDefinition["kind"], name: string): PluginDefinition | undefined {
      return plugins.get(`${kind}:${name}`);
    },
    list() {
      return [...plugins.values()].map(({ kind, name, apiVersion, implementationVersion }) => ({
        kind,
        name,
        apiVersion,
        implementationVersion,
      }));
    },
  });
}

export { checksStage } from "./builtins/checks";
export { implementStage } from "./builtins/implement";
export { closeoutFocusPrompt, closeoutPrompt, implementPrompt } from "./builtins/implement/prompt";
export { reviewStage } from "./builtins/review";

export {
  createFakeIssueProvider,
  fakeIssueProviderDefinition,
  FAKE_DELIVERY_HEADER,
  FAKE_SIGNATURE_HEADER,
  type FakeIssueProvider,
  type FakeSessionMirror,
} from "./fake-issue-provider";
export {
  createFakeIssueSource,
  fakeIssueSourceDefinition,
  type FakeIssueSource,
  type FakeIssueSourceGrant,
} from "./fake-issue-source";
export {
  runSessionMirrorContract,
  sessionMirrorContractEvents,
  sessionMirrorInboundProblem,
  type SessionMirrorContractFixture,
} from "./session-mirror-contract";
export {
  blockerKeyProblem,
  runIssueProviderContract,
  type IssueProviderContractCheck,
  type IssueProviderContractFixture,
} from "./issue-provider-contract";

export {
  CONTRACT_BRANCH,
  runCodeHostContract,
  type CodeHostFixture,
  type RunCodeHostContract,
} from "./code-host-contract";
export { createFakeCodeHost, fakeCodeHostContext, type FakeHostCheck } from "./fake-code-host";

export type * from "./agent-api";
export type { OptionText } from "./option-text";
export type * from "./agent-runner-api";
export type * from "./inference-api";
export type * from "./model-catalog-api";
export { inferenceProviderProblem, takesKey } from "./inference-provider";
export { offeredToolTypes } from "./model-tools";
export { fakeInferenceProvider } from "./fake-inference-provider";
export type * from "./code-host-api";
export type * from "./code-host-parts";
export { codeHostGuide, type CodeHostGuide, type CodeHostSetupGuide } from "./code-host-guide";
export {
  agentProgramTarget,
  agentSignIn,
  isOwnAgent,
  withSignIns,
  type AgentWithSignIns,
} from "./agent-provider";
export { signInFiles, signInModes } from "./agent-sign-in";
export { createFakeAgentProvider } from "./fake-agent-provider";
export { createFakeExporter, type FakeExporter } from "./fake-exporter";
export { createFakeSettingsPlugin, type FakeSettingsPlugin } from "./fake-settings-plugin";
export type * from "./exporter-api";

/* Security: These parts ship with the runner. An installed package is matched to them by its reserved
 * agent ID and can't add a variable, a folder, an argument or a login file.
 */
const agentRunners = { claude: claudeRunner, codex: codexRunner, opencode: openCodeSide };
export const runnerAgents = Object.keys(agentRunners) as (keyof typeof agentRunners)[];
export function agentRunner<A extends keyof typeof agentRunners>(
  agent: A,
): (typeof agentRunners)[A];
export function agentRunner(agent: string): AgentRunnerSide | undefined;
export function agentRunner(agent: string): AgentRunnerSide | undefined {
  return Object.hasOwn(agentRunners, agent)
    ? agentRunners[agent as keyof typeof agentRunners]
    : undefined;
}
/* Security: What a command from Paws may ask of an agent that ships with the runner. */
export function runnerAgentRules(agent: string): RunnerAgentRules | undefined {
  const side = agentRunner(agent);
  return (
    side && {
      protocols: side.route.protocols,
      fullRoute: side.route.full,
      reviews: side.review !== null,
      routedReviews: !!side.review?.routed,
    }
  );
}

export const validateAgentProvider = (provider: AgentProvider) =>
  checkAgentProvider(provider, runnerAgents);

/* Invariant: All that the rest of Paws knows of an installed agent is what its plugin declares. */
export function agentFacts(provider: AgentProvider) {
  const { definition, label, review, reviewCommand, modelFamily } = provider;
  const rules = runnerAgentRules(definition.name);
  return {
    label,
    own: isOwnAgent(definition.name),
    review,
    // Why: The runner side of a route ships with the runner, so only Paws' own agents have one.
    route: rules ? { full: rules.fullRoute, reviews: rules.routedReviews } : null,
    turnDatabase: !!agentRunner(definition.name)?.database,
    ...(reviewCommand ? { reviewCommand } : {}),
    ...(modelFamily ? { modelFamily } : {}),
  };
}

const sides: readonly AgentRunnerSide[] = Object.values(agentRunners);
export const unrenewableAccess = (files: RunnerAgentCredentialFiles) =>
  withoutRenewal(sides, files);
export const accessCredentialExpiry = (files: RunnerAgentCredentialFiles) =>
  signInEnd(sides, files);

export function createAgentProviderRegistry(options: {
  builtins: readonly AgentProvider[];
  installed?: () => readonly AgentProvider[];
  allowed: ReadonlySet<string>;
}) {
  const providers = [...options.builtins, ...(options.installed?.() ?? [])];
  const registry = createPluginRegistry(providers);
  const available = new Map<string, AgentProvider>();
  for (const provider of providers) {
    validateAgentProvider(provider);
    const name = provider.definition.name;
    const builtin = options.builtins.includes(provider);
    if (name.length > 64 || name === "constructor" || builtin !== isOwnAgent(name))
      throw new Error(`Invalid or reserved agent provider "${name}".`);
    if (builtin || options.allowed.has(name)) available.set(name, provider);
  }
  return {
    list: () => registry.list().filter(({ name }) => available.has(name)),
    find: (id: string) => available.get(id),
    resolve(id: string) {
      const provider = available.get(id);
      if (!provider) throw new Error("Unknown or disallowed agent provider.");
      return provider;
    },
  };
}

export {
  runVmProviderContract,
  vmCapabilityProblem,
  type VmProviderContract,
  type VmProviderContractFixture,
} from "./vm-provider-contract";
export {
  SETUP_PROVIDERS,
  DEFAULT_HELPER_PROVIDER,
  MOVED_PLUGINS,
  shippedPluginLabel,
  SHIPPED_PLUGIN_IDS,
  usualAgentOf,
} from "./shipped";
export type { MovedPlugin } from "./shipped";
export type * from "./stage-api";
export type * from "./extension-api";
export type * from "./extension-parts";
export type * from "./member";
export { PAGE_ICONS, type ExtensionPage, type PageButton, type Press, type Pressed } from "./page";
export type { Collection, DataPart, Removed, Row, Saved } from "./store";
export * from "./workflow-parts";
export { HELPER_SETTINGS } from "./helper-settings";
export {
  isPlain,
  lineOutside,
  lineProblem,
  statesProblem,
  StepStatesForm,
  VmWordsForm,
  vmWordsProblem,
  wordsOf,
} from "./step-words";
export { KNOWN_VMS, knownVm } from "./known-vms";
export { missingStageNeeds } from "./stage-needs";
export type { SetupVmPlugin, VmProviderPlugin, VmSnapshots } from "./vm-api";
export {
  checkPluginInputs,
  pluginInputOutdated,
  validatePluginInput,
  resolvePluginInputs,
  PluginConfigError,
  PluginNotSetUp,
  PluginSettingsChanged,
  type PluginInputs,
} from "./configuration";

export type { RepositoryTracker, RepositoryTrackerOptions } from "./api";

export type * from "./extensions";
export type * from "./network-api";

export type * from "./language-api";
export { rust, type CargoMetadata, parseGoJson };
export const languageRunners: readonly import("./api").LanguageRunner[] = [
  javascriptLanguage,
  pythonLanguage,
  goLanguage,
  rustLanguage,
  rubyLanguage,
];

import { languageCatalog } from "./languages";
export { languagePath } from "./languages";
export const supportedLanguages = languageCatalog(languageRunners.map(({ language }) => language));
