import { expect, test } from "bun:test";
import { JOB_KIND } from "../src/core";
import {
  applyWorkCommand,
  beginImplementRun,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  restart,
  type Db,
} from "../src/db";
import { blocked, postgres, settled, stopAfter } from "./postgres-races";
import { serverPostgres } from "./pglite";

const NOW = 1_800_000_000_000;

async function world(work: (db: Db, url: string) => Promise<void>) {
  const { store, close, url } = await serverPostgres(postgres!, 6);
  try {
    await insertQueuedItem(store, { id: "item", sessionKey: "session", now: NOW });
    await beginImplementRun(store, "item", NOW);
    await work(store, url);
  } finally {
    await close();
  }
}
const resumes = async (db: Db) =>
  (await listJobs(db))
    .filter(({ queue }) => queue === JOB_KIND.resume)
    .map(({ status, payload }) => [status, (payload as { handoff: string }).handoff]);

test.skipIf(!postgres)(
  "two restarts of the same version of the work: only the first one counts",
  () =>
    world(async (db) => {
      const seen = (await getWorkItem(db, "item"))!;
      const slow = stopAfter(db, (text) => /^update "work_item" set "version"/.test(text));
      const first = settled(
        restart(slow.db, seen, { reason: "answer", body: "what the person said", now: NOW }),
      );
      await slow.seen;
      const second = settled(
        restart(db, seen, { reason: "ci", body: "the checks failed", now: NOW }),
      );
      expect(await blocked(db, second)).toBe(true);
      slow.go();
      const [a, b] = await Promise.all([first, second]);
      expect("value" in a && a.value !== null).toBe(true);
      expect("value" in b && b.value).toBeNull();
      expect(await resumes(db)).toEqual([["pending", "what the person said"]]);
    }),
);

test.skipIf(!postgres)("a person's pause wins over a restart that looked before it", () =>
  world(async (db) => {
    const seen = (await getWorkItem(db, "item"))!;
    const slow = stopAfter(db, (text) => /^update "work_item" set "version"/.test(text));
    const pause = settled(
      applyWorkCommand(
        slow.db,
        { type: "stop", itemId: "item", requestedAt: NOW, source: "linear" },
        NOW,
      ),
    );
    await slow.seen;
    const again = settled(restart(db, seen, { reason: "ci", body: "the checks failed", now: NOW }));
    expect(await blocked(db, again)).toBe(true);
    slow.go();
    await Promise.all([pause, again]);
    expect((await getWorkItem(db, "item"))!.state).toBe("paused");
    expect((await resumes(db)).filter(([status]) => status === "pending")).toEqual([]);
  }),
);

test.skipIf(!postgres)("a person's stop still counts when a restart commits while it starts", () =>
  world(async (db) => {
    const seen = (await getWorkItem(db, "item"))!;
    const slow = stopAfter(db, (text) => /^select .* from "work_item"/.test(text));
    const command = { type: "stop", itemId: "item", requestedAt: NOW, source: "linear" } as const;
    const stop = settled(applyWorkCommand(slow.db, command, NOW));
    await slow.seen;
    const again = settled(restart(db, seen, { reason: "ci", body: "the checks failed", now: NOW }));
    await blocked(db, again);
    slow.go();
    await again;
    expect(await stop).toEqual({ value: { applied: true } });
    expect((await getWorkItem(db, "item"))!.state).toBe("paused");
  }),
);
