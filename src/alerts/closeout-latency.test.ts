import { expect, test } from "bun:test";
import { describeSharedPglite, seed } from "../../test/pglite-fixtures";
import type { Db } from "../db";
import { readAlerts } from "./alerts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.UTC(2026, 11, 3, 12);

function historyEvent(itemId: string, version: number, event: string, at: number) {
  return { itemId, version, event, at, fromState: "verifying", toState: "verifying" };
}

type Check = [start: number, finish: number | null, detail?: string];

function checks(
  db: Db,
  itemIds: string[],
  turnEndedAt: number,
  finishedAt: number | null,
  intervals: Check[],
) {
  const progress = itemIds.map((itemId) => ({
    id: `progress-${itemId}`,
    itemId,
    taskId: itemId,
    base: "base",
    head: "head",
    policyDigest: "policy",
    startedAt: turnEndedAt,
    updatedAt: finishedAt ?? turnEndedAt,
    finishedAt,
  }));
  return seed(
    db,
    (q) => q.orm.insert(q.t.closeoutProgress).values(progress),
    (q) =>
      q.orm.insert(q.t.closeoutStep).values(
        progress.flatMap(({ id }) =>
          intervals.map(([start, finish, detail], ordinal) => ({
            progressId: id,
            stepId: `check-${ordinal}`,
            kind: "command",
            state: finish === null ? "running" : "passed",
            command: "test",
            detail,
            attempt: 1,
            ordinal,
            startedAt: turnEndedAt + start * MINUTE,
            finishedAt: finish === null ? null : turnEndedAt + finish * MINUTE,
          })),
        ),
      ),
  );
}

async function accepted(
  db: Db,
  count: number,
  minutes: number,
  acceptedAt: number,
  intervals: Check[] = [],
) {
  const ids = Array.from({ length: count }, (_, index) => `${acceptedAt}-${index}`);
  const turnEndedAt = acceptedAt - minutes * MINUTE;
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workItemEvent)
      .values(
        ids.flatMap((id) => [
          historyEvent(id, 1, "turn_ended", turnEndedAt),
          historyEvent(id, 2, "closeout_accepted", acceptedAt),
        ]),
      ),
  );
  if (intervals.length) await checks(db, ids, turnEndedAt, acceptedAt, intervals);
}

async function latencyAlerts(db: Db, now = NOW) {
  return (await readAlerts(db, now)).filter(
    ({ id }) => id === "closeout_slow" || id === "closeout_open_long",
  );
}

describeSharedPglite((store) => {
  test.each([
    [20, 10, 50, 1, "warning"],
    [20, 16, 50, 1, "critical"],
    [10, 16, 0, 1, "critical"],
    [5, 16, 50, 1, undefined],
    [20, 10, 49, 1, undefined],
    [20, 5, 50, 1, undefined],
    [20, 10, 50, 5, undefined],
    [20, 15, 50, 1, "warning"],
    [20, 1, 50, 1, undefined],
  ] as const)(
    "Closeout latency with %i current episodes at %i minutes and %i baseline episodes at %i minutes",
    async (count, minutes, baselineCount, baselineMinutes, severity) => {
      const db = store();
      if (baselineCount) await accepted(db, baselineCount, baselineMinutes, NOW - 7 * HOUR);
      await accepted(db, count, minutes, NOW - MINUTE);
      const alerts = await latencyAlerts(db);
      if (severity) {
        expect(alerts).toEqual([expect.objectContaining({ id: "closeout_slow", severity, count })]);
        if (baselineCount)
          expect(alerts[0]?.detail).toBe(
            `Last 6 hours had ${count} accepted episodes with p50 ${minutes}.0 min (overhead ${minutes}.0 min, checks 0.0 min) and p95 ${minutes}.0 min. ` +
              `The preceding 7 days had ${baselineCount} accepted episodes with p50 ${baselineMinutes}.0 min (overhead ${baselineMinutes}.0 min, checks 0.0 min).`,
          );
        await accepted(db, 20, 1, NOW + 6 * HOUR - MINUTE);
        expect(await latencyAlerts(db, NOW + 6 * HOUR)).toEqual([]);
      } else {
        expect(alerts).toEqual([]);
      }
    },
  );

  test("forty minutes of checks and one minute of overhead do not warn", async () => {
    const db = store();
    await accepted(db, 50, 1, NOW - 7 * HOUR);
    await accepted(db, 10, 41, NOW - MINUTE, [[0, 40]]);
    expect(await latencyAlerts(db)).toEqual([]);
  });

  test("twelve minutes of overhead warns against one minute of baseline overhead", async () => {
    const db = store();
    await accepted(db, 50, 11, NOW - 7 * HOUR, [[1, 11]]);
    await accepted(db, 10, 13, NOW - MINUTE, [[1, 2]]);
    expect(await latencyAlerts(db)).toEqual([
      expect.objectContaining({
        id: "closeout_slow",
        severity: "warning",
        detail:
          "Last 6 hours had 10 accepted episodes with p50 13.0 min (overhead 12.0 min, checks 1.0 min) and p95 13.0 min. " +
          "The preceding 7 days had 50 accepted episodes with p50 11.0 min (overhead 1.0 min, checks 10.0 min).",
      }),
    ]);
  });

  test("parallel checks count once and reused checks add no time", async () => {
    const db = store();
    await accepted(db, 50, 1, NOW - 7 * HOUR);
    await accepted(db, 10, 22, NOW - MINUTE, [
      [2, 12],
      [2, 12],
      [13, 16, "passed in the agent's turn at an earlier time"],
      [17, 17, "carried from old head"],
      [18, 18, "from CI run (no link)"],
    ]);
    expect((await latencyAlerts(db))[0]?.detail).toContain(
      "p50 22.0 min (overhead 12.0 min, checks 10.0 min)",
    );
  });

  test("three long-open episodes warn until a question closes one", async () => {
    const db = store();
    const endedAt = NOW - 30 * MINUTE;
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workItemEvent)
        .values([
          ...["a", "b", "c", "active"].map((id) => historyEvent(id, 1, "turn_ended", endedAt)),
          historyEvent("recent", 1, "turn_ended", NOW - 20 * MINUTE),
        ]),
    );
    await checks(db, ["active"], endedAt, null, [[30, null]]);
    await checks(db, ["b"], endedAt, endedAt + 2 * MINUTE, [[1, null]]);
    await checks(db, ["c"], endedAt, null, [[1, 2]]);
    expect(await latencyAlerts(db)).toEqual([
      expect.objectContaining({
        id: "closeout_open_long",
        severity: "warning",
        count: 3,
        since: endedAt,
      }),
    ]);
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workItemEvent)
        .values(historyEvent("a", 2, "blocking_question", NOW - MINUTE)),
    );
    expect(await latencyAlerts(db)).toEqual([]);
  });
});
