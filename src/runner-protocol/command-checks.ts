import { journalCaught } from "../journal";
import {
  commandAgent,
  externalProvider,
  sameProvider,
  type RunnerAccountCapability,
  runnerCommandAccount,
} from "./accounts";
import { canonicalJson, RunnerCommandEnvelopeSchema } from "./command-envelope";
import { RunnerCommandSchema, type RunnerCommand } from "./commands";

export type RunnerCommandRejection =
  | "invalid_envelope"
  | "invalid_payload"
  | "unsupported_closeout_checks"
  | "unknown_agent"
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

/* Security: What the runner's own part for an agent can do. Paws can't change it. */
export type RunnerAgentRules = Readonly<{
  /* Why: The inference protocols that the agent speaks. */
  protocols: readonly string[];
  /* Why: Whether a turn at another inference provider can also run hooks, resume a session and review. */
  fullRoute: boolean;
  /* Why: Whether the agent has a review command, and whether that can use another inference provider. */
  reviews: boolean;
  routedReviews: boolean;
}>;

export type RunnerCommandVerifier = {
  /* Why: `undefined` for an agent that doesn't ship with the runner. */
  agentRules: (agent: string) => RunnerAgentRules | undefined;
  runnerId: string;
  workspaceId: string;
  now: number;
  allowedRepositories?: readonly string[];
  accountBindings?: ReadonlySet<string>;
  installedPrograms?: readonly import("./agents").RunnerInstalledAgent[];
  providerBindings?: RunnerAccountCapability["bindings"];
  claimCommand: (id: string, expiresAt: number) => boolean;
};

function agentCan(rules: RunnerAgentRules, command: RunnerCommand): boolean {
  if (command.type !== "run" && command.type !== "review") return true;
  const review = command.type === "review" ? command.reviewCommand : undefined;
  if (review && !rules.reviews) return false;
  const route = command.account?.route;
  if (!route) return true;
  if (!rules.protocols.includes(route.protocol)) return false;
  if (review) return rules.routedReviews;
  return (
    rules.fullRoute ||
    (command.type === "run" &&
      !command.hooks?.length &&
      !command.resumeSessionId &&
      !command.restoreSession)
  );
}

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
  const agent = commandAgent(command);
  const rules = agent ? context.agentRules(agent) : undefined;
  if (rules && externalProvider(command)) return { ok: false, reason: "unknown_agent" };
  if (rules && !agentCan(rules, command)) return { ok: false, reason: "invalid_payload" };
  if (agent && !rules) {
    const installed = context.installedPrograms?.some(
      (row) => row.agent === agent && row.status === "current",
    );
    if (
      command.type !== "run" ||
      !command.provider ||
      !command.account ||
      !context.providerBindings ||
      (credential && !credential.files)
    )
      return { ok: false, reason: "unknown_agent" };
    const held = context.providerBindings.find((b) => b.bindingId === command.account?.bindingId);
    if (
      (held && (held.agent !== agent || !sameProvider(held.provider, command.provider))) ||
      (command.provider.runnerIntegrationId === "plugin" ? !credential?.files || !installed : !held)
    )
      return { ok: false, reason: "unknown_agent" };
  }
  const named = runnerCommandAccount(command);
  if (named?.account.route && (!credential?.files || !credential.version))
    return { ok: false, reason: "account_unavailable" };
  if (named && !credential?.files && !context.accountBindings?.has(named.account.bindingId))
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
