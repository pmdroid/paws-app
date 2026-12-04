import { expect, test } from "bun:test";
import { JOB_KIND } from "../src/core";
import {
  listJobs,
  listSchedulerAdmissionsSteps,
  openPostgres,
  postgresDb,
  syncSteps,
  type Db,
  type ItemRunnerVerdicts,
} from "../src/db";
import { dispatch, type SchedulerOptions } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { serverPostgres, sqlRows } from "./pglite";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";
import { waitFor } from "./wait-for";

const base = process.env.PAWS_TEST_DATABASE_URL;

test.skipIf(!base).each([{ items: ["first", "second"] }, { items: ["first"] }])(
  "overlapping PostgreSQL admissions with one runner slot and queued items $items",
  async ({ items }) => {
    const { store: first, url, close } = await serverPostgres(base!);
    const pool = openPostgres(url);
    const second = postgresDb(pool);
    const reached = Promise.withResolvers<boolean>();
    const release = Promise.withResolvers<void>();
    const passes: Promise<string[]>[] = [];
    try {
      const { pair, queue } = await workspaceWithRunners(first);
      const runnerId = await pair("owner", 1, null);
      for (const id of items) await queue(id);
      const admission = workspaceAdmission(first);
      await first.transaction((q) => admission.steps.readiness!(q, items));

      const verdicts: ItemRunnerVerdicts = {
        repository: REPOSITORY,
        agent: "claude",
        runners: [{ id: runnerId, name: "owner", rejection: null, hostConfig: null }],
      };
      const run = (db: Db, itemRunners: SchedulerOptions["itemRunners"]) => {
        const pass = dispatch(db, { now: NOW, admission: workspaceAdmission(db), itemRunners });
        passes.push(pass);
        return pass;
      };
      const initial = run(first, function* (q) {
        reached.resolve(true);
        yield* q.exec(release.promise);
        return verdicts;
      });
      expect(await Promise.race([reached.promise, initial.then(() => false)])).toBe(true);

      let finished = false;
      const contender = run(second, () => syncSteps(() => verdicts));
      const markFinished = () => {
        finished = true;
      };
      void contender.then(markFinished, markFinished);
      const outcome = await waitFor(
        async () => {
          if (finished) return "finished";
          const waiting = await sqlRows(
            first,
            "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
          );
          return waiting.length ? "waiting" : undefined;
        },
        { what: "the contender to wait on the admission lock or finish" },
      );

      release.resolve();
      const results = await Promise.all([initial, contender]);
      const starts = (await listJobs(first)).filter((job) => job.queue === JOB_KIND.start);
      expect(starts.map((job) => job.payload)).toEqual([
        { itemId: "first", admissionRunnerId: runnerId },
      ]);
      expect(outcome).toBe("waiting");
      expect(results).toEqual([["first"], []]);
      expect(await second.run(listSchedulerAdmissionsSteps)).toEqual([
        expect.objectContaining({ itemId: "first", jobId: starts[0]!.id }),
      ]);
    } finally {
      release.resolve();
      await Promise.allSettled(passes);
      await pool.$client.close();
      await close();
    }
  },
);
