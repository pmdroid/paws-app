import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runDir } from "../acp";
import { currentRunsWithoutProfileSteps, insertRunProfileIfMissingSteps, type Db } from "../db";
import { journalCaught } from "../journal";

/**
 * A run saved before `run_profile` existed has its profile only in `agent-profile.json` in the
 * home of the instance that started it. Returns null when there is no such file.
 */
export function readLegacyRunProfile(
  pawsRoot: string,
  runId: string,
  journalLine?: (line: string) => void,
): object | null {
  try {
    return JSON.parse(readFileSync(join(runDir(pawsRoot, runId), "agent-profile.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    journalCaught(
      error,
      "orchestrator.readProfileSnapshot.parse",
      null,
      "optional file may be absent",
      journalLine,
    );
    return null;
  }
}

/**
 * On start, store the legacy profile of every unfinished item's current run, while this instance
 * still has the file, so the instance that later takes the run over can verify it.
 */
export async function backfillRunProfiles(
  store: Db,
  pawsRoot: string,
  now = Date.now(),
): Promise<number> {
  let saved = 0;
  for (const runId of await store.run((q) => currentRunsWithoutProfileSteps(q))) {
    let snapshot: object | null;
    try {
      snapshot = readLegacyRunProfile(pawsRoot, runId);
    } catch (error) {
      journalCaught(error, "backfillRunProfiles.parse", null);
      continue;
    }
    if (!snapshot) continue;
    await store.run((q) => insertRunProfileIfMissingSteps(q, runId, snapshot, now));
    saved += 1;
  }
  return saved;
}
