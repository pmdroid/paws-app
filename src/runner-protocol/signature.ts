import { legacyAgent, type RunnerPluginAgentTarget } from "./agents";
import { journalCaught } from "../journal";
import {
  externalProvider,
  sameProvider,
  type RunnerAccountCapability,
  runnerAccountAgentUnsupported,
  runnerCommandAccount,
} from "./accounts";
import { sign, verify, type KeyObject } from "node:crypto";
import type { RunnerAgentCredential } from "./agent-credentials";
import {
  RunnerCommandSchema,
  SignedRunnerCommandSchema,
  type RunnerCommand,
  type SignedRunnerCommand,
} from "./commands";

export type RunnerCommandRejection =
  | "invalid_envelope"
  | "untrusted_key"
  | "invalid_signature"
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
  trustedKeys: ReadonlyMap<string, KeyObject>;
  runnerId: string;
  workspaceId: string;
  now: number;
  allowedRepositories?: readonly string[];
  accountBindings?: ReadonlySet<string>;
  installedPrograms?: readonly import("./agents").RunnerInstalledAgent[];
  providerBindings?: RunnerAccountCapability["bindings"];
  claimCommand: (id: string, expiresAt: number) => boolean;
};

export function signRunnerCommand(input: {
  keyId: string;
  privateKey: KeyObject;
  command: RunnerCommand;
}): SignedRunnerCommand {
  return signPayload(input.keyId, input.privateKey, RunnerCommandSchema.parse(input.command));
}

export function openSignedPayload(
  envelope: unknown,
  trustedKeys: ReadonlyMap<string, KeyObject>,
):
  | { ok: true; bytes: Buffer; payload: unknown; credential?: RunnerAgentCredential }
  | {
      ok: false;
      reason: "invalid_envelope" | "untrusted_key" | "invalid_signature" | "invalid_payload";
    } {
  const parsed = SignedRunnerCommandSchema.safeParse(envelope);
  if (!parsed.success) return { ok: false, reason: "invalid_envelope" };
  const input = parsed.data;
  const key = trustedKeys.get(input.keyId);
  if (!key || key.type !== "public" || key.asymmetricKeyType !== "ed25519") {
    return { ok: false, reason: "untrusted_key" };
  }
  const bytes = Buffer.from(input.payload, "base64url");
  const signature = Buffer.from(input.signature, "base64url");
  if (
    bytes.toString("base64url") !== input.payload ||
    signature.toString("base64url") !== input.signature ||
    signature.length !== 64
  )
    return { ok: false, reason: "invalid_envelope" };
  if (!verify(null, bytes, key, signature)) return { ok: false, reason: "invalid_signature" };
  try {
    return {
      ok: true,
      bytes,
      payload: JSON.parse(bytes.toString("utf8")),
      ...(input.credential ? { credential: input.credential } : {}),
    };
  } catch (caughtError1) {
    journalCaught(caughtError1, "signature.openSignedPayload.parse", null);
    return { ok: false, reason: "invalid_payload" };
  }
}

export function signPayload(
  keyId: string,
  privateKey: KeyObject,
  command: unknown,
): SignedRunnerCommand {
  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Runner command signing requires an Ed25519 private key");
  }
  const bytes = Buffer.from(canonicalJson(command), "utf8");
  return SignedRunnerCommandSchema.parse({
    keyId,
    payload: bytes.toString("base64url"),
    signature: sign(null, bytes, privateKey).toString("base64url"),
  });
}

export function verifyRunnerCommand(
  envelope: unknown,
  context: RunnerCommandVerifier,
): RunnerCommandVerification {
  const opened = openSignedPayload(envelope, context.trustedKeys);
  if (!opened.ok) return opened;
  const { bytes, payload } = opened;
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
  if (!Buffer.from(canonicalJson(command), "utf8").equals(bytes)) {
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
      (opened.credential && !opened.credential.sealed)
    )
      return { ok: false, reason: "unknown_agent" };
    const held = context.providerBindings.find((b) => b.bindingId === command.account?.bindingId);
    const program = command.provider.program;
    const external = externalProvider(command);
    if (
      (held && (held.agent !== agent || !sameProvider(held.provider, external))) ||
      (command.provider.runnerIntegrationId === "plugin"
        ? (external && !opened.credential?.sealed) || !installed(program)
        : !held || program)
    )
      return { ok: false, reason: "unknown_agent" };
  }
  const named = runnerCommandAccount(command);
  if (named?.account.route && (!opened.credential?.sealed || !opened.credential.version))
    return { ok: false, reason: "account_unavailable" };
  if (
    named &&
    (runnerAccountAgentUnsupported(named.agent) ||
      (!opened.credential?.sealed && !context.accountBindings?.has(named.account.bindingId)))
  )
    return { ok: false, reason: "account_unavailable" };
  try {
    if (!context.claimCommand(command.id, command.expiresAt)) {
      return { ok: false, reason: "replayed" };
    }
  } catch (caughtError2) {
    journalCaught(caughtError2, "signature.verifyRunnerCommand.claimCommand", null);
    return { ok: false, reason: "replay_unavailable" };
  }
  return { ok: true, command };
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const object = entry as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(object)
        .sort()
        .map((key) => [key, object[key]]),
    );
  });
}
