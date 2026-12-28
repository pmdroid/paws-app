import {
  agentCredentialCiphertextSteps,
  agentCredentialSecretJoin,
} from "./agent-account-credentials";
import { and, eq, inArray, isNotNull, isNull, like, ne, or, sql } from "drizzle-orm";
import { legacyAgent } from "../runner-protocol";
import { agentIdProblem } from "./agent-id";
import { AgentAccountError } from "./agent-accounts";
import { readSettingForUpdateSteps, readSettingSteps, updateSettingSteps } from "./settings";
import type { Q, Steps } from "./db";
const key = (id: string) => `agent-auth:${id}`;
export function* deviceAccountSteps(q: Q, workspaceId: string, id: string): Steps<string> {
  const a = q.t.agentAccount;
  const row = yield* q.one(
    q.orm
      .select({ agent: a.agent })
      .from(a)
      .where(and(eq(a.id, id), eq(a.workspaceId, workspaceId), isNull(a.removedAt))),
  );
  if (!row || agentIdProblem(q, row.agent, "active"))
    throw new AgentAccountError("not_found", "Device sign-in account is unavailable");
  return row.agent;
}
export function* readAgentAuthSteps(q: Q, id: string, lock = false) {
  return yield* (lock ? readSettingForUpdateSteps : readSettingSteps)(q, key(id));
}
export function* writeAgentAuthSteps(q: Q, id: string, value: string) {
  yield* updateSettingSteps(q, key(id), () => value);
}
export function* claimAgentAuthSteps(
  q: Q,
  id: string,
  before: string,
  after: string,
): Steps<boolean> {
  const s = q.t.setting;
  const rows = yield* q.all(
    q.orm
      .update(s)
      .set({ value: after })
      .where(and(eq(s.key, key(id)), eq(s.value, before)))
      .returning({ key: s.key }),
  );
  return rows.length === 1;
}
export function* listAgentAuthSteps(q: Q) {
  const s = q.t.setting;
  const a = q.t.agentAccount;
  const rows = yield* q.all(
    q.orm
      .select({ id: a.id, agent: a.agent, value: s.value, signInMethod: a.signInMethod })
      .from(a)
      .innerJoin(s, eq(s.key, sql`'agent-auth:' || ${a.id}`))
      .where(isNull(a.removedAt)),
  );
  return rows.filter((row) => !agentIdProblem(q, row.agent, "active"));
}
export function* accountsWithoutMethodSteps(q: Q) {
  const { agentAccount: a, agentAccountCredential: c, secret: s } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: a.id, agent: a.agent, auth: a.auth, owner: a.ownerUserId })
      .from(a)
      .innerJoin(c, eq(c.accountId, a.id))
      .innerJoin(s, agentCredentialSecretJoin(q))
      .where(and(isNull(a.signInMethod), isNull(a.removedAt), ne(s.ciphertext, ""))),
  );
  return rows.filter((row) => !agentIdProblem(q, row.agent, "active"));
}
/* Why: Claude never has a renewal state in Paws, so only its sign-ins without a method need a look. */
export function* accountsWithoutRenewalSteps(q: Q) {
  const { agentAccount: a, agentAccountCredential: c, secret: s, setting } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: a.id, agent: a.agent, signInMethod: a.signInMethod })
      .from(a)
      .innerJoin(c, eq(c.accountId, a.id))
      .innerJoin(s, agentCredentialSecretJoin(q))
      .leftJoin(setting, eq(setting.key, sql`'agent-auth:' || ${a.id}`))
      .where(
        and(
          isNull(a.removedAt),
          ne(s.ciphertext, ""),
          sql`${a.auth} IS DISTINCT FROM 'api_key'`,
          or(isNull(a.signInMethod), and(ne(a.agent, "claude"), isNull(setting.key))),
        ),
      ),
  );
  return rows.filter((row) => legacyAgent(row.agent) && !agentIdProblem(q, row.agent, "active"));
}
export function* listDeviceAgentAuthSteps(q: Q) {
  const s = q.t.setting;
  const rows = yield* q.all(
    q.orm
      .select({ key: s.key, value: s.value })
      .from(s)
      .where(like(s.key, key("device:%"))),
  );
  return rows.map((row) => ({ id: row.key.slice(key("device:").length), value: row.value }));
}
// Why: Paws looks for sign-ins to renew every minute. The next try is over by then.
const RENEWAL_TRY_MS = 90_000;
/* Invariant: "failure" is a sign-in that the provider refused, so a person signs in again. "outage"
 * is one that the provider didn't renew and whose access ends before the next try. New work waits
 * for that try, and nobody has to sign in again.
 */
export function* agentAuthProblemSteps(q: Q, id: string) {
  const credential = yield* agentCredentialCiphertextSteps(q, id);
  const raw = yield* readAgentAuthSteps(q, id);
  if (!raw || !credential?.ciphertext) return null;
  const state = JSON.parse(raw) as {
    state?: string;
    health?: string;
    version?: number;
    expiresAt?: number;
    retryAt?: number;
    failures: number;
  };
  if (credential.version !== state.version) return null;
  const { retryAt, failures, expiresAt = Infinity } = state;
  const { updatedAt } = credential;
  if (state.health === "auth-expired")
    return { kind: "failure" as const, failures, updatedAt, nextTryAt: retryAt ?? null };
  if (state.state !== "signed-in" || !failures || !retryAt || expiresAt > retryAt) return null;
  return { kind: "outage" as const, failures, updatedAt, nextTryAt: retryAt + RENEWAL_TRY_MS };
}
export function* agentAuthFailureSteps(q: Q, id: string) {
  const problem = yield* agentAuthProblemSteps(q, id);
  return problem?.kind === "failure" ? problem : null;
}
export function* googleSignInAccountSteps(
  q: Q,
  workspaceId: string,
  id: string,
  provider: string | undefined,
) {
  const a = q.t.agentAccount;
  const row = yield* q.one(
    q.orm
      .select({ agent: a.agent, acceptedAt: a.googleTermsAcceptedAt })
      .from(a)
      .where(
        and(
          eq(a.id, id),
          eq(a.workspaceId, workspaceId),
          eq(a.agent, provider ?? ""),
          isNull(a.removedAt),
        ),
      ),
  );
  if (!row)
    throw new AgentAccountError("not_found", "This account does not support a Google AI plan");
  return row;
}
export function* acceptGoogleTermsSteps(
  q: Q,
  input: { workspaceId: string; accountId: string; userId: string; now: number },
  provider: string | undefined,
) {
  yield* googleSignInAccountSteps(q, input.workspaceId, input.accountId, provider);
  const a = q.t.agentAccount;
  yield* q.exec(
    q.orm
      .update(a)
      .set({ googleTermsAcceptedBy: input.userId, googleTermsAcceptedAt: input.now })
      .where(eq(a.id, input.accountId)),
  );
}
export function* setAgentAccountSignInMethodSteps(q: Q, id: string, signInMethod: string | null) {
  const a = q.t.agentAccount;
  yield* q.exec(
    q.orm
      .update(a)
      .set({ signInMethod, modelPin: null, routeRevision: sql`${a.routeRevision} + 1` })
      .where(and(eq(a.id, id), sql`${a.signInMethod} IS DISTINCT FROM ${signInMethod}`)),
  );
}
export function* agentAccountRouteSteps(q: Q, accountId: string, lock = false) {
  const a = q.t.agentAccount;
  const query = q.orm
    .select({
      agent: a.agent,
      auth: a.auth,
      method: a.signInMethod,
      model: a.modelPin,
      revision: a.routeRevision,
    })
    .from(a)
    .where(and(eq(a.id, accountId), isNull(a.removedAt)));
  return (yield* q.one(lock ? query.for("update") : query)) ?? null;
}

export function* setAgentAccountModelSteps(
  q: Q,
  input: { accountId: string; revision: number; model: string; now: number },
) {
  const a = q.t.agentAccount;
  const changed = yield* q.one(
    q.orm
      .update(a)
      .set({
        modelPin: input.model,
        routeRevision: sql`${a.routeRevision} + 1`,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(a.id, input.accountId),
          eq(a.routeRevision, input.revision),
          isNull(a.removedAt),
          isNotNull(a.ownerUserId),
          inArray(a.agent, ["claude", "codex"]),
          eq(a.auth, "api_key"),
          eq(a.signInMethod, "openrouter"),
        ),
      )
      .returning({ id: a.id }),
  );
  return !!changed;
}

export function* agentAccountSignInMethodSteps(q: Q, accountId: string) {
  const a = q.t.agentAccount;
  const row = yield* q.one(
    q.orm.select({ signInMethod: a.signInMethod }).from(a).where(eq(a.id, accountId)),
  );
  return row?.signInMethod ?? null;
}
