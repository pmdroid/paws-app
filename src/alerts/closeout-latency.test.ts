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

type Check = [
  start: number,
  finish: number | null,
  detail?: string,
  test?: { files?: number; waitMinutes?: number; local?: boolean },
];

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
          intervals.map(([start, finish, detail, selection], ordinal) => ({
            progressId: id,
            stepId: selection ? "test" : `check-${ordinal}`,
            kind: "command",
            state: finish === null ? "running" : "passed",
            command: "test",
            detail,
            attempt: 1,
            ordinal,
            startedAt: turnEndedAt + start * MINUTE,
            finishedAt: finish === null ? null : turnEndedAt + finish * MINUTE,
            durationMs:
              selection && !selection.local && finish !== null ? (finish - start) * MINUTE : null,
            laneWaitMs:
              selection?.waitMinutes === undefined ? null : selection.waitMinutes * MINUTE,
            testSelection: selection
              ? { mode: "full", reasons: [], selected: 0, base: "base", files: selection.files }
              : null,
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
    ({ id }) =>
      id === "closeout_slow" || id === "closeout_open_long" || id === "closeout_tests_slow",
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
      [0, 12, undefined, { waitMinutes: 2 }],
      [2, 12],
      [13, 16, "passed in the agent's turn at an earlier time"],
      [17, 17, "carried from old head"],
      [18, 18, "from CI run (no link)"],
    ]);
    expect((await latencyAlerts(db))[0]?.detail).toContain(
      "p50 22.0 min (overhead 12.0 min, checks 10.0 min)",
    );
  });

  test.each([
    [10, 200, 3, 30, false],
    [10, 10, 6, 30, false],
    [10, 10, 7, 30, true],
    [10, 10, 7, 29, false],
    [9, 10, 7, 30, false],
  ] as const)(
    "%i runner test steps with %i files at %i s/file against %i baseline steps",
    async (count, files, seconds, baselineCount, warns) => {
      const db = store();
      const testRuns = (prefix: string, runs: number, at: number, check: Check) =>
        checks(
          db,
          Array.from({ length: runs }, (_, i) => `${prefix}-${i}`),
          at,
          null,
          [check],
        );
      await testRuns("baseline", baselineCount, NOW - 7 * HOUR, [0, 0.5, undefined, { files: 10 }]);
      await testRuns("older-runner", 10, NOW - 7 * HOUR, [0, 0.5, undefined, {}]);
      await testRuns("local", 10, NOW - 7 * HOUR, [0, 0.5, undefined, { files: 10, local: true }]);
      await testRuns("empty", 10, NOW - 7 * HOUR, [0, 0.5, undefined, { files: 0 }]);
      await testRuns("current", count, NOW - HOUR, [
        0,
        (files * seconds) / 60,
        undefined,
        { files },
      ]);
      expect(await latencyAlerts(db)).toEqual(
        warns
          ? [
              expect.objectContaining({
                id: "closeout_tests_slow",
                severity: "warning",
                count,
                detail:
                  "Test runs took a median of 7.0 s per file over 10 runs (10 files on median); the preceding 7 days: 3.0 s per file.",
              }),
            ]
          : [],
      );
    },
  );

  test("a ten-minute lane wait contributes to overhead and leaves two minutes of test time", async () => {
    const db = store();
    await accepted(db, 50, 1.5, NOW - 7 * HOUR, [[1, 1.5, undefined, { files: 10 }]]);
    await accepted(db, 10, 12, NOW - MINUTE, [[0, 12, undefined, { files: 10, waitMinutes: 10 }]]);
    const alerts = await latencyAlerts(db);
    expect(alerts).toEqual([
      expect.objectContaining({ id: "closeout_slow", severity: "warning" }),
      expect.objectContaining({ id: "closeout_tests_slow", severity: "warning" }),
    ]);
    expect(alerts[0]?.detail).toContain("p50 12.0 min (overhead 10.0 min, checks 2.0 min)");
    expect(alerts[0]?.detail).toContain(
      "The median test run in the last 6 hours covered 10 files.",
    );
    expect(alerts[1]?.detail).toBe(
      "Test runs took a median of 12.0 s per file over 10 runs (10 files on median); the preceding 7 days: 3.0 s per file.",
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
