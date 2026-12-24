import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runDir } from "../acp";
import { currentRunsWithoutProfileSteps, insertRunProfileIfMissingSteps, type Db } from "../db";
import { journalCaught } from "../journal";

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
