import { afterEach, expect, test } from "bun:test";
import { JOB_KIND } from "../src/core";
import { latestRunUpdateSteps, restartsSinceHumanTurnSteps, type Db } from "../src/db";
import {
  describePglite,
  json,
  seed,
  withoutForeignKeys,
  type PgliteTestDb,
} from "./pglite-fixtures";

const open: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

async function seeded(connect: () => Promise<PgliteTestDb>): Promise<Db> {
  const handle = await connect();
  open.push(handle);
  const db = handle.db;
  await withoutForeignKeys(db);
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workItem).values({
        id: "a",
        delegationId: "d1",
        linearIssueId: "issue-a",
        linearIdentifier: "PAS-a",
        title: "a",
        state: "queued",
        branchName: "paws/a",
        position: 0,
        sessionKey: "s1",
        createdAt: 0,
      }),
    (q) =>
      q.orm.insert(q.t.run).values({
        id: "r1",
        itemId: "a",
        kind: "work",
        agent: "codex",
        status: "active",
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_123,
      }),
    (q) =>
      q.orm.insert(q.t.job).values({
        queue: JOB_KIND.resume,
        jobKey: "ci:a:1",
        payload: json(db, { itemId: "a" }),
        status: "done",
        runAt: 0,
        createdAt: 0,
        activationId: 1,
      }),
  );
  return db;
}

describePglite((connect) => {
  test("bigint values read through raw sql come back as numbers", async () => {
    const db = await seeded(connect);
    const count = await db.run((q) => restartsSinceHumanTurnSteps(q, "a", "ci:"));
    const at = await db.run((q) => latestRunUpdateSteps(q, ["a"]));
    expect(typeof count).toBe("number");
    expect(typeof at).toBe("number");
    expect([count, at]).toEqual([1, 1_700_000_000_123]);
  });
});
