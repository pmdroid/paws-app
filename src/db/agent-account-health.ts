import { recordRunnerAgentUsageSteps, type RunnerAgentUsageReport } from "./runners";
import { enqueueRunnerSetupChecksSteps } from "./runner-setup-hold";
import { agentAuthFailureSteps } from "./agent-auth";
import { and, asc, count, eq, gt, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { JOB_KIND } from "../core";
import { emitJobReady } from "./jobs";
import { jsonField } from "./json-text";
import type { RunnerCodingAgent } from "../runner-protocol";
import { agentCredentialCiphertextSteps } from "./agent-account-credentials";
import { type Q, type Db } from "./db";

export type AccountHealthKind = "quota" | "auth" | "provider" | "model" | "subscription";
export type AccountHealthState =
  | "ok"
  | "low"
  | "exhausted"
  | "auth_required"
  | "restricted"
  | "unsupported_model"
  | "mismatched";
export type AccountHealthSource = "result" | "login_check" | "sign_in" | "resume";

export type AccountHealth = {
  limitsJson?: string | null;
  kind: AccountHealthKind;
  scope: "account" | "binding" | "provider";
  scopeId: string;
  model: string;
  workspaceId: string;
  agent: RunnerCodingAgent;
  state: AccountHealthState;
  source: AccountHealthSource;
  sourceId: string;
  bindingId: string;
  runnerId: string;
  observedAt: number;
  resetsAt: number | null;
  nextCheckAt: number | null;
  failures: number;
  updatedAt: number;
};

export type AccountObservation = {
  bindingId: string;
  source: AccountHealthSource;
  sourceId: string;
  observedAt: number;
  now: number;
  model?: string | null;
} & (
  | { state: "exhausted"; resetsAt: number | null }
  | { state: "low" | "auth_required" | "restricted" }
  | { state: "unsupported_model"; model: string }
  | { state: "ok"; clears: readonly AccountHealthKind[] }
);

export type AccountObservationOutcome = "applied" | "stale" | "duplicate" | "removed";

export const ACCOUNT_RECHECK_BASE_MS = 15 * 60_000;
export const ACCOUNT_RECHECK_MAX_MS = 4 * 60 * 60_000;
export const ACCOUNT_RESET_SLACK_MS = 60_000;
export const ACCOUNT_MODEL_RECHECK_MS = 6 * 60 * 60_000;

export function accountRecheckDelay(scopeId: string, failures: number): number {
  const exponent = Math.min(Math.max(failures, 1) - 1, 16);
  const delay = Math.min(ACCOUNT_RECHECK_BASE_MS * 2 ** exponent, ACCOUNT_RECHECK_MAX_MS);
  let hash = 2_166_136_261;
  for (const char of `${scopeId}:${failures}`) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }
  return Math.round(delay * (0.8 + ((hash % 4001) / 4000) * 0.4));
}

type Binding = {
  id: string;
  workspaceId: string;
  accountId: string;
  agent: RunnerCodingAgent;
  runnerId: string;
  quotaScope: "account" | "unknown";
  mismatched: number;
  live: number;
};

function* bindingForSteps(q: Q, bindingId: string) {
  const { agentAccount, agentAccountBinding: b, runner } = q.t;
  const found = yield* q.one(
    q.orm
      .select({
        id: b.id,
        workspaceId: b.workspaceId,
        accountId: b.accountId,
        agent: b.agent,
        runnerId: b.runnerId,
        quotaScope: b.quotaScope,
        mismatched: sql<number>`CASE WHEN EXISTS (SELECT 1 FROM ${q.t.agentAccountHealth}
          WHERE ${q.t.agentAccountHealth.kind}='subscription'
          AND ${q.t.agentAccountHealth.scopeId}=${b.id}) THEN 1 ELSE 0 END`.mapWith(Number),
        live: sql<number>`CASE WHEN ${b.removedAt} IS NULL AND ${agentAccount.removedAt} IS NULL
          AND ${agentAccount.enabled}=1 AND ${runner.revokedAt} IS NULL
          AND ${runner.status}<>'revoked' THEN 1 ELSE 0 END`.mapWith(Number),
      })
      .from(b)
      .innerJoin(agentAccount, eq(agentAccount.id, b.accountId))
      .innerJoin(runner, eq(runner.id, b.runnerId))
      .where(eq(b.id, bindingId)),
  );
  return (found as Binding | undefined) ?? null;
}

function scopeOf(binding: Binding, kind: AccountHealthKind) {
  if (kind === "provider")
    return { scope: "provider" as const, scopeId: `${binding.workspaceId}:${binding.agent}` };
  if (kind === "auth" || kind === "subscription")
    return { scope: "binding" as const, scopeId: binding.id };
  return binding.quotaScope === "account" && !binding.mismatched
    ? { scope: "account" as const, scopeId: binding.accountId }
    : { scope: "binding" as const, scopeId: binding.id };
}

function* rowSteps(q: Q, kind: AccountHealthKind, scopeId: string, model: string) {
  const { agentAccountHealth: health } = q.t;
  const found = yield* q.one(
    q.orm
      .select()
      .from(health)
      .where(and(eq(health.kind, kind), eq(health.scopeId, scopeId), eq(health.model, model))),
  );
  return (found as AccountHealth | undefined) ?? null;
}

const KIND: Record<Exclude<AccountHealthState, "ok">, AccountHealthKind> = {
  low: "quota",
  exhausted: "quota",
  auth_required: "auth",
  restricted: "provider",
  unsupported_model: "model",
  mismatched: "subscription",
};

export function* recordAccountObservationSteps(q: Q, observation: AccountObservation) {
  const { agentAccountHealth: health } = q.t;
  const binding = yield* bindingForSteps(q, observation.bindingId);
  if (!binding) throw new Error("Agent account binding is unavailable");
  const kinds: readonly AccountHealthKind[] =
    observation.state === "ok"
      ? observation.clears.filter((kind) => kind !== "model" || observation.model)
      : [KIND[observation.state]];
  const outcomes: Partial<Record<AccountHealthKind, AccountObservationOutcome>> = {};
  const failure = observation.state !== "ok" && observation.state !== "low";
  for (const kind of kinds) {
    if (observation.state === "ok" && !binding.live) {
      outcomes[kind] = "removed";
      continue;
    }
    const { scope, scopeId } = scopeOf(binding, kind);
    const model = kind === "model" ? (observation.model ?? "") : "";
    const current = yield* rowSteps(q, kind, scopeId, model);
    if (current?.sourceId === observation.sourceId) {
      outcomes[kind] = "duplicate";
      continue;
    }
    if (
      current &&
      (observation.observedAt < current.observedAt ||
        (observation.observedAt === current.observedAt && !failure))
    ) {
      outcomes[kind] = "stale";
      continue;
    }
    const state = observation.state;
    const failures = failure ? (current?.state === state ? current.failures : 0) + 1 : 0;
    const resetsAt = state === "exhausted" ? observation.resetsAt : null;
    const nextCheckAt =
      state === "auth_required"
        ? null
        : state === "unsupported_model"
          ? observation.observedAt + ACCOUNT_MODEL_RECHECK_MS
          : resetsAt !== null
            ? resetsAt + ACCOUNT_RESET_SLACK_MS
            : failure
              ? observation.observedAt + accountRecheckDelay(scopeId, failures)
              : observation.observedAt;
    const update = {
      scope,
      state,
      source: observation.source,
      sourceId: observation.sourceId,
      bindingId: binding.id,
      runnerId: binding.runnerId,
      observedAt: observation.observedAt,
      resetsAt,
      nextCheckAt,
      failures: Math.min(failures, 1000),
      updatedAt: observation.now,
    };
    yield* q.exec(
      q.orm
        .insert(health)
        .values({
          kind,
          scopeId,
          model,
          workspaceId: binding.workspaceId,
          agent: binding.agent,
          ...update,
        })
        .onConflictDoUpdate({ target: [health.kind, health.scopeId, health.model], set: update }),
    );
    outcomes[kind] = "applied";
    if (kind === "quota" && current?.state === "exhausted" && state !== "exhausted")
      yield* wakeUsageLimitWaitsSteps(q, binding.agent, observation.now);
  }
  if (observation.state === "ok" && Object.values(outcomes).includes("applied"))
    yield* enqueueRunnerSetupChecksSteps(q, observation.now, { runnerId: binding.runnerId });
  return outcomes;
}

export async function recordAccountObservation(
  store: Db,
  observation: AccountObservation,
): Promise<Partial<Record<AccountHealthKind, AccountObservationOutcome>>> {
  const outcomes = await store.transaction((q) => recordAccountObservationSteps(q, observation));
  if (outcomes.quota === "applied") emitJobReady(store);
  return outcomes;
}

export function* wakeUsageLimitWaitsSteps(q: Q, agent: string, now: number) {
  const { job } = q.t;
  yield* q.exec(
    q.orm
      .update(job)
      .set({ runAt: now })
      .where(
        and(
          eq(job.status, "pending"),
          inArray(job.queue, [JOB_KIND.resume, JOB_KIND.reverify]),
          eq(jsonField(job.payload, "usageLimitAgent"), agent),
          gt(job.runAt, now),
        ),
      ),
  );
}

/** When to look again at the quota limit a command's result recorded. */
export function* quotaRecheckAtSteps(q: Q, commandId: string, workspaceId: string) {
  const { agentAccountHealth: h } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ at: h.nextCheckAt })
      .from(h)
      .where(and(eq(h.kind, "quota"), eq(h.sourceId, commandId), eq(h.workspaceId, workspaceId))),
  );
  return row?.at ?? null;
}

export function* bindingAccountHealthSteps(q: Q, bindingId: string, model?: string | null) {
  const binding = yield* bindingForSteps(q, bindingId);
  if (!binding) return [];
  const found: AccountHealth[] = [];
  const failure = yield* agentAuthFailureSteps(q, binding.accountId);
  if (failure)
    found.push({
      kind: "auth",
      scope: "account",
      scopeId: binding.accountId,
      model: "",
      workspaceId: binding.workspaceId,
      agent: binding.agent,
      state: "auth_required",
      source: "login_check",
      sourceId: "control-plane-refresh",
      bindingId,
      runnerId: binding.runnerId,
      observedAt: failure.updatedAt,
      updatedAt: failure.updatedAt,
      resetsAt: null,
      nextCheckAt: binding.agent === "claude" ? null : (failure.retryAt ?? null),
      failures: failure.failures,
    });
  for (const kind of ["provider", "auth", "subscription", "model", "quota"] as const) {
    if (kind === "model" && !model) continue;
    const health = yield* rowSteps(
      q,
      kind,
      scopeOf(binding, kind).scopeId,
      kind === "model" ? model! : "",
    );
    if (!health) continue;
    if (kind === "auth" && health.state === "auth_required") {
      const credential = yield* agentCredentialCiphertextSteps(q, binding.accountId);
      if (credential && credential.ciphertext !== "" && credential.updatedAt > health.observedAt)
        continue;
    }
    found.push(health);
  }
  return found;
}

export async function bindingAccountHealth(
  store: Db,
  bindingId: string,
  model?: string | null,
): Promise<AccountHealth[]> {
  return store.run((q) => bindingAccountHealthSteps(q, bindingId, model));
}

/** Attempts still running on the binding's account (or the binding itself) that began at or after `since`. */
export function* accountAttemptsInFlightSteps(
  q: Q,
  bindingId: string,
  since: number,
  scope: "account" | "binding",
) {
  const { agentAccountBinding: b, retroDispatch: d, runnerCommandAccount: c } = q.t;
  const u = q.t.runnerExecutionUsage;
  const owned = scope === "account" ? eq(c.accountId, b.accountId) : eq(c.bindingId, b.id);
  const usage = yield* q.one(
    q.orm
      .select({ count: count() })
      .from(u)
      .innerJoin(c, eq(c.commandId, u.commandId))
      .innerJoin(b, eq(b.id, bindingId))
      .where(and(isNull(u.endedAt), gte(u.startedAt, since), owned)),
  );
  const retros = yield* q.one(
    q.orm
      .select({ count: count() })
      .from(d)
      .innerJoin(c, eq(c.commandId, d.commandId))
      .innerJoin(b, eq(b.id, bindingId))
      .where(and(isNull(d.releasedAt), gte(d.createdAt, since), owned)),
  );
  return (usage?.count ?? 0) + (retros?.count ?? 0);
}

export function* resumeAccountHealthNowSteps(
  q: Q,
  agent: string,
  runnerId: string | null,
  now: number,
  accountId?: string,
) {
  const { agentAccountHealth: health, agentAccountBinding: b } = q.t;
  const exhausted = and(eq(health.kind, "quota"), eq(health.state, "exhausted"));
  yield* q.exec(
    q.orm
      .update(health)
      .set({ nextCheckAt: now, updatedAt: now })
      .where(
        and(
          eq(health.agent, agent),
          accountId === undefined
            ? and(exhausted, gt(health.nextCheckAt, now))
            : and(
                or(exhausted, and(eq(health.kind, "auth"), eq(health.state, "auth_required"))),
                or(isNull(health.nextCheckAt), gt(health.nextCheckAt, now)),
                or(
                  eq(health.scopeId, accountId),
                  inArray(
                    health.scopeId,
                    q.orm.select({ id: b.id }).from(b).where(eq(b.accountId, accountId)),
                  ),
                ),
              ),
          runnerId === null ? undefined : eq(health.runnerId, runnerId),
        ),
      ),
  );
}

export function* resumeAccountCredentialSteps(q: Q, accountId: string, now: number) {
  const { agentAccount: a, agentAccountBinding: b, runnerAgentPolicy: p } = q.t;
  const account = yield* q.one(q.orm.select({ agent: a.agent }).from(a).where(eq(a.id, accountId)));
  if (!account) return;
  yield* resumeAccountHealthNowSteps(q, account.agent, null, now, accountId);
  yield* q.exec(
    q.orm
      .update(p)
      .set({ cooldownUntil: 0 })
      .where(
        and(
          eq(p.agent, account.agent),
          gt(p.cooldownUntil, 0),
          inArray(
            p.runnerId,
            q.orm
              .select({ id: b.runnerId })
              .from(b)
              .where(and(eq(b.accountId, accountId), isNull(b.removedAt))),
          ),
        ),
      ),
  );
}

export function* quotaCheckedAtSteps(q: Q) {
  const { agentAccountHealth: h } = q.t;
  const checked = new Map<string, number>();
  const rows = yield* q.all(
    q.orm
      .select({ agent: h.agent, observedAt: h.observedAt, limitsJson: h.limitsJson })
      .from(h)
      .where(eq(h.kind, "quota")),
  );
  for (const row of rows) {
    const reading = Number(row.limitsJson ? JSON.parse(row.limitsJson).observedAt : 0) || 0;
    const at = Math.max(row.observedAt, reading);
    if (at > (checked.get(row.agent) ?? 0)) checked.set(row.agent, at);
  }
  return checked;
}

export async function resumeAccountHealthNow(
  store: Db,
  agent: string,
  runnerId: string | null,
  now: number,
): Promise<void> {
  await store.run((q) => resumeAccountHealthNowSteps(q, agent, runnerId, now));
}

export function* unsupportedModelsSteps(q: Q, workspaceId: string) {
  const { agentAccountHealth: h } = q.t;
  return yield* q.all(
    q.orm
      .select({ agent: h.agent, model: h.model })
      .from(h)
      .where(and(eq(h.workspaceId, workspaceId), eq(h.state, "unsupported_model"))),
  );
}

const SUBSCRIPTION_RESET_TOLERANCE_MS = 60 * 60_000;

function weeklyReset(limitsJson: string | null, now: number) {
  const limits = limitsJson
    ? (JSON.parse(limitsJson) as { window: string; resetsAt: unknown }[])
    : [];
  const weekly = limits.find((limit) => limit.window === "Weekly")?.resetsAt;
  return typeof weekly === "number" && weekly > now ? weekly : null;
}

export function* recordAccountSubscriptionUsageSteps(q: Q, usage: RunnerAgentUsageReport) {
  const {
    agentAccount,
    agentAccountBinding: b,
    agentAccountHealth: health,
    runnerAgentUsage: u,
    runner,
  } = q.t;
  const accounts = q.orm
    .select({ id: b.accountId })
    .from(b)
    .where(and(eq(b.runnerId, usage.runnerId), eq(b.agent, usage.agent), isNull(b.removedAt)));
  const locked = yield* q.all(
    q.orm
      .select({ id: agentAccount.id })
      .from(agentAccount)
      .where(inArray(agentAccount.id, accounts))
      .orderBy(asc(agentAccount.id))
      .for("no key update"),
  );
  yield* recordRunnerAgentUsageSteps(q, usage);
  if (!locked.length) return;
  const rows = yield* q.all(
    q.orm
      .select({
        id: b.id,
        accountId: b.accountId,
        workspaceId: b.workspaceId,
        runnerId: b.runnerId,
        limitsJson: u.limitsJson,
      })
      .from(b)
      .innerJoin(runner, eq(runner.id, b.runnerId))
      .leftJoin(u, and(eq(u.runnerId, b.runnerId), eq(u.agent, b.agent)))
      .where(
        and(
          inArray(
            b.accountId,
            locked.map(({ id }) => id),
          ),
          isNull(b.removedAt),
          isNull(runner.revokedAt),
          ne(runner.status, "revoked"),
        ),
      )
      .orderBy(asc(b.createdAt), asc(b.id)),
  );
  const byAccount = Map.groupBy(rows, (row) => row.accountId);
  for (const bindings of byAccount.values()) {
    const groups: { reset: number; ids: Set<string> }[] = [];
    for (const binding of bindings) {
      const reset = weeklyReset(binding.limitsJson, usage.observedAt);
      if (reset === null) continue;
      const group = groups.find(
        (found) => Math.abs(found.reset - reset) <= SUBSCRIPTION_RESET_TOLERANCE_MS,
      );
      if (group) group.ids.add(binding.id);
      else groups.push({ reset, ids: new Set([binding.id]) });
    }
    const majority = groups.reduce<(typeof groups)[number] | undefined>(
      (best, group) => (!best || group.ids.size > best.ids.size ? group : best),
      undefined,
    );
    for (const binding of bindings) {
      const reset = weeklyReset(binding.limitsJson, usage.observedAt);
      if (reset === null) continue;
      if (majority?.ids.has(binding.id)) {
        if (majority.ids.size === 1 && groups.length === 1 && bindings.length > 1) continue;
        yield* q.exec(
          q.orm
            .delete(health)
            .where(and(eq(health.kind, "subscription"), eq(health.scopeId, binding.id))),
        );
        continue;
      }
      const marked = yield* q.all(
        q.orm
          .insert(health)
          .values({
            kind: "subscription",
            scope: "binding",
            scopeId: binding.id,
            workspaceId: binding.workspaceId,
            agent: usage.agent,
            state: "mismatched",
            source: "result",
            sourceId: "subscription",
            bindingId: binding.id,
            runnerId: binding.runnerId,
            observedAt: usage.observedAt,
            resetsAt: reset,
            updatedAt: usage.observedAt,
          })
          .onConflictDoNothing()
          .returning({ id: health.scopeId }),
      );
      if (marked.length === 0) continue;
      yield* q.exec(
        q.orm.delete(health).where(and(eq(health.kind, "quota"), eq(health.scopeId, binding.id))),
      );
      yield* q.exec(
        q.orm
          .update(health)
          .set({ scope: "binding", scopeId: binding.id })
          .where(
            and(
              eq(health.kind, "quota"),
              eq(health.scopeId, binding.accountId),
              eq(health.bindingId, binding.id),
            ),
          ),
      );
    }
  }
}
