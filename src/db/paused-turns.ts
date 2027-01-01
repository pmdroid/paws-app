import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { JOB_KIND } from "../core";
import type { Q, Steps } from "./db";
import { lookAgainAt } from "./jobs";
import { jsonField } from "./json-text";

/* Invariant: Looks at the paused work now. A look that already runs comes back at once instead of later. */
export function* wakePausedTurnsSteps(q: Q, now: number, itemId?: string): Steps<boolean> {
  const { job: j } = q.t;
  const woken = yield* q.all(
    q.orm
      .update(j)
      .set({ runAt: lookAgainAt(q, now) })
      .where(
        and(
          inArray(j.queue, [JOB_KIND.start, JOB_KIND.resume]),
          inArray(j.status, ["pending", "running"]),
          isNotNull(sql`${j.payload}->'follows'->>'run'`),
          itemId === undefined ? undefined : eq(jsonField(j.payload, "itemId"), itemId),
        ),
      )
      .returning({ status: j.status }),
  );
  return woken.some(({ status }) => status === "pending");
}
