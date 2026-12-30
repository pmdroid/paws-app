import { and, eq, isNull, sql } from "drizzle-orm";
import { agentCredentialCiphertextSteps } from "./agent-account-credentials";
import {
  agentAuthFailureSteps,
  claimAgentAuthSteps,
  readAgentAuthSteps,
  writeAgentAuthSteps,
} from "./agent-auth";
import type { Q, Steps } from "./db";
import { providerKeyAccountsSteps } from "./provider-keys";
import { enqueueRunnerSetupChecksSteps } from "./runner-setup-hold";
import { workspacePluginOffSteps } from "./workspace-plugin-switches";

export const WORKSPACE_KEY_RECHECK_MS = 10 * 60_000;

export function workspaceKeyWaitLine(name: string): string {
  return `Waiting for the workspace's ${name} key. An admin has been told.`;
}

type KeyState = {
  health: "auth-expired" | "ok";
  version: number;
  failures: number;
  reason?: "refused" | "used-up";
  since?: number;
  checkAt?: number;
  // Why: The model that ran out of credit shows best whether the work can go on.
  model?: string;
  passedAt?: number;
};

export type FailedWorkspaceKey = {
  id: string;
  workspaceId: string;
  agent: string;
  provider: string;
  label: string;
  reason: "refused" | "used-up";
  since: number;
  checkAt: number;
  model: string | null;
  raw: string;
};

function workspaceKeyWhere(q: Q) {
  const a = q.t.agentAccount;
  return and(isNull(a.ownerUserId), eq(a.auth, "api_key"), isNull(a.removedAt));
}

export function* isWorkspaceKeySteps(q: Q, accountId: string | undefined): Steps<boolean> {
  if (!accountId) return false;
  const a = q.t.agentAccount;
  const row = yield* q.one(
    q.orm
      .select({ id: a.id })
      .from(a)
      .where(and(eq(a.id, accountId), workspaceKeyWhere(q)))
      .for("no key update"),
  );
  return row !== undefined;
}

// Invariant: False when the failed turn began before the current key was saved or last passed a check.
export function* recordWorkspaceKeyFailureSteps(
  q: Q,
  input: {
    accountId: string;
    usedUp: boolean;
    model?: string | null;
    startedAt: number;
    now: number;
  },
): Steps<boolean> {
  const { accountId, usedUp, startedAt, now } = input;
  const credential = yield* agentCredentialCiphertextSteps(q, accountId);
  if (!credential?.ciphertext || credential.updatedAt > startedAt) return false;
  const raw = yield* readAgentAuthSteps(q, accountId);
  const state = raw ? (JSON.parse(raw) as KeyState) : null;
  const cause: Pick<KeyState, "reason" | "checkAt" | "model"> = {
    reason: usedUp ? "used-up" : "refused",
    checkAt: now + WORKSPACE_KEY_RECHECK_MS,
    ...(usedUp && input.model ? { model: input.model } : {}),
  };
  if (state?.version === credential.version) {
    if (state.health === "auth-expired") {
      /* Why: A key without credit still passes the provider's check, so the recheck of an earlier refusal would release the work. */
      if (usedUp && state.reason === "refused")
        yield* writeAgentAuthSteps(q, accountId, JSON.stringify({ ...state, ...cause }));
      return true;
    }
    if ((state.passedAt ?? 0) > startedAt) return false;
  }
  const failed: KeyState = {
    health: "auth-expired",
    version: credential.version,
    failures: 1,
    since: now,
    ...cause,
  };
  yield* writeAgentAuthSteps(q, accountId, JSON.stringify(failed));
  return true;
}

export function* failedWorkspaceKeysSteps(q: Q, workspaceId?: string): Steps<FailedWorkspaceKey[]> {
  const { agentAccount: a, setting: s } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        id: a.id,
        workspaceId: a.workspaceId,
        agent: a.agent,
        provider: a.signInMethod,
        raw: s.value,
      })
      .from(a)
      .innerJoin(s, eq(s.key, sql`'agent-auth:' || ${a.id}`))
      .where(
        and(
          workspaceKeyWhere(q),
          workspaceId === undefined ? undefined : eq(a.workspaceId, workspaceId),
        ),
      )
      .orderBy(a.signInMethod, a.agent),
  );
  const failed: FailedWorkspaceKey[] = [];
  for (const row of rows) {
    const { reason, since, checkAt, model } = JSON.parse(row.raw) as KeyState;
    // Why: No work uses the key of a provider that isn't installed or is off, so nothing waits for it.
    const provider = q.inference?.providers.find(({ name }) => name === row.provider);
    if (!provider || !reason || since === undefined || checkAt === undefined) continue;
    if (yield* workspacePluginOffSteps(q, row.workspaceId, "inference-provider:" + provider.name))
      continue;
    if (!(yield* agentAuthFailureSteps(q, row.id))) continue;
    failed.push({
      ...row,
      provider: provider.name,
      label: provider.label,
      reason,
      since,
      checkAt,
      model: model ?? null,
    });
  }
  return failed;
}

// Invariant: Takes the next check of a failed key, or null when it is not due or another process took it.
export function* claimWorkspaceKeyCheckSteps(
  q: Q,
  key: FailedWorkspaceKey,
  now: number,
): Steps<string | null> {
  if (key.checkAt > now) return null;
  const state = JSON.parse(key.raw) as KeyState;
  const next = JSON.stringify({ ...state, checkAt: now + WORKSPACE_KEY_RECHECK_MS });
  return (yield* claimAgentAuthSteps(q, key.id, key.raw, next)) ? next : null;
}

export function* workspaceKeyPassedSteps(
  q: Q,
  accountId: string,
  claimed: string,
  passedAt: number,
): Steps<void> {
  const { version } = JSON.parse(claimed) as KeyState;
  const passed: KeyState = { health: "ok", version, failures: 0, passedAt };
  if (yield* claimAgentAuthSteps(q, accountId, claimed, JSON.stringify(passed)))
    yield* enqueueRunnerSetupChecksSteps(q, passedAt);
}

export type WorkspaceProviderKey = {
  state: "ready" | "no-key" | "refused" | "used-up" | "provider-off" | "not-installed";
  // Invariant: Every agent's copy of the workspace's one key, never a member's.
  accountIds: string[];
};

export function* workspaceProviderKeySteps(
  q: Q,
  workspaceId: string,
  provider: string,
): Steps<WorkspaceProviderKey> {
  const owner = { workspaceId, ownerUserId: null };
  const accountIds = (yield* providerKeyAccountsSteps(q, owner, provider)).map(({ id }) => id);
  if (!q.inference?.providers.some(({ name }) => name === provider))
    return { state: "not-installed", accountIds };
  if (yield* workspacePluginOffSteps(q, workspaceId, "inference-provider:" + provider))
    return { state: "provider-off", accountIds };
  let state: WorkspaceProviderKey["state"] = accountIds.length ? "ready" : "no-key";
  for (const id of accountIds) {
    const failed = yield* agentAuthFailureSteps(q, id);
    if (failed && state !== "used-up") state = failed.reason === "used-up" ? "used-up" : "refused";
  }
  return { state, accountIds };
}
