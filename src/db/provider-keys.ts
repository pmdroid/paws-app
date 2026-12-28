import { and, asc, eq, isNull, max, ne, or } from "drizzle-orm";
import { ulid } from "../core";
import { OLD_KEY_METHOD, removeAgentAccountSteps } from "./agent-accounts";
import type { Q, Steps } from "./db";

/* Invariant: A null owner is the workspace itself. */
export type KeyOwner = { workspaceId: string; ownerUserId: string | null };

function ownedKeys(q: Q, { workspaceId, ownerUserId }: KeyOwner) {
  const a = q.t.agentAccount;
  return and(
    eq(a.workspaceId, workspaceId),
    ownerUserId === null ? isNull(a.ownerUserId) : eq(a.ownerUserId, ownerUserId),
    eq(a.auth, "api_key"),
    isNull(a.removedAt),
  );
}

export type ProviderKeyAccount = { id: string; agent: string; provider: string; label: string };

export function* providerKeyAccountsSteps(
  q: Q,
  owner: KeyOwner,
  provider?: string,
): Steps<ProviderKeyAccount[]> {
  const a = q.t.agentAccount;
  const rows = yield* q.all(
    q.orm
      .select({ id: a.id, agent: a.agent, provider: a.signInMethod, label: a.label })
      .from(a)
      .where(
        and(
          ownedKeys(q, owner),
          provider === undefined
            ? ne(a.signInMethod, OLD_KEY_METHOD)
            : eq(a.signInMethod, provider),
        ),
      )
      .orderBy(asc(a.agent), asc(a.id)),
  );
  return rows.map((row) => ({ ...row, provider: row.provider! }));
}

export function* oldKeyAccountsSteps(q: Q, owner: KeyOwner) {
  const a = q.t.agentAccount;
  return yield* q.all(
    q.orm
      .select({ id: a.id, agent: a.agent, label: a.label })
      .from(a)
      .where(
        and(ownedKeys(q, owner), or(eq(a.signInMethod, OLD_KEY_METHOD), isNull(a.signInMethod))),
      )
      .orderBy(asc(a.agent), asc(a.id)),
  );
}

/* Why: Every owner of a saved key, so an agent installed later gets the key at the next start. */
export function* providerKeyOwnersSteps(q: Q): Steps<(KeyOwner & { provider: string })[]> {
  const a = q.t.agentAccount;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({
        workspaceId: a.workspaceId,
        ownerUserId: a.ownerUserId,
        provider: a.signInMethod,
      })
      .from(a)
      .where(and(eq(a.auth, "api_key"), isNull(a.removedAt), ne(a.signInMethod, OLD_KEY_METHOD))),
  );
  return rows.map((row) => ({ ...row, provider: row.provider! }));
}

export function* addProviderKeyAccountSteps(
  q: Q,
  input: KeyOwner & { agent: string; provider: string; label: string; now: number },
): Steps<string> {
  const a = q.t.agentAccount;
  const { workspaceId, ownerUserId, agent, provider, now } = input;
  const taken = new Set(
    (yield* q.all(
      q.orm
        .select({ label: a.label })
        .from(a)
        .where(
          and(
            eq(a.workspaceId, workspaceId),
            ownerUserId === null ? isNull(a.ownerUserId) : eq(a.ownerUserId, ownerUserId),
            eq(a.agent, agent),
            isNull(a.removedAt),
          ),
        ),
    )).map((row) => row.label.toLowerCase()),
  );
  const base = input.label.slice(0, 70);
  let label = base;
  for (let n = 2; taken.has(label.toLowerCase()); n++) label = `${base} ${n}`;
  const last = yield* q.one(
    q.orm
      .select({ position: max(a.position) })
      .from(a)
      .where(and(eq(a.workspaceId, workspaceId), eq(a.agent, agent))),
  );
  const id = ulid(now);
  yield* q.exec(
    q.orm.insert(a).values({
      id,
      workspaceId,
      ownerUserId,
      agent,
      label,
      auth: "api_key",
      signInMethod: provider,
      position: Number(last?.position ?? 0) + 1,
      createdAt: now,
      updatedAt: now,
    }),
  );
  return id;
}

export function* removeProviderKeySteps(
  q: Q,
  input: KeyOwner & { provider: string; now: number },
): Steps<number> {
  const rows = yield* providerKeyAccountsSteps(q, input, input.provider);
  for (const { id } of rows)
    yield* removeAgentAccountSteps(q, {
      workspaceId: input.workspaceId,
      accountId: id,
      now: input.now,
    });
  return rows.length;
}
