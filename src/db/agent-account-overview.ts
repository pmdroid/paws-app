import { providerUsageSteps } from "./account-provider-usage";
import { agentAuthFailureSteps } from "./agent-auth";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { AgentAccountError, listAgentBindingsSteps, OLD_KEY_METHOD } from "./agent-accounts";
import {
  agentCredentialSecretJoin,
  putAgentCredentialSecretSteps,
} from "./agent-account-credentials";
import { enqueueJobSteps } from "./jobs";
import { wakeRunnerSlotWaitsSteps } from "./runner-capacity";
import type { Q, SignInFacts, Steps } from "./db";
import type { RunnerAgentLimit } from "./runners";

export type AgentAccountOverview = {
  id: string;
  agent: string;
  label: string;
  position: number;
  extraUsage: boolean;
  enabled: boolean;
  signingIn: boolean;
  signIn?: { id: string; label: string };
  /* Invariant: Set only on an API key: the provider it belongs to, or the method of a key from before providers. */
  keyMethod?: string;
  noticeAccepted?: true;
  credential: { refreshedAt: number; runner: string | null } | null;
  usage: {
    limits: RunnerAgentLimit[];
    observedAt: number;
    stale?: boolean;
    unavailable?: string;
  } | null;
  allowance?: { reached: boolean; resetsAt: number | null; recheckAt: number | null };
};

function signInView(signIn: SignInFacts | undefined, reached: AgentAccountOverview["allowance"]) {
  if (!signIn?.label) return {};
  const { id, label, quotaRecheckMs } = signIn;
  const allowance = reached ?? { reached: false, resetsAt: null, recheckAt: null };
  return { signIn: { id, label }, ...(quotaRecheckMs === undefined ? {} : { allowance }) };
}

export function* agentAccountOverviewSteps(
  q: Q,
  workspaceId: string,
  now: number,
  // Invariant: Null reads the workspace's own keys, undefined every account.
  ownerUserId?: string | null,
): Steps<AgentAccountOverview[]> {
  const { agentAccount: a, agentAccountCredential: c, secret: s } = q.t;
  const { agentAccountBinding: b, runner, runnerLogin } = q.t;
  const accounts = yield* q.all(
    q.orm
      .select({
        id: a.id,
        agent: a.agent,
        label: a.label,
        position: a.position,
        extraUsage: a.extraUsage,
        enabled: a.enabled,
        auth: a.auth,
        signInMethod: a.signInMethod,
        noticeAcceptedAt: a.googleTermsAcceptedAt,
        signedOut: s.ciphertext,
        refreshedAt: c.updatedAt,
        refreshedBy: c.runnerId,
      })
      .from(a)
      .leftJoin(c, eq(c.accountId, a.id))
      .leftJoin(s, agentCredentialSecretJoin(q))
      .where(
        and(
          eq(a.workspaceId, workspaceId),
          isNull(a.removedAt),
          ownerUserId === undefined
            ? undefined
            : ownerUserId === null
              ? isNull(a.ownerUserId)
              : eq(a.ownerUserId, ownerUserId),
        ),
      )
      .orderBy(asc(a.agent), asc(a.position), asc(a.createdAt), asc(a.id)),
  );
  const ids = accounts.map((row) => row.id);
  if (ids.length === 0) return [];
  const runners = new Map(
    (yield* q.all(
      q.orm
        .select({ id: runner.id, name: runner.name })
        .from(runner)
        .where(eq(runner.workspaceId, workspaceId)),
    )).map((row) => [row.id, row.name]),
  );
  const signingIn = new Set(
    (yield* q.all(
      q.orm
        .select({ accountId: b.accountId })
        .from(runnerLogin)
        .innerJoin(b, eq(b.id, runnerLogin.bindingId))
        .where(
          and(
            inArray(b.accountId, ids),
            inArray(runnerLogin.state, ["starting", "waiting"]),
            gt(runnerLogin.expiresAt, now),
          ),
        ),
    )).map((row) => row.accountId),
  );
  const providerUsage = new Map<string, NonNullable<AgentAccountOverview["usage"]>>();
  for (const id of ids) {
    const stored = yield* providerUsageSteps(q, id);
    if (stored?.limitsJson) providerUsage.set(id, JSON.parse(stored.limitsJson));
  }
  const health = q.t.agentAccountHealth;
  const allowances = new Map<string, NonNullable<AgentAccountOverview["allowance"]>>();
  for (const row of yield* q.all(
    q.orm
      .select({ accountId: b.accountId, resetsAt: health.resetsAt, recheckAt: health.nextCheckAt })
      .from(health)
      .innerJoin(b, eq(b.id, health.bindingId))
      .where(
        and(
          inArray(b.accountId, ids),
          isNull(b.removedAt),
          eq(health.kind, "quota"),
          eq(health.state, "exhausted"),
          gt(health.nextCheckAt, now),
        ),
      ),
  ))
    if ((allowances.get(row.accountId)?.recheckAt ?? 0) <= (row.recheckAt ?? 0))
      allowances.set(row.accountId, {
        reached: true,
        resetsAt: row.resetsAt,
        recheckAt: row.recheckAt,
      });
  const expired = new Set<string>();
  for (const row of accounts) if (yield* agentAuthFailureSteps(q, row.id)) expired.add(row.id);
  const signInOf = ({ agent, auth, signInMethod }: (typeof accounts)[number]) =>
    auth === "api_key" ? undefined : q.signIns?.(agent)?.find(({ id }) => id === signInMethod);
  return accounts.map((row) => ({
    id: row.id,
    agent: row.agent,
    label: row.label,
    position: row.position,
    extraUsage: row.extraUsage === 1,
    enabled: row.enabled === 1,
    signingIn: signingIn.has(row.id),
    ...(row.auth === "api_key" ? { keyMethod: row.signInMethod ?? OLD_KEY_METHOD } : {}),
    ...(row.noticeAcceptedAt === null ? {} : { noticeAccepted: true as const }),
    ...signInView(signInOf(row), allowances.get(row.id)),
    credential:
      row.refreshedAt === null || !row.signedOut || expired.has(row.id)
        ? null
        : {
            refreshedAt: row.refreshedAt,
            runner: row.refreshedBy === null ? null : (runners.get(row.refreshedBy) ?? null),
          },
    usage: providerUsage.get(row.id) ?? null,
  }));
}

function* liveCentralAccountSteps(q: Q, workspaceId: string, accountId: string) {
  const { agentAccount: a } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: a.id, agent: a.agent, ownerUserId: a.ownerUserId })
      .from(a)
      .where(and(eq(a.id, accountId), eq(a.workspaceId, workspaceId), isNull(a.removedAt)))
      .for("update"),
  );
  if (!row) throw new AgentAccountError("not_found", "Agent account is unavailable");
  return row;
}

export function* orderAgentAccountsSteps(
  q: Q,
  input: {
    workspaceId: string;
    agent: string;
    ids: string[];
    now: number;
    ownerUserId?: string;
  },
): Steps<void> {
  const { agentAccount: a } = q.t;
  const current = yield* q.all(
    q.orm
      .select({ id: a.id })
      .from(a)
      .where(
        and(
          eq(a.workspaceId, input.workspaceId),
          eq(a.agent, input.agent),
          sql`${a.auth} IS DISTINCT FROM 'api_key'`,
          isNull(a.removedAt),
          input.ownerUserId === undefined ? undefined : eq(a.ownerUserId, input.ownerUserId),
        ),
      ),
  );
  const known = new Set(current.map((row) => row.id));
  if (
    input.ids.length !== known.size ||
    new Set(input.ids).size !== known.size ||
    input.ids.some((id) => !known.has(id))
  )
    throw new AgentAccountError("invalid", "The order must list each account once");
  for (const [index, id] of input.ids.entries())
    yield* q.exec(
      q.orm
        .update(a)
        .set({ position: index + 1, updatedAt: input.now })
        .where(eq(a.id, id)),
    );
}

export function* setAgentAccountExtraUsageSteps(
  q: Q,
  input: { workspaceId: string; accountId: string; extraUsage: boolean; now: number },
): Steps<boolean> {
  const { agentAccount: a, agentAccountHealth: h } = q.t;
  const row = yield* liveCentralAccountSteps(q, input.workspaceId, input.accountId);
  yield* q.exec(
    q.orm
      .update(a)
      .set({ extraUsage: input.extraUsage ? 1 : 0, updatedAt: input.now })
      .where(eq(a.id, row.id)),
  );
  if (!input.extraUsage) return false;
  const bindings = (yield* listAgentBindingsSteps(q, input.workspaceId, row.id)).filter(
    (binding) => binding.removedAt === null,
  );
  const scopeIds = [row.id, ...bindings.map((binding) => binding.id)];
  const cleared = yield* q.all(
    q.orm
      .update(h)
      .set({ nextCheckAt: input.now, updatedAt: input.now })
      .where(and(eq(h.kind, "quota"), inArray(h.scopeId, scopeIds), eq(h.state, "exhausted")))
      .returning({ scopeId: h.scopeId }),
  );
  if (cleared.length === 0) return false;
  yield* enqueueJobSteps(q, {
    queue: "agent.usage.after-run",
    payload: { accountId: row.id },
    now: input.now,
  });
  for (const binding of bindings) yield* wakeRunnerSlotWaitsSteps(q, binding.runnerId, input.now);
  return true;
}

export function* signOutAgentAccountSteps(
  q: Q,
  input: { workspaceId: string; accountId: string; now: number },
): Steps<void> {
  const row = yield* liveCentralAccountSteps(q, input.workspaceId, input.accountId);
  const { agentAccountCredential: c, agentAccount: a } = q.t;
  const stored = yield* q.one(
    q.orm.select({ version: c.version }).from(c).where(eq(c.accountId, row.id)),
  );
  const signedOut = {
    agent: row.agent,
    ciphertext: "",
    version: (stored?.version ?? 0) + 1,
    updatedAt: input.now,
    runnerId: null,
  };
  yield* q.exec(
    q.orm
      .insert(c)
      .values({ accountId: row.id, ...signedOut })
      .onConflictDoUpdate({ target: c.accountId, set: signedOut }),
  );
  yield* putAgentCredentialSecretSteps(q, row.id, null, input.now);
  yield* q.exec(
    q.orm
      .update(a)
      .set({ signInMethod: null, routeRevision: sql`${a.routeRevision} + 1` })
      .where(eq(a.id, row.id)),
  );
}
