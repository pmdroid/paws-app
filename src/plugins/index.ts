import { SUPPORTED_AGENTS } from "../core";
import { opencodeSession } from "../../packages/plugin-opencode/src/session";
import { claudeSession } from "../../packages/plugin-claude/src/session";
import { codexSession } from "../../packages/plugin-codex/src/session";

import { validateAgentProvider } from "./agent-provider";
import type { AgentProvider } from "./api";
import Ajv2020 from "ajv/dist/2020";
import { z } from "zod";

import {
  PLUGIN_API_VERSION,
  PLUGIN_KINDS,
  type IssueSource,
  type JsonValue,
  type PluginDefinition,
} from "./api";
import { createClaudeProvider } from "../../packages/plugin-claude/src/plugin";
import { createCodexProvider } from "../../packages/plugin-codex/src/plugin";
import { boatCatalogue } from "../../packages/plugin-boat/src/catalogue";
import { type createBoatVmPlugin, boatVmDefinition } from "../../packages/plugin-boat/src/plugin";
import { exeDevCatalogue } from "../../packages/plugin-exe-dev/src/catalogue";
import { exeDevVmDefinition } from "../../packages/plugin-exe-dev/src/plugin";
import { hetznerCatalogue } from "../../packages/plugin-hetzner/src/catalogue";
import { createHetznerPackage, isHetznerVmPlugin } from "../../packages/plugin-hetzner/src/package";
import { hetznerVmDefinition } from "../../packages/plugin-hetzner/src/plugin";
import { createOpencodeProvider } from "../../packages/plugin-opencode/src/plugin";
import { createJiraIssueSource } from "../../packages/plugin-jira/src/plugin";
import { VM_KEY_SLOT, vmKeyOf } from "./settings";
import { validSettings } from "./settings-check";

export {
  pluginSettingsOf,
  runSettingsOf,
  setupSettingsOf,
  VM_KEY_SLOT,
  settingNames,
  settingScope,
  usesOldSettings,
  vmPluginKey,
  vmKeyOf,
} from "./settings";
export { vmSettingsOf, vmSettingValues } from "./vm-settings";

export { loadHootIntegration, type HootConfig } from "../../packages/plugin-hoot/src/settings";
export { createHootApp } from "../../packages/plugin-hoot/src/plugin";
export {
  PLUGIN_API_VERSION,
  PLUGIN_KINDS,
  definePlugin,
  type PluginId,
  type PluginSecretSlot,
  type PluginSettingsDeclaration,
  type PluginSettingsField,
  type ConnectedApp,
  type JsonValue,
  type PluginDefinition,
  type VmRunnerBootstrap,
  type PluginHost,
  type VmPluginHost,
  type VmPluginSetupHost,
  type VmErrorCode,
  type VmExecResult,
  type VmOperation,
  isVmProviderError,
  VmProviderError,
  type VmLifecycleReporter,
  type VmLifecycleStage,
  type VmLifecycleFailureCode,
  type IssueLifecycleEvent,
  type IssuePollResult,
  type IssueConnectionChange,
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
  type IssueSourceAccount,
  type IssueSourceBudget,
  type IssueSourceCallback,
  type IssueSourceConnected,
  type IssueSourceConnectRequest,
  type IssueSourceConnectStart,
  type IssueSourceContext,
  type IssueSourceIdentities,
  type IssueSourceMember,
  type IssueSourceMembers,
  type IssueSourcePerson,
  type IssueSourceSignIn,
  type IssueSourceSignInCallback,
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
  type SessionMirrorPlanStep,
} from "./api";

const metadata = z.object({
  kind: z.enum(PLUGIN_KINDS),
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  apiVersion: z.literal(PLUGIN_API_VERSION),
  implementationVersion: z.string().trim().min(1),
  needs: z.array(z.string().trim().min(1)),
});

const NO_SETTINGS = { type: "object", additionalProperties: false };

// Security: Provider keys use the credential store. Never accept password fields for ordinary settings.
const vmSettings = z.object({
  scope: z.enum(["installation", "workspace"]),
  restartRequired: z.boolean(),
  fields: z
    .array(
      z.object({
        id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
        label: z.string().trim().min(1),
        type: z.enum(["boolean", "text"]),
        help: z.string().optional(),
        required: z.boolean().optional(),
        pattern: z
          .string()
          .refine((value) => {
            try {
              return !!new RegExp(value);
            } catch {
              return false;
            }
          })
          .optional(),
        choices: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
      }),
    )
    .min(1)
    .refine((fields) => new Set(fields.map((f) => f.id)).size === fields.length),
});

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
    if (definition.settings !== undefined && !validSettings(definition.settings))
      throw new Error(`Plugin "${name}" has invalid settings.`);
    if (definition.kind === "vm-provider" && definition.settings && !vmKeyOf(definition))
      throw new Error(`VM provider "${name}" needs a secret with the ID "${VM_KEY_SLOT}".`);
    if (
      definition.kind === "vm-provider" &&
      (name.length > 64 ||
        ["host", "tailscale", "constructor", "plugins", "nextCheckAt"].includes(name) ||
        (definition.vm &&
          ((definition.vm.secret && definition.vm.secret.name !== name) ||
            !vmKeyOf(definition)?.label?.trim() ||
            !definition.vm.label?.trim())))
    )
      throw new Error(`Invalid VM provider identity "${name}".`);
    if (
      definition.kind === "vm-provider" &&
      definition.vm?.settings !== undefined &&
      !vmSettings.safeParse(definition.vm.settings).success
    )
      throw new Error(`Invalid VM settings for "${name}".`);
    const key = `${definition.kind}:${name}`;
    if (plugins.has(key)) throw new Error(`Duplicate plugin "${name}" (${definition.kind}).`);
    const schema = definition.settings?.schema ?? definition.configSchema ?? NO_SETTINGS;
    let validate;
    try {
      ajv ??= new Ajv2020({ addUsedSchema: false, strictTypes: false });
      validate = ajv.compile(schema);
      if ("$async" in validate) throw new Error("Async config schemas aren't supported.");
    } catch (error) {
      throw new Error(`Plugin "${name}" has an invalid config schema.`, { cause: error });
    }
    // Why: A default may leave out what an admin has to fill in, but it must fit the schema.
    const { defaults } = definition.settings ?? {};
    if (defaults && !ajv.validate({ ...(schema as object), required: [] }, defaults))
      throw new Error(`Plugin "${name}" has invalid settings.`);
    if (config !== undefined && !validate(config)) {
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
export {
  closeoutFocusPrompt,
  closeoutPrompt,
  hiddenPathsPrompt,
  implementPrompt,
  POST_UPDATE_PROMPT,
} from "./builtins/implement/prompt";
export { reviewStage } from "./builtins/review";
export {
  createExeDev,
  createExeDevVmPlugin,
  type ExeDev,
  type ExeDevVmPlugin,
  exeDevSettings,
  exeDevVmDefinition,
  isExeDevVmPlugin,
} from "../../packages/plugin-exe-dev/src/plugin";
export {
  BOAT_ENDPOINT,
  createBoat,
  createBoatVmPlugin,
  hasBoatCode,
  isBoatVmPlugin,
  type BoatOptions,
  type BoatTransport,
  type BoatVmPlugin,
  boatVmDefinition,
  boatSettings,
  type BoatVmBootstrap,
} from "../../packages/plugin-boat/src/plugin";

/* Why: These VM providers keep their own settings for the whole installation, so Paws starts them with access to those. */
export const SETUP_VM_PACKAGES = [
  { id: "hetzner", create: createHetznerPackage, complete: isHetznerVmPlugin },
] as const;

export {
  createHetznerVmPlugin,
  hetznerVmDefinition,
  hetznerVmSettings,
  hetznerVmTokenDefinition,
  inspectHetznerServerType,
  type HetznerServerTypeFacts,
} from "../../packages/plugin-hetzner/src/plugin";

export {
  createJiraIssueSource,
  jiraIssueSourceDefinition,
  JIRA_DELIVERY_HEADER,
  JIRA_SIGNATURE_HEADER,
  type JiraIssueSourceOptions,
} from "../../packages/plugin-jira/src/plugin";

export function builtinIssueSources(): IssueSource[] {
  return [createJiraIssueSource()];
}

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
export type * from "./code-host-api";
export type { PluginSettingsSpec } from "./api";
export { agentSignIn } from "./agent-provider";
export { createFakeAgentProvider } from "./fake-agent-provider";
export { createFakeExporter, type FakeExporter } from "./fake-exporter";
export { parquetExporter } from "../../packages/plugin-cost-export/src/plugin";
export {
  createOpenTelemetryExporter,
  type ExporterConfig,
  type ExporterLoaders,
  type ExporterSet,
} from "../../packages/plugin-opentelemetry/src/plugin";
export type * from "./exporter-api";

const agentSessions = { claude: claudeSession, codex: codexSession, opencode: opencodeSession };
export const sessionAgents = Object.keys(agentSessions) as (keyof typeof agentSessions)[];
export function sessionFor<A extends keyof typeof agentSessions>(
  agent: A,
): (typeof agentSessions)[A];
export function sessionFor(
  agent: string,
): (typeof agentSessions)[keyof typeof agentSessions] | undefined;
export function sessionFor(agent: string) {
  return Object.hasOwn(agentSessions, agent)
    ? agentSessions[agent as keyof typeof agentSessions]
    : undefined;
}

export function createAgentProviderRegistry(options: {
  integrations: Readonly<Record<string, unknown>>;
  builtins: readonly AgentProvider[];
  pluginSystem: boolean;
  experimental?: () => readonly AgentProvider[];
  allowed: ReadonlySet<string>;
}) {
  const providers = [
    ...options.builtins,
    ...(options.pluginSystem ? (options.experimental?.() ?? []) : []),
  ];
  const registry = createPluginRegistry(providers);
  const available = new Map<string, AgentProvider>();
  for (const provider of providers) {
    validateAgentProvider(provider, options.integrations);
    const name = provider.definition.name;
    const builtin = options.builtins.includes(provider);
    if (
      name.length > 64 ||
      name === "constructor" ||
      name === "grok" ||
      builtin !== SUPPORTED_AGENTS.some((id) => id === name)
    )
      throw new Error(`Invalid or reserved agent provider "${name}".`);
    if (builtin || options.allowed.has(name)) available.set(name, provider);
  }
  return {
    labels: () => new Map([...available].map(([name, p]) => [name, p.label])),
    list: () => registry.list().filter(({ name }) => available.has(name)),
    find: (id: string) => available.get(id),
    resolve(id: string) {
      const provider = available.get(id);
      if (!provider) throw new Error("Unknown or disallowed agent provider.");
      return provider;
    },
  };
}

export { createClaudeProvider, createCodexProvider, createOpencodeProvider };
export { checkClaudeToken } from "../../packages/plugin-claude/src/plugin";

export { createGoogleAiPlanProvider } from "../../packages/plugin-opencode/src/google-ai-plan";
export function builtinAgentProviders(
  now = Date.now,
  check?: (token: string) => Promise<boolean>,
  request?: (url: string, init?: RequestInit) => Promise<Response>,
): AgentProvider[] {
  return [
    createClaudeProvider(now, check, request),
    createCodexProvider(undefined, now, request),
    createOpencodeProvider(undefined, now, request),
  ];
}
export { boatCatalogue, exeDevCatalogue, hetznerCatalogue };

export {
  runVmProviderContract,
  vmCapabilityProblem,
  type VmProviderContract,
  type VmProviderContractFixture,
} from "./vm-provider-contract";
export { BUNDLED_PLUGINS, MOVED_PLUGINS, SHIPPED_PLUGIN_IDS } from "./shipped";
export type { MovedPlugin } from "./shipped";
export type * from "./stage-api";
export { missingStageNeeds } from "./stage-needs";
export type { SetupVmPlugin, VmProviderPlugin, VmSnapshots } from "./vm-api";
export {
  checkPluginInputs,
  pluginInputOutdated,
  validatePluginInput,
  resolvePluginInputs,
  safeStageConfig,
  PluginConfigError,
  type PluginInputs,
} from "./configuration";

export {
  githubIssuesDefinition,
  githubIssuesTracker,
} from "../../packages/plugin-github-issues/src/plugin";
export type { RepositoryTracker, RepositoryTrackerOptions } from "./api";

export type PreparedVmAdapter = ReturnType<typeof createBoatVmPlugin>["adapter"];

export function shippedVmProviders() {
  return [
    {
      id: exeDevVmDefinition.name,
      ...exeDevVmDefinition.vm,
      key: vmKeyOf(exeDevVmDefinition),
      catalogue: exeDevCatalogue,
    },
    {
      id: boatVmDefinition.name,
      ...boatVmDefinition.vm,
      key: vmKeyOf(boatVmDefinition),
      catalogue: boatCatalogue,
    },
    {
      id: hetznerVmDefinition.name,
      ...hetznerVmDefinition.vm,
      key: vmKeyOf(hetznerVmDefinition),
      catalogue: hetznerCatalogue(),
      allocationLedger: true,
    },
  ] as const;
}

type VmProviderExceptions = Readonly<{
  keyName?: string;
  bareSnapshotScope?: true;
  deletedOnStop?: string;
}>;

/* Security: Names that stored keys and account-wide snapshots already use must stay, or Paws loses track of them. New providers need no entry. */
const EXCEPTIONS: Readonly<Record<string, VmProviderExceptions>> = {
  [exeDevVmDefinition.name]: { keyName: "exeDev" },
  [boatVmDefinition.name]: {
    bareSnapshotScope: true,
    deletedOnStop: "Turn zero data retention off for the boat account, then try again.",
  },
};

export function vmProviderExceptions(id: string): VmProviderExceptions {
  return Object.hasOwn(EXCEPTIONS, id) ? EXCEPTIONS[id]! : {};
}

/* Why: Their drivers use more of the adapter than an installed plugin has to offer, so they get the adapters the caller made. */
export function builtInVms<Remote>(adapters: { exeDev: Remote; boat: PreparedVmAdapter }) {
  return {
    remoteVms: [
      {
        definition: exeDevVmDefinition,
        catalogue: exeDevCatalogue,
        adapter: adapters.exeDev,
        createWith: (values: Readonly<Record<string, unknown>>) => ({
          runnerImage: values.exeDevImage === true,
          standalone: values.exeDevStandalone === true,
        }),
      },
    ],
    preparedVms: [
      { definition: boatVmDefinition, catalogue: boatCatalogue, adapter: adapters.boat },
    ],
  };
}
