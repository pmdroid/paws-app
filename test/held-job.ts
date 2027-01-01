import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import { enqueueJob, getJob, type Db } from "../src/db";
import { seed } from "./pglite-fixtures";

type Held = {
  by: string;
  until: number;
  now: number;
  queue?: string;
  payload?: Record<string, unknown>;
};

export async function holdItemJob(db: Db, itemId: string, held: Held): Promise<number> {
  const id = await enqueueJob(db, {
    queue: held.queue ?? JOB_KIND.start,
    jobKey: `held:${itemId}`,
    payload: { itemId, ...held.payload },
    now: held.now,
  });
  await leaseJobTo(db, id, held.by, held.until);
  return id;
}

export function leaseJobTo(db: Db, id: number, by: string, until: number) {
  return seed(db, (q) =>
    q.orm
      .update(q.t.job)
      .set({ status: "running", attempts: 1, lockedBy: `${by}:job`, lockedUntil: until })
      .where(eq(q.t.job.id, id)),
  );
}

export async function jobHolder(db: Db, id: number): Promise<string | undefined> {
  return (await getJob(db, id))?.lockedBy?.split(":")[0];
}
