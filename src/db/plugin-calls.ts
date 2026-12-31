import { and, eq, isNull } from "drizzle-orm";
import type { Q } from "./db";

type PluginAnswer = { text: string; isError: boolean };
export type PluginCallStart = {
  key: string;
  workspaceId: string;
  plugin: string;
  tool: string;
  itemId: string;
  now: number;
};

/* Invariant: Only the first call of a key starts. Every later one gets the saved answer, or null while there is none. */
export function* startPluginCallSteps(q: Q, { now, ...call }: PluginCallStart) {
  const { pluginCall } = q.t;
  const started = yield* q.one(
    q.orm
      .insert(pluginCall)
      .values({ ...call, startedAt: now })
      .onConflictDoNothing()
      .returning({ key: pluginCall.key }),
  );
  if (started) return "started";
  const saved = yield* q.one(
    q.orm
      .select({ answer: pluginCall.answer })
      .from(pluginCall)
      .where(eq(pluginCall.key, call.key)),
  );
  return (saved?.answer ?? null) as PluginAnswer | null;
}

export function* endPluginCallSteps(q: Q, key: string, answer: PluginAnswer, now: number) {
  const { pluginCall } = q.t;
  yield* q.exec(
    q.orm
      .update(pluginCall)
      .set({ answer, endedAt: now })
      .where(and(eq(pluginCall.key, key), isNull(pluginCall.endedAt))),
  );
}
