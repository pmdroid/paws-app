import { and, eq, inArray } from "drizzle-orm";
import type { HookEvent, WorkspaceHook } from "../core";
import { type Q, type Steps, type Db } from "./db";

export function* listHooksSteps(q: Q) {
  const order = q.t.agentHook.id;
  const rows = yield* q.all(
    q.orm.select().from(q.t.agentHook).orderBy(q.t.agentHook.createdAt, order),
  );
  return rows.map((row): WorkspaceHook => ({
    id: row.id,
    event: row.event as HookEvent,
    matcher: row.matcher,
    command: row.command,
    timeoutSeconds: row.timeoutSeconds,
    agents: row.agents as string[],
  }));
}

export function* saveHookSteps(q: Q, hook: WorkspaceHook, now: number) {
  yield* q.exec(
    q.orm.insert(q.t.agentHook).values({
      id: hook.id,
      event: hook.event,
      matcher: hook.matcher,
      command: hook.command,
      timeoutSeconds: hook.timeoutSeconds,
      agents: hook.agents,
      createdAt: now,
    }),
  );
}

export function* deleteHookSteps(q: Q, id: string) {
  const hook = (yield* listHooksSteps(q)).find((entry) => entry.id === id) ?? null;
  if (hook) yield* q.exec(q.orm.delete(q.t.agentHook).where(eq(q.t.agentHook.id, id)));
  return hook;
}

// Why: Every registered hook, oldest first, so each agent runs them in the order they were added.
export async function listHooks(store: Db): Promise<WorkspaceHook[]> {
  return store.run((q) => listHooksSteps(q));
}

export async function saveHook(store: Db, hook: WorkspaceHook, now: number): Promise<void> {
  await store.run((q) => saveHookSteps(q, hook, now));
}

export type RunHook = { name: string; event: HookEvent };

export type RunHooks = { runnerId: string; hooks: RunHook[]; recordedAt: number };

export function* recordRunHooksSteps(
  q: Q,
  input: { runId: string; runnerId: string; hooks: RunHook[]; at: number },
) {
  const work = q.t.runnerWork;
  yield* q.exec(
    q.orm
      .update(work)
      .set({ hooks: JSON.stringify(input.hooks), setupRecordedAt: input.at })
      .where(and(eq(work.runId, input.runId), eq(work.runnerId, input.runnerId))),
  );
}

export function* runHooksSteps(q: Q, runIds: readonly string[]): Steps<Map<string, RunHooks>> {
  const work = q.t.runnerWork;
  const rows = yield* q.all(
    q.orm
      .select({
        runId: work.runId,
        runnerId: work.runnerId,
        hooks: work.hooks,
        recordedAt: work.setupRecordedAt,
      })
      .from(work)
      .where(inArray(work.runId, [...runIds])),
  );
  return new Map(
    rows.flatMap((row) =>
      row.hooks === null || row.recordedAt === null
        ? []
        : [
            [
              row.runId,
              {
                runnerId: row.runnerId,
                hooks: JSON.parse(row.hooks) as RunHook[],
                recordedAt: row.recordedAt,
              },
            ] as const,
          ],
    ),
  );
}
