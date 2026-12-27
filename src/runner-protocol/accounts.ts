import { z } from "zod";
import {
  RunnerPluginAgentTargetSchema,
  type RunnerPluginAgentTarget,
  AgentPackageSchema,
  validAgentPackage,
  legacyAgent,
  RunnerAgentIdSchema,
  type RunnerCodingAgent,
} from "./agents";
import type { RunnerCommand } from "./commands";

export const RUNNER_ACCOUNT_PROTOCOL = 1;
export const RUNNER_MEMORY_ACCOUNT_PROTOCOL = 2;
/* Security: a runner reports this only when it gives each OpenCode turn a private in-memory home, so no sign-in reaches the VM's disk. */
export const RUNNER_OPENCODE_MEMORY_PROTOCOL = 3;

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

export const OpenRouterRouteSchema = z.strictObject({
  accountId: id,
  agent: z.enum(["claude", "codex"]),
  method: z.literal("openrouter"),
  revision: z.int().positive(),
  model: z
    .string()
    .max(256)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.+-]*:free$/)
    .refine((model) => !model.includes("..") && !/\/(?:auto|free):free$/i.test(model)),
});
export type OpenRouterRoute = z.infer<typeof OpenRouterRouteSchema>;

export const RunnerAccountSchema = z
  .strictObject({ accountId: id, bindingId: id, route: OpenRouterRouteSchema.optional() })
  .refine(({ accountId, route }) => !route || route.accountId === accountId);

const capability = z.strictObject({
  providerId: RunnerAgentIdSchema,
  implementation: AgentPackageSchema.optional(),
  implementationVersion: z
    .string()
    .max(64)
    .regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/),
  runnerIntegrationId: z.enum(["codex", "plugin"]),
});
export const ProviderCapabilitySchema = capability.refine(
  (cap) =>
    validAgentPackage(cap.providerId, cap.implementation) &&
    (!cap.implementation ||
      (cap.runnerIntegrationId === "plugin" &&
        cap.implementationVersion === cap.implementation.version)),
);
export const ProviderLaunchRefSchema = ProviderCapabilitySchema.safeExtend({
  program: RunnerPluginAgentTargetSchema.optional(),
  settingsSnapshotId: z.string().regex(/^[a-f0-9]{64}$/),
}).refine(
  ({ program, providerId, implementation }) =>
    (!program || program.agent === providerId) &&
    Bun.deepEquals(program?.implementation, implementation),
);
export type ProviderCapability = z.infer<typeof ProviderCapabilitySchema>;
export type ProviderLaunchRef = z.infer<typeof ProviderLaunchRefSchema>;

/* Invariant: An account belongs to a plugin, not to one version of it, so an update keeps it. The exact program is checked against the installed one before it starts. */
export function sameProvider(a: ProviderCapability | undefined, b: ProviderCapability | undefined) {
  if (a?.providerId !== b?.providerId || a?.runnerIntegrationId !== b?.runnerIntegrationId)
    return false;
  if (a?.runnerIntegrationId === "plugin")
    return a.implementation?.package === b?.implementation?.package;
  return (
    a?.implementationVersion === b?.implementationVersion &&
    Bun.deepEquals(a?.implementation, b?.implementation)
  );
}

export const RunnerAccountCapabilitySchema = z.object({
  protocol: z.number().int().min(1).max(1_000),
  bindings: z
    .array(
      z
        .object({
          bindingId: id,
          agent: RunnerAgentIdSchema,
          provider: ProviderCapabilitySchema.optional(),
        })
        .refine((row) => !row.provider || row.provider.providerId === row.agent),
    )
    .max(64)
    .refine(
      (bindings) => new Set(bindings.map((binding) => binding.bindingId)).size === bindings.length,
    ),
});

const ACCOUNT_SUPPORT: Record<RunnerCodingAgent, string | null> = {
  claude: null,
  codex: null,
  grok: null,
  opencode: null,
};

export function runnerAccountAgentUnsupported(agent: string): string | null {
  return legacyAgent(agent)
    ? ACCOUNT_SUPPORT[agent]
    : "This agent has no isolated account support on runners";
}

/* Invariant: An approved Claude, Codex or OpenCode package runs as that agent, with its account home, sign-in and hooks. Only other plugin agents have a provider of their own. */
export function externalProvider(command: RunnerCommand): ProviderLaunchRef | undefined {
  if (command.type !== "run" || command.provider?.implementation) return undefined;
  return command.provider;
}

/* Invariant: The approved package whose programs this command starts, or undefined for the built-in ones. */
export function commandAgentPackage(command: RunnerCommand): RunnerPluginAgentTarget | undefined {
  if (command.type === "run")
    return command.provider?.implementation ? command.provider.program : undefined;
  return "agentPackage" in command ? command.agentPackage : undefined;
}

export function runnerCommandAccount(
  command: RunnerCommand,
): { account: RunnerAccount; agent: RunnerCodingAgent } | null {
  if (externalProvider(command)) return null;
  if (!("account" in command) || !command.account) return null;
  const agent =
    "agent" in command ? command.agent : "profile" in command ? command.profile.agent : null;
  return agent && legacyAgent(agent) ? { account: command.account, agent } : null;
}

export type RunnerAccount = z.infer<typeof RunnerAccountSchema>;
export type RunnerAccountCapability = z.infer<typeof RunnerAccountCapabilitySchema>;

export function runnerAccountEchoed(
  command: { account?: RunnerAccount },
  result: { account?: RunnerAccount },
): boolean {
  if (!command.account || !result.account) return !command.account && !result.account;
  return (
    command.account.accountId === result.account.accountId &&
    command.account.bindingId === result.account.bindingId &&
    Bun.deepEquals(command.account.route, result.account.route)
  );
}
