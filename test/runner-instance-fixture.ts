import { eq } from "drizzle-orm";
import {
  heartbeatInstanceSteps,
  registerInstance,
  RUNNER_RESERVATION_MS,
  type Db,
} from "../src/db";

export async function runnerFixtureInstance(db: Db, now = Date.now()) {
  return (await registerInstance(db, { role: "worker", host: "fixture", version: null, now })).id;
}

export async function advanceRunnerFixtureInstance(db: Db, instanceId: string, now: number) {
  await db.transaction(function* (q) {
    yield* heartbeatInstanceSteps(q, instanceId, now);
    const claim = q.t.runnerReservation;
    yield* q.exec(
      q.orm
        .update(claim)
        .set({ expiresAt: now + RUNNER_RESERVATION_MS })
        .where(eq(claim.instanceId, instanceId)),
    );
  });
}
