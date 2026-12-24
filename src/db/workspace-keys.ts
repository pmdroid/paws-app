import { and, eq, isNull } from "drizzle-orm";
import { SUPPORTED_AGENTS, ulid } from "../core";
import { workspaceMemberUsableWhere } from "./workspace";
import { removeAgentAccountSteps } from "./agent-accounts";
import { agentCredentialCiphertextSteps } from "./agent-account-credentials";
import type { Q, Steps } from "./db";

export function* workspaceKeyAccountsSteps(q: Q, workspaceId: string) {
  const a = q.t.agentAccount;
  return yield* q.all(
    q.orm
      .select({ id: a.id, agent: a.agent })
      .from(a)
      .where(
        and(
          eq(a.workspaceId, workspaceId),
          isNull(a.ownerUserId),
          eq(a.auth, "api_key"),
          isNull(a.removedAt),
        ),
      )
      .orderBy(a.agent),
  );
}

// Invariant: Key edits and a change of who pays take this lock, so neither can miss the other.
export function* lockWorkspaceKeysSteps(q: Q, workspaceId: string): Steps<void> {
  const w = q.t.workspace;
  yield* q.one(
    q.orm.select({ id: w.id }).from(w).where(eq(w.id, workspaceId)).for("no key update"),
  );
}

export function* workspaceKeyVersionsSteps(q: Q, workspaceId: string): Steps<string> {
  const versions: string[] = [];
  for (const { id } of yield* workspaceKeyAccountsSteps(q, workspaceId))
    versions.push(`${id}:${(yield* agentCredentialCiphertextSteps(q, id))?.version ?? 0}`);
  return versions.join();
}

export function* editWorkspaceKeySteps(
  q: Q,
  input: {
    workspaceId: string;
    userId: string;
    agent: (typeof SUPPORTED_AGENTS)[number];
    remove: boolean;
    now: number;
  },
) {
  const { workspaceMember: m, agentAccount: a } = q.t;
  const { workspaceId, userId, agent, now } = input;
  yield* lockWorkspaceKeysSteps(q, workspaceId);
  const admin = yield* q.one(
    q.orm
      .select({ id: m.userId })
      .from(m)
      .where(
        and(
          eq(m.workspaceId, workspaceId),
          eq(m.userId, userId),
          eq(m.role, "admin"),
          workspaceMemberUsableWhere(m),
        ),
      )
      .for("share"),
  );
  if (!admin) return null;
  const matching = (yield* workspaceKeyAccountsSteps(q, workspaceId)).filter(
    (row) => row.agent === agent,
  );
  if (matching.length > 1) throw new Error("Ambiguous workspace account");
  const existing = matching[0];
  if (existing) {
    if (input.remove)
      yield* removeAgentAccountSteps(q, { workspaceId, accountId: existing.id, now });
    return existing;
  }
  if (input.remove) return undefined;
  const id = ulid(now);
  yield* q.exec(
    q.orm.insert(a).values({
      id,
      workspaceId,
      agent,
      ownerUserId: null,
      auth: "api_key",
      label: "Workspace API key",
      createdAt: now,
      updatedAt: now,
    }),
  );
  return { id, agent };
}
