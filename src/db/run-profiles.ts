import { eq } from "drizzle-orm";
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
