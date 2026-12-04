import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { type Q, type Steps } from "./db";

export type FallbackOutcome = "failed" | "handed_over" | "usage_limit";

const MAX_FALLBACK_ATTEMPTS = 256;

export type FallbackHistory = {
  excluded: string[];
  recoveries: number;
  pendingUsage?: string;
  stops?: { where: string; reason: string; category: string | null }[];
};

type FallbackAttempt = {
  runId: string;
  callId: string;
  policyKey: string;
  outcome: FallbackOutcome;
  runnerId: string;
  excludedKey: string;
  failure?: { where: string; reason: string; category: string | null };
  now: number;
};

export function* recordFallbackAttemptSteps(q: Q, input: FallbackAttempt): Steps<boolean> {
  const { run, runFallbackAttempt, runnerCommand, runnerCommandAccount, runnerWork } = q.t;
  if (
    !(yield* q.one(
      q.orm
        .select({ one: sql`1` })
        .from(run)
        .where(eq(run.id, input.runId)),
    ))
  )
    return false;
  const work = yield* q.one(
    q.orm
      .select({ generation: runnerWork.generation })
      .from(runnerWork)
      .where(and(eq(runnerWork.runId, input.runId), eq(runnerWork.runnerId, input.runnerId))),
  );
  const generation = work?.generation ?? 0;
  const account = yield* q.one(
    q.orm
      .select({
        accountId: runnerCommandAccount.accountId,
        bindingId: runnerCommandAccount.bindingId,
      })
      .from(runnerCommand)
      .innerJoin(runnerCommandAccount, eq(runnerCommandAccount.commandId, runnerCommand.id))
      .where(
        and(
          eq(runnerCommand.runId, input.runId),
          eq(runnerCommand.runnerId, input.runnerId),
          eq(runnerCommand.generation, generation),
          inArray(runnerCommand.kind, ["run", "review", "task"]),
        ),
      )
      .orderBy(desc(runnerCommand.ordinal))
      .limit(1),
  );
  const last = yield* q.one(
    q.orm
      .select({
        ordinal: sql<number>`COALESCE(MAX(${runFallbackAttempt.ordinal}),0)`.mapWith(Number),
      })
      .from(runFallbackAttempt)
      .where(
        and(eq(runFallbackAttempt.runId, input.runId), eq(runFallbackAttempt.callId, input.callId)),
      ),
  );
  const ordinal = last!.ordinal + 1;
  if (ordinal > MAX_FALLBACK_ATTEMPTS) return false;
  const inserted = yield* q.all(
    q.orm
      .insert(runFallbackAttempt)
      .values({
        runId: input.runId,
        callId: input.callId,
        ordinal,
        policyKey: input.policyKey,
        outcome: input.outcome,
        runnerId: input.runnerId,
        generation,
        excludedKey: input.excludedKey,
        accountId: account?.accountId ?? null,
        bindingId: account?.bindingId ?? null,
        failure: input.failure ?? null,
        recordedAt: input.now,
      })
      .onConflictDoNothing()
      .returning({ ordinal: runFallbackAttempt.ordinal }),
  );
  return inserted.length > 0;
}

export function* fallbackHistorySteps(
  q: Q,
  runId: string,
  callId: string,
  policyKey: string,
): Steps<FallbackHistory> {
  const { runFallbackAttempt } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        outcome: runFallbackAttempt.outcome,
        policyKey: runFallbackAttempt.policyKey,
        runnerId: runFallbackAttempt.runnerId,
        failure: runFallbackAttempt.failure,
        excludedKey: runFallbackAttempt.excludedKey,
        place: sql<string>`COALESCE(${runFallbackAttempt.accountId}, ${runFallbackAttempt.runnerId})`,
      })
      .from(runFallbackAttempt)
      .where(
        and(
          eq(runFallbackAttempt.runId, runId),
          eq(runFallbackAttempt.callId, callId),
          isNull(runFallbackAttempt.closedAt),
        ),
      )
      .orderBy(asc(runFallbackAttempt.ordinal)),
  );
  const excluded: string[] = [];
  for (const row of rows)
    if (row.policyKey === policyKey && row.excludedKey && !excluded.includes(row.excludedKey))
      excluded.push(row.excludedKey);
  const last = rows.at(-1);
  return {
    excluded,
    ...(last?.outcome === "usage_limit" ? { pendingUsage: last.place } : {}),
    ...(rows.length
      ? {
          stops: rows.map((row) => ({
            where: row.failure?.where ?? row.runnerId,
            reason: row.failure?.reason ?? row.outcome,
            category: row.failure?.category ?? null,
          })),
        }
      : {}),
    recoveries: rows.filter(
      (row, index) =>
        row.outcome !== "usage_limit" ||
        (index + 1 < rows.length && rows[index + 1]!.place !== row.place),
    ).length,
  };
}

export function* closeFallbackAttemptsSteps(
  q: Q,
  runId: string,
  callId: string | null,
  now: number,
): Steps<void> {
  const { runFallbackAttempt } = q.t;
  yield* q.exec(
    q.orm
      .update(runFallbackAttempt)
      .set({ closedAt: now })
      .where(
        and(
          eq(runFallbackAttempt.runId, runId),
          callId === null ? undefined : eq(runFallbackAttempt.callId, callId),
          isNull(runFallbackAttempt.closedAt),
        ),
      ),
  );
}
