import { expect, onTestFinished, test } from "bun:test";
import { openPostgres, postgresDb, recordFallbackAttemptSteps } from "../src/db";
import { createRunnerWork } from "../src/runner-work";
import { workspaceId } from "../src/workspace";
import { TEST_AGENTS } from "./agent-facts";
import { sqlRows } from "./pglite";
import { seed } from "./pglite-fixtures";
import { turnPlanes } from "./turn-planes";

const base = process.env.PAWS_TEST_DATABASE_URL;

test.skipIf(!base)(
  "refusals and a turn that control planes note at the same moment each get their own number",
  async () => {
    const f = await turnPlanes();
    onTestFinished(() => f.close());
    await f.start();
    const turn = await f.turn(f.first);
    await f.answer(turn);
    const { command, runnerId } = turn;
    const now = Date.now();
    await seed(f.db, (q) => q.orm.update(q.t.runnerWork).set({ endedAt: now }));

    const [row] = await sqlRows(f.db, "SELECT current_database() AS name");
    const url = new URL(base!);
    url.pathname = `/${String(row!.name)}`;
    const pool = openPostgres(url.href);
    try {
      const others = postgresDb(pool, TEST_AGENTS);
      const refused = (reason: string) =>
        others.transaction((q) =>
          recordFallbackAttemptSteps(q, {
            ...{ runId: command.runId, callId: "call", policyKey: "policy", outcome: "failed" },
            ...{ runnerId, excludedKey: reason, now },
            failure: { where: runnerId, reason, category: null },
          }),
        );
      const work = createRunnerWork({ store: others, eventKey: Buffer.alloc(32, 7) });
      const generation = command.generation + 1;
      const issued = { issuedAt: now, expiresAt: now + 300_000 };
      const next = { ...command, ...issued, id: workspaceId(), generation };
      const before = ["a", "b", "c"].map(refused);
      const sends = work.assign(next);
      await Promise.all([...before, sends, ...["d", "e", "f"].map(refused)]);

      const numbers = await f.db.run((q) =>
        q.all(q.orm.select().from(q.t.execution).orderBy(q.t.execution.number)),
      );
      const turns = numbers.filter(({ key }) => key === `turn:${command.itemId}`);
      expect(turns.map(({ number }) => number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(turns.find(({ dispatchId }) => dispatchId === next.id)?.state).toBe("away");
    } finally {
      await pool.$client.close();
    }
  },
  60_000,
);
