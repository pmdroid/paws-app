import { expect, onTestFinished, test } from "bun:test";
import { sql } from "drizzle-orm";
import { tempStore } from "../../test/pglite";
import { FakeClock, JOB_KIND } from "../core";
import {
  beginImplementRun,
  claimRunSteps,
  enqueueJob,
  getJob,
  getWorkItem,
  insertQueuedItem,
  JobLoop,
  listJobs,
  recoverOnStartup,
  runOwnerSteps,
  sessionActivitySteps,
  takeOverGoneRuns,
} from "./index";

async function interrupted() {
  const { db, close } = await tempStore();
  onTestFinished(close);
  const clock = new FakeClock(20_000);
  for (const id of ["a", "b", "c"]) {
    await insertQueuedItem(db, { id, now: clock.now() });
    const { run } = await beginImplementRun(db, id, clock.now(), {
      phase: "running",
      wipCommit: "wip",
      turn: 2,
      baseSha: "base",
    });
    await db.run((q) => claimRunSteps(q, run.id, "gone"));
  }
  await db.orm.execute(sql`SET session_replication_role = origin`);
  await db.orm.execute(sql`CREATE FUNCTION refuse_resume() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'resume rejected' USING ERRCODE = TG_ARGV[0]; END $$ LANGUAGE plpgsql`);
  const refuse = (code: "P0001" | "08006") =>
    db.orm.execute(
      sql.raw(
        `CREATE TRIGGER refuse_resume BEFORE INSERT ON job FOR EACH ROW WHEN (NEW.payload->>'itemId' = 'b') EXECUTE FUNCTION refuse_resume('${code}')`,
      ),
    );
  return { db, clock, refuse };
}

test("startup skips one rejected recovery and takeover retries it without duplicate notices", async () => {
  const { db, clock, refuse } = await interrupted();
  const before = await getWorkItem(db, "b");
  await refuse("P0001");
  expect(await recoverOnStartup(db, clock.now(), undefined, "live")).toHaveLength(2);
  expect(await getWorkItem(db, "b")).toEqual(before);
  expect(await db.run((q) => runOwnerSteps(q, before!.currentRunId!))).toBe("gone");
  const resumed = async () =>
    (await listJobs(db))
      .filter((j) => j.queue === JOB_KIND.resume)
      .map((j) => (j.payload as { itemId: string }).itemId)
      .sort();
  expect(await resumed()).toEqual(["a", "c"]);
  clock.advance(30_000);
  expect(await takeOverGoneRuns(db, "live", clock.now())).toEqual([]);
  const notes = await db.run((q) => sessionActivitySteps(q, { itemId: "b", sessionIds: [] }));
  expect(notes).toMatchObject([
    { kind: "error", body: expect.stringContaining("resume rejected") },
  ]);
  await db.orm.execute(sql`DROP TRIGGER refuse_resume ON job`);
  clock.advance(30_000);
  expect(await takeOverGoneRuns(db, "live", clock.now())).toHaveLength(1);
  expect(await resumed()).toEqual(["a", "b", "c"]);
});

test("failure to write the recovery notice leaves the other items recoverable", async () => {
  const { db, clock, refuse } = await interrupted();
  await refuse("P0001");
  await db.orm.execute(
    sql`CREATE TRIGGER refuse_note BEFORE INSERT ON session_activity FOR EACH ROW EXECUTE FUNCTION refuse_resume('P0001')`,
  );
  expect(await recoverOnStartup(db, clock.now(), undefined, "live")).toHaveLength(2);
  expect((await getWorkItem(db, "b"))?.state).toBe("running");
  expect((await getWorkItem(db, "c"))?.state).toBe("recovering");
});

test("a lost database connection aborts startup", async () => {
  const { db, clock, refuse } = await interrupted();
  await refuse("08006");
  await expect(recoverOnStartup(db, clock.now(), undefined, "live")).rejects.toMatchObject({
    cause: { message: "resume rejected" },
  });
});

for (const queue of ["item.ask", JOB_KIND.command, JOB_KIND.resume]) {
  test(`${queue} keeps its delivery budget during an hour of failures`, async () => {
    const { db, close } = await tempStore();
    onTestFinished(close);
    const start = 1000;
    const clock = new FakeClock(start);
    const id = await enqueueJob(db, { queue, now: start });
    const loop = new JobLoop(db, clock);
    let delivered = 0;
    loop.register(queue, async () => {
      if (clock.now() - start < 3_600_000) throw new Error("temporarily offline");
      delivered++;
    });
    for (let attempt = 1; attempt <= 20; attempt++) {
      expect(await loop.tick()).not.toBeNull();
      const job = await getJob(db, id);
      if (job?.status !== "pending") break;
      const cap = queue === JOB_KIND.resume ? 60_000 : 600_000;
      expect(job.runAt - clock.now()).toBe(Math.min(1000 * 2 ** (attempt - 1), cap));
      clock.advance(job.runAt - clock.now() - 1);
      expect(await loop.tick()).toBeNull();
      clock.advance(1);
    }
    expect(await getJob(db, id)).toMatchObject(
      queue === JOB_KIND.resume
        ? { status: "dead", attempts: 10 }
        : { status: "done", maxAttempts: 20 },
    );
    expect(await loop.tick()).toBeNull();
    expect(delivered).toBe(queue === JOB_KIND.resume ? 0 : 1);
  });
}
