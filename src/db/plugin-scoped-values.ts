import { and, eq, inArray } from "drizzle-orm";
import type { Q } from "./db";
import type { PluginValueScope } from "./schema-pg";

export type { PluginValueScope };

export type PluginScopedKey = {
  workspaceId: string;
  pluginId: string;
  scope: PluginValueScope;
};
export type PluginScopedRow = { id: string; revision: number; values: Record<string, unknown> };

export function* pluginScopedValuesSteps(q: Q, key: PluginScopedKey, ids: readonly string[]) {
  const { pluginScopedValue: v } = q.t;
  if (!ids.length) return [];
  const rows = yield* q.all(
    q.orm
      .select({ id: v.scopeId, revision: v.revision, values: v.values })
      .from(v)
      .where(
        and(
          eq(v.workspaceId, key.workspaceId),
          eq(v.pluginId, key.pluginId),
          eq(v.scope, key.scope),
          inArray(v.scopeId, [...ids]),
        ),
      ),
  );
  return rows as PluginScopedRow[];
}

/* Invariant: Null when someone else saved in between, or when the member left. The lock makes a save and a departure take turns, so no value outlives the membership. */
export function* savePluginScopedValueSteps(
  q: Q,
  key: PluginScopedKey & {
    id: string;
    expectedRevision: number;
    values: PluginScopedRow["values"];
  },
) {
  const { pluginScopedValue: v, workspaceMember: m } = q.t;
  const { workspaceId, pluginId, scope, id: scopeId, expectedRevision, values } = key;
  if (scope === "member") {
    const member = yield* q.one(
      q.orm
        .select({ active: m.active, revokedAt: m.revokedAt })
        .from(m)
        .where(and(eq(m.workspaceId, workspaceId), eq(m.userId, scopeId)))
        .for("update"),
    );
    if (member?.active !== 1 || member.revokedAt !== null) return null;
  }
  const revision = expectedRevision + 1;
  const saved = yield* q.one(
    expectedRevision === 0
      ? q.orm
          .insert(v)
          .values({ workspaceId, pluginId, scope, scopeId, values, revision })
          .onConflictDoNothing()
          .returning({ revision: v.revision })
      : q.orm
          .update(v)
          .set({ values, revision })
          .where(
            and(
              eq(v.workspaceId, workspaceId),
              eq(v.pluginId, pluginId),
              eq(v.scope, scope),
              eq(v.scopeId, scopeId),
              eq(v.revision, expectedRevision),
            ),
          )
          .returning({ revision: v.revision }),
  );
  return saved?.revision ?? null;
}

/* Invariant: False when the new name already has values of its own. Then nothing moves. */
export function* movePluginRepositoryValuesSteps(
  q: Q,
  move: { workspaceId: string; pluginId: string; from: string; to: string },
) {
  const { pluginScopedValue: v } = q.t;
  const key: PluginScopedKey = { ...move, scope: "repository" };
  if ((yield* pluginScopedValuesSteps(q, key, [move.to])).length) return false;
  yield* q.exec(
    q.orm
      .update(v)
      .set({ scopeId: move.to })
      .where(
        and(
          eq(v.workspaceId, move.workspaceId),
          eq(v.pluginId, move.pluginId),
          eq(v.scope, "repository"),
          eq(v.scopeId, move.from),
        ),
      ),
  );
  return true;
}

export function* hasPluginScopedValuesSteps(q: Q, pluginId: string) {
  const { pluginScopedValue: v } = q.t;
  const row = yield* q.one(
    q.orm.select({ id: v.scopeId }).from(v).where(eq(v.pluginId, pluginId)).limit(1),
  );
  return row !== undefined;
}

/* Invariant: Values, scopes and revisions stay. Fails when the new ID already has a row for one of them. */
export function* renamePluginScopedValuesSteps(q: Q, from: string, to: string) {
  const { pluginScopedValue: v } = q.t;
  yield* q.exec(q.orm.update(v).set({ pluginId: to }).where(eq(v.pluginId, from)));
}

export function* deleteMemberPluginValuesSteps(q: Q, workspaceId: string, userId: string) {
  const { pluginScopedValue: v } = q.t;
  yield* q.exec(
    q.orm
      .delete(v)
      .where(and(eq(v.workspaceId, workspaceId), eq(v.scope, "member"), eq(v.scopeId, userId))),
  );
}
