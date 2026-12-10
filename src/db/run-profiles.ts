import { and, eq, inArray, isNotNull, isNull, notInArray } from "drizzle-orm";
import type { Q, Steps } from "./db";

/**
 * A run's agent profile snapshot and an item's admission labels live in the database, so the
 * instance that takes over a run reads what the instance that started it saved.
 */
export function* saveRunProfileSteps(q: Q, runId: string, snapshot: object, now: number) {
  const { runProfile } = q.t;
  yield* q.exec(
    q.orm
      .insert(runProfile)
      .values({ runId, snapshot, updatedAt: now })
      .onConflictDoUpdate({ target: runProfile.runId, set: { snapshot, updatedAt: now } }),
  );
}

/**
 * Saves a snapshot only when the run exists and has none, so an older copy never replaces a newer
 * one.
 */
export function* insertRunProfileIfMissingSteps(
  q: Q,
  runId: string,
  snapshot: object,
  now: number,
) {
  const { run, runProfile } = q.t;
  const exists = yield* q.one(q.orm.select({ id: run.id }).from(run).where(eq(run.id, runId)));
  if (!exists) return;
  yield* q.exec(
    q.orm
      .insert(runProfile)
      .values({ runId, snapshot, updatedAt: now })
      .onConflictDoNothing({ target: runProfile.runId }),
  );
}

/** The current runs of items that are not finished and have no stored profile. */
export function* currentRunsWithoutProfileSteps(q: Q): Steps<string[]> {
  const { workItem, runProfile } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ runId: workItem.currentRunId })
      .from(workItem)
      .leftJoin(runProfile, eq(runProfile.runId, workItem.currentRunId))
      .where(
        and(
          isNotNull(workItem.currentRunId),
          isNull(runProfile.runId),
          notInArray(workItem.state, ["merged", "completed", "cancelled"]),
        ),
      ),
  );
  return rows.flatMap((row) => (row.runId ? [row.runId] : []));
}

export function* runProfilesSteps(q: Q, runIds: readonly string[]): Steps<Map<string, unknown>> {
  if (runIds.length === 0) return new Map();
  const { runProfile } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ runId: runProfile.runId, snapshot: runProfile.snapshot })
      .from(runProfile)
      .where(inArray(runProfile.runId, [...runIds])),
  );
  return new Map(rows.map((row) => [row.runId, row.snapshot]));
}

export function* getRunProfileSteps(q: Q, runId: string): Steps<unknown | null> {
  const { runProfile } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ snapshot: runProfile.snapshot })
      .from(runProfile)
      .where(eq(runProfile.runId, runId)),
  );
  return row?.snapshot ?? null;
}

export function* saveAdmissionLabelsSteps(
  q: Q,
  itemId: string,
  version: number,
  labels: object | undefined,
) {
  const { admissionLabel } = q.t;
  const values = { version, labels: labels ?? null };
  yield* q.exec(
    q.orm
      .insert(admissionLabel)
      .values({ itemId, ...values })
      .onConflictDoUpdate({ target: admissionLabel.itemId, set: values }),
  );
}

export function* getAdmissionLabelsSteps(
  q: Q,
  itemId: string,
): Steps<{ version: number; labels: unknown } | null> {
  const { admissionLabel } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ version: admissionLabel.version, labels: admissionLabel.labels })
      .from(admissionLabel)
      .where(eq(admissionLabel.itemId, itemId)),
  );
  return row ?? null;
}

export function* itemAllowsGoogleAiPlanSteps(q: Q, itemId: string): Steps<boolean | null> {
  const { workItem, runProfile } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ snapshot: runProfile.snapshot })
      .from(workItem)
      .innerJoin(runProfile, eq(runProfile.runId, workItem.currentRunId))
      .where(eq(workItem.id, itemId)),
  );
  if (!row) return null;
  const config = (
    row.snapshot as {
      repositoryConfig?: { kind?: string; agents?: { google_ai_plan?: boolean } };
    }
  ).repositoryConfig;
  return config?.kind !== "unavailable" && config?.agents?.google_ai_plan !== false;
}
