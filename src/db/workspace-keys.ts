import { and, eq, isNull } from "drizzle-orm";
import { SUPPORTED_AGENTS, ulid } from "../core";
import { workspaceMemberUsableWhere } from "./workspace";
import { listAgentBindingsSteps, removeAgentAccountSteps } from "./agent-accounts";
import type { Q } from "./db";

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

/** Serialize first writes as well as replacements. No provider requests under this lock. */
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
  const { workspace: w, workspaceMember: m, agentAccount: a } = q.t;
  const { workspaceId, userId, agent, now } = input;
  yield* q.one(
    q.orm.select({ id: w.id }).from(w).where(eq(w.id, workspaceId)).for("no key update"),
  );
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
    const bindings = yield* listAgentBindingsSteps(q, workspaceId, existing.id);
    if (bindings.some((row) => row.removedAt === null))
      throw new Error("Unexpected runner binding");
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
