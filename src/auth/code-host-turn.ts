import { createHash, randomUUID } from "node:crypto";
import {
  deleteSettingSteps,
  readSetting,
  readSettingForUpdateSteps,
  replaceSetting,
  type Db,
} from "../db";
import { journalCaught } from "../journal";

const ABANDONED_MS = 30_000;
const POLL_MS = 250;

/* Invariant: One holder for each key among all Paws processes that share the database. */
export function createDatabaseTurn(
  db: Db,
  { abandonedMs = ABANDONED_MS, pollMs = POLL_MS }: { abandonedMs?: number; pollMs?: number } = {},
) {
  return async (key: string, signal?: AbortSignal) => {
    const row = `code-host-turn:${createHash("sha256").update(key).digest("hex")}`;
    const owner = randomUUID();
    let holder: string | null = null;
    let since = performance.now();
    let asked: number;
    for (;;) {
      signal?.throwIfAborted();
      const current = await readSetting(db, row);
      if (current !== holder) {
        holder = current;
        since = performance.now();
      }
      // Why: Each process measures the wait itself, because the clocks of two servers can differ.
      const free = holder === null || performance.now() - since >= abandonedMs;
      asked = performance.now();
      if (free && (await replaceSetting(db, row, holder, owner))) break;
      await Bun.sleep(pollMs);
    }
    return {
      since: asked,
      isHeld: async () => (await readSetting(db, row)) === owner,
      async release() {
        try {
          await db.transaction(function* (q) {
            if ((yield* readSettingForUpdateSteps(q, row)) === owner)
              yield* deleteSettingSteps(q, row);
          });
        } catch (error) {
          // Why: The work is done. Another process takes the turn over once it counts as abandoned.
          journalCaught(error, "auth.code-host-turn.release", null);
        }
      },
    };
  };
}
