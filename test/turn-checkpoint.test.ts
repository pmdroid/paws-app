import { rmSync } from "node:fs";
import { expect, onTestFinished, test } from "bun:test";
import { sql } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  beginImplementRun,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listWorkItemEventRows,
  recoverOnStartup,
  type WorkItemRecord,
} from "../src/db";
import { attachOrchestrator } from "../src/loop";
import { workspaceAdmission } from "./fake-workspace";
import { fixtureRepositoryConfig } from "./fixture-agents";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

async function fixture(stopBeforePush = false) {
  const { db, close } = await tempStore();
  const clock = new FakeClock(1000);
  const home = tempHome();
  const paws = attachOrchestrator({
    store: db,
    pawsRoot: home,
    readRepositoryConfig: fixtureRepositoryConfig,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    admission: workspaceAdmission(db),
  });
  onTestFinished(async () => {
    await paws.shutdown();
    await close();
    rmSync(home, { recursive: true, force: true });
  });
  const { id } = await insertQueuedItem(db, { now: clock.now() });
  const { item } = await beginImplementRun(db, id, clock.now(), {
    phase: "running",
    turn: 2,
    wipCommit: "old",
  });
  const seen: WorkItemRecord[] = [];
  paws["pushCiCandidate"] = async (current) => {
    if (stopBeforePush) throw new Error("process lost");
    seen.push(current);
    return false;
  };
  paws["evaluateHead"] = async (current) => {
    seen.push(current);
  };
  const verify = (afterTurn?: () => Promise<void>) =>
    paws["verify"](
      item,
      home,
      "base",
      "finished",
      { session: "s", model: "m", provider: "p" },
      [],
      undefined,
      undefined,
      afterTurn,
    );
  return { db, clock, id, item, seen, verify };
}

test("a rejected checkpoint rolls back the turn event and version", async () => {
  const { db, id, item, seen, verify } = await fixture();
  const events = await listWorkItemEventRows(db, id);
  await db.orm.execute(sql`SET session_replication_role = origin`);
  await db.orm.execute(sql`CREATE FUNCTION reject_checkpoint() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'checkpoint unavailable'; END $$ LANGUAGE plpgsql`);
  await db.orm.execute(
    sql`CREATE TRIGGER reject_checkpoint BEFORE UPDATE OF checkpoint ON work_item FOR EACH ROW EXECUTE FUNCTION reject_checkpoint()`,
  );
  await expect(verify()).rejects.toMatchObject({ cause: { message: "checkpoint unavailable" } });
  expect(await getWorkItem(db, id)).toEqual(item);
  expect(await listWorkItemEventRows(db, id)).toEqual(events);
  expect(seen).toEqual([]);
});

for (const stop of ["before push", "after turn", "none"]) {
  test(`restart checks the saved commit (interruption: ${stop})`, async () => {
    const { db, id, item, clock, seen, verify } = await fixture(stop === "before push");
    if (stop === "before push") await expect(verify()).rejects.toThrow("process lost");
    else if (stop === "after turn")
      await expect(
        verify(async () => {
          throw new Error("process lost");
        }),
      ).rejects.toThrow("process lost");
    else await verify();
    const saved = await getWorkItem(db, id);
    if (!saved) throw new Error("Missing item after verification");
    expect(saved).toMatchObject({
      state: "verifying",
      version: item.version + 1,
      checkpoint: { phase: "verifying", baseSha: "base", wipCommit: "finished", turn: 2 },
    });
    expect(seen).toEqual(
      stop === "before push" ? [] : stop === "after turn" ? [saved] : [saved, saved],
    );
    expect(await recoverOnStartup(db, clock.now() + 1)).toEqual([
      { type: "reverify", resumed: true },
    ]);
    expect((await listJobs(db)).filter((j) => j.status === "pending").map((j) => j.queue)).toEqual([
      JOB_KIND.reverify,
    ]);
  });
}
