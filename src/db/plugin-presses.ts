import { and, desc, eq, inArray, lt } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { pluginPagePress } from "./schema-pg/plugin-packages";

export type PluginPress = typeof pluginPagePress.$inferSelect;

/* Invariant: Only the first request with an ID starts the press, also when two arrive together. */
export function* startPluginPressSteps(q: Q, press: Omit<PluginPress, "result">): Steps<boolean> {
  const { pluginPagePress: p } = q.t;
  const started = yield* q.all(
    q.orm.insert(p).values(press).onConflictDoNothing().returning({ id: p.id }),
  );
  return started.length > 0;
}

const isPress = ({ pluginPagePress: p }: Q["t"], workspaceId: string, id: string) =>
  and(eq(p.workspaceId, workspaceId), eq(p.id, id));

export function* pluginPressSteps(
  q: Q,
  workspaceId: string,
  id: string,
): Steps<PluginPress | null> {
  const { pluginPagePress: p } = q.t;
  return (
    (yield* q.one(
      q.orm
        .select()
        .from(p)
        .where(isPress(q.t, workspaceId, id)),
    )) ?? null
  );
}

export function* finishPluginPressSteps(q: Q, workspaceId: string, id: string, result: object) {
  const { pluginPagePress: p } = q.t;
  yield* q.exec(
    q.orm
      .update(p)
      .set({ result })
      .where(isPress(q.t, workspaceId, id)),
  );
}

export function* pluginRowPressesSteps(q: Q, workspaceId: string, rowId: number, limit: number) {
  const { pluginPagePress: p, workspaceUser: u } = q.t;
  return yield* q.all(
    q.orm
      .select({ button: p.button, result: p.result, at: p.createdAt, person: u.name })
      .from(p)
      .innerJoin(u, eq(u.id, p.userId))
      .where(and(eq(p.workspaceId, workspaceId), eq(p.rowId, rowId)))
      .orderBy(desc(p.createdAt), desc(p.id))
      .limit(limit),
  );
}

export function* expirePluginPressesSteps(q: Q, before: number, limit: number): Steps<number> {
  const { pluginPagePress: p } = q.t;
  const old = q.orm.select({ id: p.id }).from(p).where(lt(p.createdAt, before)).limit(limit);
  const gone = yield* q.all(
    q.orm
      .delete(p)
      .where(and(inArray(p.id, old), lt(p.createdAt, before)))
      .returning({ id: p.id }),
  );
  return gone.length;
}
