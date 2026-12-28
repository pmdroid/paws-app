import { legacyAgent, type RunnerPluginAgentTarget } from "./agents";
import { journalCaught } from "../journal";
import {
  externalProvider,
  sameProvider,
  type RunnerAccountCapability,
  runnerAccountAgentUnsupported,
  runnerCommandAccount,
} from "./accounts";
import { canonicalJson, RunnerCommandEnvelopeSchema } from "./command-envelope";
import { RunnerCommandSchema, type RunnerCommand } from "./commands";

export type RunnerCommandRejection =
  | "invalid_envelope"
  | "invalid_payload"
  | "unsupported_closeout_checks"
  | "unknown_agent"
  | "grok_no_longer_supported"
  | "noncanonical_payload"
  | "identity_mismatch"
  | "not_yet_valid"
  | "expired"
  | "repository_denied"
  | "account_unavailable"
  | "replayed"
  | "replay_unavailable";

export type RunnerCommandVerification =
  | { ok: true; command: RunnerCommand }
  | { ok: false; reason: RunnerCommandRejection; repository?: string };

export type RunnerCommandVerifier = {
  runnerId: string;
  workspaceId: string;
  now: number;
  allowedRepositories?: readonly string[];
  accountBindings?: ReadonlySet<string>;
  installedPrograms?: readonly import("./agents").RunnerInstalledAgent[];
  providerBindings?: RunnerAccountCapability["bindings"];
  claimCommand: (id: string, expiresAt: number) => boolean;
};

/* Security: The answer of Paws arrives over TLS. These checks refuse a command that isn't for this runner, is too old, or came before. */
export function checkRunnerCommand(
  input: unknown,
  context: RunnerCommandVerifier,
): RunnerCommandVerification {
  const envelope = RunnerCommandEnvelopeSchema.safeParse(input);
  if (!envelope.success) return { ok: false, reason: "invalid_envelope" };
  const { payload, credential } = envelope.data;
  const result = RunnerCommandSchema.safeParse(payload);
  if (!result.success) {
    const unsupportedCloseoutChecks = result.error.issues.some(
      (issue) => issue.path.length === 1 && issue.path[0] === "closeoutChecks",
    );
    return {
      ok: false,
      reason: unsupportedCloseoutChecks ? "unsupported_closeout_checks" : "invalid_payload",
    };
  }
  const command = result.data;
  if (canonicalJson(command) !== canonicalJson(payload)) {
    return { ok: false, reason: "noncanonical_payload" };
  }
  if (command.runnerId !== context.runnerId || command.workspaceId !== context.workspaceId) {
    return { ok: false, reason: "identity_mismatch" };
  }
  if (!Number.isSafeInteger(context.now) || command.issuedAt > context.now) {
    return { ok: false, reason: "not_yet_valid" };
  }
  if (command.expiresAt <= context.now) return { ok: false, reason: "expired" };
  const target = "repository" in command ? command.repository : undefined;
  const repository =
    command.type === "helper"
      ? command.probe?.repository
      : typeof target === "string"
        ? target
        : target?.id;
  if (
    repository &&
    context.allowedRepositories &&
    !context.allowedRepositories.some(
      (allowed) => allowed.toLowerCase() === repository.toLowerCase(),
    )
  )
    return { ok: false, reason: "repository_denied", repository };
  if (
    ("profile" in command && command.profile?.agent === "grok") ||
    (command.type === "login_check" && command.agent === "grok") ||
    (command.type === "run" && command.restoreSession?.agent === "grok")
  )
    return { ok: false, reason: "grok_no_longer_supported" };
  const agent =
    "profile" in command ? command.profile.agent : "agent" in command ? command.agent : null;
  const installed = (program: RunnerPluginAgentTarget | undefined) =>
    program?.agent === agent &&
    !!context.installedPrograms?.some(
      (a) =>
        a.agent === agent &&
        a.status === "current" &&
        a.version === program.version &&
        Bun.deepEquals(a.implementation, program.implementation) &&
        a.target === program.id,
    );
  if ("agentPackage" in command && command.agentPackage && !installed(command.agentPackage))
    return { ok: false, reason: "unknown_agent" };
  if (agent && (!legacyAgent(agent) || (command.type === "run" && command.provider))) {
    if (
      command.type !== "run" ||
      !command.provider ||
      !command.account ||
      !context.providerBindings ||
      (credential && !credential.files)
    )
      return { ok: false, reason: "unknown_agent" };
    const held = context.providerBindings.find((b) => b.bindingId === command.account?.bindingId);
    const program = command.provider.program;
    const external = externalProvider(command);
    if (
      (held && (held.agent !== agent || !sameProvider(held.provider, external))) ||
      (command.provider.runnerIntegrationId === "plugin"
        ? (external && !credential?.files) || !installed(program)
        : !held || program)
    )
      return { ok: false, reason: "unknown_agent" };
  }
  const named = runnerCommandAccount(command);
  if (named?.account.route && (!credential?.files || !credential.version))
    return { ok: false, reason: "account_unavailable" };
  if (
    named &&
    (runnerAccountAgentUnsupported(named.agent) ||
      (!credential?.files && !context.accountBindings?.has(named.account.bindingId)))
  )
    return { ok: false, reason: "account_unavailable" };
  try {
    if (!context.claimCommand(command.id, command.expiresAt)) {
      return { ok: false, reason: "replayed" };
    }
  } catch (caughtError2) {
    journalCaught(caughtError2, "command-checks.checkRunnerCommand.claimCommand", null);
    return { ok: false, reason: "replay_unavailable" };
  }
  return { ok: true, command };
}
