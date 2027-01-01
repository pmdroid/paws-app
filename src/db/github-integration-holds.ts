import { eq } from "drizzle-orm";
import { type Q } from "./db";
import { lookAgainAt } from "./jobs";

export function* nudgeJobRunAtSteps(q: Q, jobId: number, now: number) {
  const job = q.t.job;
  yield* q.exec(
    q.orm
      .update(job)
      .set({ runAt: lookAgainAt(q, now) })
      .where(eq(job.id, jobId)),
  );
}
