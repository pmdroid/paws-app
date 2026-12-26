import { requireAgentId } from "./agent-id";
import { and, eq, isNull, lt } from "drizzle-orm";
import type { Q } from "./db";
import { ACCOUNT_RESET_SLACK_MS, wakeUsageLimitWaitsSteps } from "./agent-account-health";
import type { RunnerAgentLimit } from "./runners";
function enabledUsageAccounts(q: Q, id?: string) {
  const a = q.t.agentAccount;
  return q.orm
    .select()
    .from(a)
    .where(and(isNull(a.removedAt), eq(a.enabled, 1), id === undefined ? undefined : eq(a.id, id)));
}

export function* lockUsageAccountSteps(q: Q, id: string) {
  return yield* q.one(enabledUsageAccounts(q, id).for("update"));
}

export function* usageAccountsSteps(q: Q) {
  return yield* q.all(enabledUsageAccounts(q));
}

export function* accountQuotaMetricsSteps(q: Q) {
  const a = enabledUsageAccounts(q).as("enabled_account");
  const h = q.t.agentAccountHealth;
  return yield* q.all(
    q.orm
      .select({ id: a.id, agent: a.agent, limitsJson: h.limitsJson })
      .from(a)
      .innerJoin(h, and(eq(h.scopeId, a.id), eq(h.kind, "quota"), eq(h.model, ""))),
  );
}
export function* providerUsageSteps(q: Q, id: string, lock = false) {
  const h = q.t.agentAccountHealth;
  const query = q.orm
    .select()
    .from(h)
    .where(and(eq(h.scopeId, id), eq(h.kind, "quota"), eq(h.model, "")));
  return yield* q.one(lock ? query.for("update") : query);
}
const UNKNOWN_RESET_RECHECK_MS = 300_000;

function usageRow(
  account: { id: string; workspaceId: string; agent: string; extraUsage?: boolean | number },
  limits: RunnerAgentLimit[],
  now: number,
) {
  const spent = account.extraUsage ? [] : limits.filter((limit) => limit.usedPercent >= 100);
  const resetsAt =
    spent.length === 0 || spent.some((limit) => limit.resetsAt === null)
      ? null
      : Math.max(...spent.map((limit) => limit.resetsAt!));
  const state = spent.length === 0 ? "ok" : "exhausted";
  const nextCheckAt =
    state === "ok"
      ? now
      : resetsAt === null
        ? now + UNKNOWN_RESET_RECHECK_MS
        : resetsAt + ACCOUNT_RESET_SLACK_MS;
  return {
    kind: "quota",
    scope: "account",
    scopeId: account.id,
    model: "",
    workspaceId: account.workspaceId,
    agent: account.agent,
    state,
    source: "login_check",
    sourceId: "provider-usage",
    observedAt: now,
    updatedAt: now,
    resetsAt,
    nextCheckAt,
    limitsJson: JSON.stringify({ limits, observedAt: now, stale: false }),
  };
}

export function* saveProviderUsageSteps(
  q: Q,
  account: Parameters<typeof usageRow>[0],
  limits: RunnerAgentLimit[],
  now: number,
) {
  requireAgentId(q, account.agent);
  const previous = yield* providerUsageSteps(q, account.id, true);
  if (previous && now <= previous.observedAt) return;
  const h = q.t.agentAccountHealth;
  const values = usageRow(account, limits, now);
  const applied = yield* q.one(
    q.orm
      .insert(h)
      .values(values)
      .onConflictDoUpdate({
        target: [h.kind, h.scopeId, h.model],
        set: values,
        setWhere: lt(h.observedAt, now),
      })
      .returning({ scopeId: h.scopeId }),
  );
  if (applied && previous?.state === "exhausted" && values.state === "ok")
    yield* wakeUsageLimitWaitsSteps(q, account.agent, now);
}

export function* staleProviderUsageSteps(
  q: Q,
  account: { id: string; workspaceId: string; agent: string },
  unavailable: string,
  now: number,
) {
  requireAgentId(q, account.agent);
  const previous = yield* providerUsageSteps(q, account.id);
  const h = q.t.agentAccountHealth;
  if (!previous)
    yield* q.exec(
      q.orm
        .insert(h)
        .values({ ...usageRow(account, [], now), observedAt: 0 })
        .onConflictDoNothing(),
    );
  yield* q.exec(
    q.orm
      .update(h)
      .set({
        limitsJson: JSON.stringify({
          ...(previous?.limitsJson
            ? JSON.parse(previous.limitsJson)
            : { limits: [], observedAt: now }),
          stale: true,
          unavailable,
        }),
      })
      .where(and(eq(h.scopeId, account.id), eq(h.kind, "quota"), eq(h.model, ""))),
  );
}
