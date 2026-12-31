import { expect, test } from "bun:test";
import { claimNextJob, enqueueJob, isJobCurrentSteps, openPostgres, postgresDb } from "../src/db";
import { serverPostgres, sqlRows } from "./pglite";
import { waitFor } from "./wait-for";

const base = process.env.PAWS_TEST_DATABASE_URL;

test.skipIf(!base)(
  "nobody claims a job while a control plane starts its work, though the lease ran out",
  async () => {
    const { store: first, url, close } = await serverPostgres(base!);
    const pool = openPostgres(url);
    const second = postgresDb(pool);
    const [checked, release] = [Promise.withResolvers<boolean>(), Promise.withResolvers<void>()];
    try {
      await enqueueJob(first, { queue: "start", payload: {}, now: 0 });
      const job = (await claimNextJob(first, { workerId: "first", now: 0, leaseMs: 1 }))!;
      const starts = first.transaction(function* (q) {
        checked.resolve(yield* isJobCurrentSteps(q, job, undefined, true));
        yield* q.exec(release.promise);
      });
      expect(await checked.promise).toBe(true);
      let claimed = false;
      const claim = claimNextJob(second, { workerId: "second", now: 1_000 }).finally(
        () => (claimed = true),
      );
      const waits = "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'";
      await waitFor(async () => claimed || (await sqlRows(second, waits)).length > 0, {
        what: "the claim to wait or to finish",
      });
      expect(claimed).toBe(false);
      release.resolve();
      await starts;
      expect((await claim)?.id).toBe(job.id);
      expect(await first.run((q) => isJobCurrentSteps(q, job))).toBe(false);
    } finally {
      release.resolve();
      await pool.$client.close();
      await close();
    }
  },
);
