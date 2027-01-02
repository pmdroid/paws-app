import {
  currentStatusMarksSteps,
  dueStatusMarksSteps,
  lookAtStatusesSteps,
  statusLookedSteps,
  type Db,
  type OutsideStatuses,
  type StatusMark,
  type StatusPlace,
} from "../db";
import { journalCaught } from "../journal";

/* Why: A change lets the look come at once. This is only for a change that it just missed. */
export const STATUS_LOOK_MS = 10_000;
export const STATUS_SWEEP_MS = 60_000;
const LOOKS = 100;

/* Invariant: Finds out which place has an old status of which work, and leaves each at most one waiting row. */
export function createStatusLook(options: {
  db: Db;
  /* Invariant: Asked before the transaction, since a place can have to read a file first. */
  places: () => readonly StatusPlace[] | Promise<readonly StatusPlace[]>;
  statuses: OutsideStatuses;
  now?: () => number;
}) {
  const { db, statuses, now = Date.now } = options;
  async function lookAt(marks: readonly StatusMark[]) {
    const places = await options.places();
    return db.transaction(function* (q) {
      const ids = marks.map(({ itemId }) => itemId);
      yield* lookAtStatusesSteps(q, ids, places, statuses, now());
      yield* statusLookedSteps(q, marks);
    });
  }
  /* Why: Work that can't be read may not keep the look from all other work. The next sweep tries it again. */
  async function lookAtEach(marks: readonly StatusMark[]) {
    for (const mark of marks)
      await lookAt([mark]).catch(async (error: unknown) => {
        journalCaught(error, "outsideStatus.look", null);
        await db.run((q) => statusLookedSteps(q, [mark]));
      });
  }
  const look = (marks: readonly StatusMark[]) => lookAt(marks).catch(() => lookAtEach(marks));
  return {
    /* Invariant: The work that changed since the last look. */
    async due(): Promise<void> {
      for (;;) {
        const marks = await db.run((q) => dueStatusMarksSteps(q, LOOKS));
        if (marks.length === 0) return;
        await look(marks);
      }
    },
    /* Why: Finds what no change tells of: a mark that was lost, a switch, and a step that went silent. */
    async all(): Promise<void> {
      const marks = await db.run((q) => currentStatusMarksSteps(q, now()));
      if (marks.length > 0) await look(marks);
    },
  };
}
