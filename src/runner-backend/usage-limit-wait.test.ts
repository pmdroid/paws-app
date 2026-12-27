import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { AcpEvent } from "../acp";
import { postgresDb, type Db } from "../db";
import { describePglite, insertWorkItem, withoutForeignKeys } from "../../test/pglite-fixtures";
import { UsageLimitPause } from "./failover";
import { usageLimitWait } from "./usage-limit-wait";

const RESET = Date.parse("2026-12-01T20:20:28.000Z");
const NOTICE =
  "Waiting for Codex: its usage limit is reached until Tue 1 Dec 20:20 UTC. Paws continues on its own when the quota is free again.";

function harness(
  db: Db,
  onCheck: (check: number, clock: { now: number }) => unknown,
  agent = "codex",
) {
  const clock = { now: RESET - 3_600_000 };
  const events: AcpEvent[] = [];
  let checks = 0;
  const wait = usageLimitWait(
    { store: db, now: () => clock.now, mono: () => 0, interval: 0 },
    () => ({ itemId: "item", runId: "run" }),
    { onEvent: (event: AcpEvent) => void events.push(event) } as never,
  );
  const limit = new UsageLimitPause(agent, RESET + 60_000, RESET, "box", async () => {
    checks++;
    return ((await onCheck(checks, clock)) as string[] | undefined) ?? [];
  });
  return {
    wait,
    limit,
    events,
    clock,
    texts: () => events.map((event) => "text" in event && event.text),
  };
}

describePglite((open) => {
  test("re-checks with an unchanged reset post one visible notice and no Continuing", async () => {
    const { db, close } = await open();
    try {
      await withoutForeignKeys(db);
      await insertWorkItem(db, "item");
      let seen: (string | false)[] = [];
      const run = harness(db, (check, clock) => {
        if (check === 3) {
          seen = run.texts();
          clock.now = RESET + 60_000;
        }
      });
      await run.wait.pause(run.limit);
      expect(seen).toEqual([NOTICE]);
      expect(run.events[0]).toMatchObject({ type: "progress", visible: true });
      expect(run.texts()).toEqual([NOTICE, "Continuing: Codex is available again."]);
    } finally {
      await close();
    }
  });

  test("a plugin agent waits under its own name and continues without a person", async () => {
    const { db, close } = await open();
    try {
      await withoutForeignKeys(db);
      await insertWorkItem(db, "item");
      const store = postgresDb(db.orm, () => new Map([["sample-agent", "Sample agent"]]));
      const run = harness(store, (check) => (check >= 2 ? ["box"] : []), "sample-agent");
      await run.wait.pause(run.limit);
      expect(run.texts()).toEqual([
        NOTICE.replace("Codex", "Sample agent"),
        "Continuing: Sample agent is available again.",
      ]);
      expect(await run.wait.label!("sample-agent")).toBe("Sample agent");
      expect(await run.wait.label!("codex")).toBe("codex");
    } finally {
      await close();
    }
  });

  test("pauses that end at a recheck before the reset post one notice and no Continuing", async () => {
    const { db, close } = await open();
    try {
      await withoutForeignKeys(db);
      await insertWorkItem(db, "item");
      const run = harness(db, () => {});
      for (let recheck = 0; recheck < 3; recheck++) {
        const limit = new UsageLimitPause("codex", run.clock.now + 1, RESET, "box", async () => {
          run.clock.now += 1;
          return [];
        });
        await run.wait.pause(limit);
      }
      expect(run.texts()).toEqual([NOTICE]);
    } finally {
      await close();
    }
  });

  test("a ready runner ends the pause with one Continuing", async () => {
    const { db, close } = await open();
    try {
      await withoutForeignKeys(db);
      await insertWorkItem(db, "item");
      const run = harness(db, (check) => (check >= 2 ? ["box"] : []));
      await run.wait.pause(run.limit);
      await run.wait.pause(run.limit);
      expect(run.texts()).toEqual([
        NOTICE,
        "Continuing: Codex is available again.",
        NOTICE,
        "Continuing: Codex is available again.",
      ]);
      expect(run.events.every((event) => "visible" in event && event.visible)).toBe(true);
    } finally {
      await close();
    }
  });

  test("a changed reset time posts one update", async () => {
    const { db, close } = await open();
    try {
      await withoutForeignKeys(db);
      await insertWorkItem(db, "item");
      const later = Date.parse("2026-12-02T08:05:00.000Z");
      const run = harness(db, async (check) => {
        if (check === 1)
          await db.run((q) =>
            q.exec(
              q.orm
                .update(q.t.usagePause)
                .set({ resetsAt: later, resumeAt: later })
                .where(eq(q.t.usagePause.runId, "run")),
            ),
          );
        return check === 4 ? ["box"] : [];
      });
      await run.wait.pause(run.limit);
      expect(run.texts()).toEqual([
        NOTICE,
        "Waiting for Codex: its usage limit is reached until Wed 2 Dec 08:05 UTC. Paws continues on its own when the quota is free again.",
        "Continuing: Codex is available again.",
      ]);
    } finally {
      await close();
    }
  });
});
