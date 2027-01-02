import {
  workspaceAgent,
  accountAttemptsInFlightSteps,
  accountSlotsInUseSteps,
  bindingAccountHealthSteps,
  bindingReadinessRowSteps,
  runnerHasCapacitySteps,
  RUNNER_FULL,
  type AccountHealth,
  type Q,
  type Steps,
} from "../db";
import {
  RUNNER_MEMORY_ACCOUNT_PROTOCOL,
  type RunnerHelperResult,
  type RunnerResult,
} from "../runner-protocol";
import { RUNNER_ONLINE_MS } from "./eligible";
import { USAGE_LIMIT_RETRY_MS } from "../core";

export type AgentFailureKind = "ok" | "quota" | "auth" | "provider" | "model" | "runner" | "task";

export type AgentFailure = {
  kind: AgentFailureKind;
  quota: { state: "exhausted"; resetsAt: number | null; cooldownUntil: number } | null;
};

export function classifyAgentFailure(input: {
  result?: RunnerResult | RunnerHelperResult;
  failure?: "heartbeat_lost" | "cancelled" | "timeout" | "error";
  now: number;
}): AgentFailure {
  const { result, now } = input;
  const found = (kind: AgentFailureKind): AgentFailure => ({ kind, quota: null });
  if (result?.failureReason === "preparation_failed") return found("runner");
  if (result?.authRequired) return found("auth");
  const failure = result?.agentFailure;
  switch (failure?.kind) {
    case "usage_limit": {
      const { resetsAt: at = null } = failure;
      const resetsAt = at !== null && at >= now ? at : null;
      return {
        kind: "quota",
        quota: {
          state: "exhausted",
          resetsAt,
          cooldownUntil: resetsAt ?? now + USAGE_LIMIT_RETRY_MS,
        },
      };
    }
    case "signed_out":
      return found("auth");
    case "provider":
      return found("provider");
    case "model_missing":
      return found("model");
    case "model_not_listed":
    case "context_too_long":
    case "refusal":
    case "unknown":
    case undefined:
      break;
    default:
      return failure satisfies never;
  }
  if (input.failure && input.failure !== "error") return found("runner");
  if (
    !input.failure &&
    result &&
    result.stopReason === "end_turn" &&
    !result.cancelled &&
    !result.timedOut &&
    !result.errorMessage
  )
    return found("ok");
  return found(input.failure || result?.agentExited === false ? "runner" : "task");
}

export type BindingUnavailableReason =
  | "revoked"
  | "removed"
  | "disabled"
  | "offline"
  | "paused"
  | "busy"
  | "sign-ins-on-disk"
  | "auth-required"
  | "exhausted"
  | "provider-restricted"
  | "unsupported-model"
  | "runtime-unavailable";

export type BindingReadiness =
  | { ready: true; low: boolean; revalidating: boolean }
  | { ready: false; reason: BindingUnavailableReason; until: number | null };

type HealthBlock = { reason: BindingUnavailableReason; until: number | null } | null;

const BLOCKS: Partial<Record<AccountHealth["state"], BindingUnavailableReason>> = {
  exhausted: "exhausted",
  auth_required: "auth-required",
  restricted: "provider-restricted",
  unsupported_model: "unsupported-model",
  runner_fault: "runtime-unavailable",
};

function* healthBlockSteps(
  q: Q,
  binding: string | { accountId: string },
  rows: readonly AccountHealth[],
  now: number,
): Steps<HealthBlock> {
  for (const row of rows) {
    const reason = BLOCKS[row.state];
    if (!reason) continue;
    if (row.nextCheckAt === null || row.nextCheckAt > now)
      return { reason, until: row.nextCheckAt };
    const scope = row.scope === "account" ? "account" : "binding";
    if (
      row.kind !== "provider" &&
      (yield* accountAttemptsInFlightSteps(q, binding, row.observedAt, scope)) > 0
    )
      return { reason, until: null };
  }
  return null;
}

export function* bindingReadinessSteps(
  q: Q,
  input: {
    bindingId: string;
    model?: string | null;
    now: number;
    runnerCapacity?: boolean;
    purpose?: "prepare" | "work" | "helper";
    exceptCommandId?: string;
  },
): Steps<BindingReadiness> {
  const binding = yield* bindingReadinessRowSteps(q, input.bindingId);
  const unavailable = (reason: BindingUnavailableReason, until: number | null = null) =>
    ({ ready: false, reason, until }) as const;
  if (!binding) return unavailable("removed");
  if (binding.revokedAt !== null || binding.status === "revoked") return unavailable("revoked");
  if (binding.bindingRemoved !== null || binding.accountRemoved !== null)
    return unavailable("removed");
  if (!workspaceAgent(q, binding.workspaceId, binding.agent) || binding.enabled !== 1)
    return unavailable("disabled");
  if ((binding.lastSeenAt ?? 0) <= input.now - RUNNER_ONLINE_MS) return unavailable("offline");
  if (!binding.credential) return unavailable("auth-required");
  if (
    binding.isolation === "issue_vm" &&
    (binding.accountProtocol ?? 0) < RUNNER_MEMORY_ACCOUNT_PROTOCOL
  )
    return unavailable("sign-ins-on-disk");
  const rows = yield* bindingAccountHealthSteps(q, input.bindingId, input.model);
  const blocked = yield* accountHealthBlockSteps(
    q,
    input.bindingId,
    rows,
    input.now,
    input.purpose ?? "work",
  );
  if (blocked) return unavailable(blocked.reason, blocked.until);
  if (binding.status !== "active") return unavailable("paused");
  if (
    input.runnerCapacity !== false &&
    !(yield* runnerHasCapacitySteps(q, binding.runnerId, input.now))
  )
    return unavailable("busy");
  if (
    binding.concurrency !== null &&
    (yield* accountSlotsInUseSteps(q, binding.accountId, input.now, input.exceptCommandId)) >=
      binding.concurrency
  )
    return unavailable("busy");
  return {
    ready: true,
    low: rows.some((row) => row.state === "low"),
    revalidating: rows.some((row) => BLOCKS[row.state] !== undefined),
  };
}

export function* accountHealthBlockSteps(
  q: Q,
  binding: string | { accountId: string },
  rows: readonly AccountHealth[],
  now: number,
  purpose: "prepare" | "work" | "helper",
): Steps<HealthBlock> {
  return yield* healthBlockSteps(
    q,
    binding,
    purpose === "prepare" ? rows.filter((row) => row.kind !== "auth") : rows,
    now,
  );
}

export const BINDING_REASON_TEXT: Record<BindingUnavailableReason, string> = {
  revoked: "runner revoked",
  removed: "agent account binding removed",
  disabled: "agent account disabled",
  offline: "runner offline",
  paused: "runner paused",
  busy: RUNNER_FULL,
  "sign-ins-on-disk": "issue VM runner can't keep agent sign-ins in memory only",
  "auth-required": "agent account sign-in needs repair",
  exhausted: "agent account quota cooldown",
  "provider-restricted": "agent provider restricted",
  "unsupported-model": "model unavailable to the agent account",
  "runtime-unavailable": "the agent runtime is unavailable on this runner",
};

export function quotaOnlyRefusal(codes: readonly string[]): boolean {
  return codes.includes("quota_cooldown") && codes.every((code) => code === "quota_cooldown");
}
