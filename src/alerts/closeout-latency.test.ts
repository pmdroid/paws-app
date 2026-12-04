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

function accepted(db: Db, count: number, minutes: number, acceptedAt: number) {
  return seed(db, (q) =>
    q.orm.insert(q.t.workItemEvent).values(
      Array.from({ length: count }, (_, index) => {
        const id = `${acceptedAt}-${index}`;
        return [
          historyEvent(id, 1, "turn_ended", acceptedAt - minutes * MINUTE),
          historyEvent(id, 2, "closeout_accepted", acceptedAt),
        ];
      }).flat(),
    ),
  );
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
            `Last 6 hours had ${count} accepted episodes with p50 ${minutes}.0 min and p95 ${minutes}.0 min. ` +
              `The preceding 7 days had ${baselineCount} accepted episodes with p50 ${baselineMinutes}.0 min.`,
          );
        await accepted(db, 20, 1, NOW + 6 * HOUR - MINUTE);
        expect(await latencyAlerts(db, NOW + 6 * HOUR)).toEqual([]);
      } else {
        expect(alerts).toEqual([]);
      }
    },
  );

  test("three long-open episodes warn until a question closes one", async () => {
    const db = store();
    const endedAt = NOW - 25 * MINUTE;
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workItemEvent)
        .values([
          ...["a", "b", "c"].map((id) => historyEvent(id, 1, "turn_ended", endedAt)),
          historyEvent("recent", 1, "turn_ended", NOW - 20 * MINUTE),
        ]),
    );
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
