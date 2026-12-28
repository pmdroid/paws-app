import { z } from "zod";
import { INFERENCE_PROTOCOLS, isInferenceAddress } from "../core";
import { RunnerAgentIdSchema } from "./agents";
import type { RunnerCommand } from "./commands";

export const RUNNER_ACCOUNT_PROTOCOL = 1;
export const RUNNER_MEMORY_ACCOUNT_PROTOCOL = 2;
/* Security: a runner reports this only when it gives each OpenCode turn a private in-memory home, so no sign-in reaches the VM's disk. */
export const RUNNER_OPENCODE_MEMORY_PROTOCOL = 3;

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

export const InferenceRouteSchema = z.strictObject({
  accountId: id,
  agent: RunnerAgentIdSchema,
  provider: z
    .string()
    .max(64)
    .regex(/^[a-z][a-z0-9-]*$/),
  protocol: z.enum(INFERENCE_PROTOCOLS),
  baseUrl: z.string().refine(isInferenceAddress),
  model: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^\s\p{Cc}]+$/u),
  revision: z.int().positive(),
});
export type InferenceRoute = z.infer<typeof InferenceRouteSchema>;

export const RunnerAccountSchema = z
  .strictObject({ accountId: id, bindingId: id, route: InferenceRouteSchema.optional() })
  .refine(({ accountId, route }) => !route || route.accountId === accountId);

export const ProviderCapabilitySchema = z.strictObject({
  providerId: RunnerAgentIdSchema,
  implementationVersion: z
    .string()
    .max(64)
    .regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/),
  /* Why: "plugin" for an agent that brings its own program, else the runner's own agent that runs it. */
  runnerIntegrationId: RunnerAgentIdSchema,
});
export const ProviderLaunchRefSchema = ProviderCapabilitySchema.extend({
  // Invariant: Only an agent that declares settings has a snapshot of them.
  settingsSnapshotId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type ProviderCapability = z.infer<typeof ProviderCapabilitySchema>;
export type ProviderLaunchRef = z.infer<typeof ProviderLaunchRefSchema>;

/* Invariant: An account belongs to a plugin, not to one version of it, so an update keeps it. */
export function sameProvider(a: ProviderCapability | undefined, b: ProviderCapability | undefined) {
  if (a?.providerId !== b?.providerId || a?.runnerIntegrationId !== b?.runnerIntegrationId)
    return false;
  return (
    a?.runnerIntegrationId === "plugin" || a?.implementationVersion === b?.implementationVersion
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

/* Invariant: Only an agent of an installed package has a provider of its own. The runner refuses one for an agent that ships with it. */
export function externalProvider(command: RunnerCommand): ProviderLaunchRef | undefined {
  return command.type === "run" ? command.provider : undefined;
}

/* Invariant: The agent whose program this command starts. */
export function commandAgent(command: RunnerCommand): string | null {
  if (command.type === "login_check") return command.agent;
  return "profile" in command ? command.profile.agent : null;
}

export function runnerCommandAccount(
  command: RunnerCommand,
): { account: RunnerAccount; agent: string } | null {
  if (externalProvider(command)) return null;
  if (!("account" in command) || !command.account) return null;
  const agent = commandAgent(command);
  return agent ? { account: command.account, agent } : null;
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
