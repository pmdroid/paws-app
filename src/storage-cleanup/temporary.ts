import { lstatSync, readdirSync, rmSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { PawsPaths } from "../config";
import { workItemStatesSteps, type Db } from "../db";
import { journalCaught } from "../journal";

const HOUR = 3_600_000;
/** Temporary files are kept this long after their last change. */
export const TEMPORARY_FILE_HOURS = 24;
/** A temporary file that names no known item is kept a week. */
const OWNERLESS_MS = 7 * 24 * HOUR;
const ACTIVE = new Set(["running", "queued", "paused", "recovering", "verifying"]);
const OWNED = /^paws-[a-z]+-([0-9A-HJKMNP-TV-Z]{26})-/;

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * Delete the server's temporary files that are older than a day, at startup. A file that belongs
 * to an item that is still at work stays, and one that names no known item stays a week.
 * Returns the names it deleted.
 */
export async function sweepTemporaryFiles(options: {
  paths: Pick<PawsPaths, "tmpDir">;
  store: Db;
  now?: number;
}): Promise<string[]> {
  const now = options.now ?? Date.now();
  let names: string[];
  try {
    names = readdirSync(options.paths.tmpDir);
  } catch {
    return [];
  }
  const owners = [...new Set(names.flatMap((name) => OWNED.exec(name)?.[1] ?? []))];
  const states = await options.store.run((q) => workItemStatesSteps(q, owners));
  const deleted: string[] = [];
  for (const name of names) {
    const path = join(options.paths.tmpDir, name);
    const stats = lstatOrNull(path);
    if (!stats) continue;
    const owner = OWNED.exec(name)?.[1];
    const state = owner === undefined ? undefined : states.get(owner);
    const age = now - stats.mtimeMs;
    if (state !== undefined && ACTIVE.has(state)) continue;
    if (age < TEMPORARY_FILE_HOURS * HOUR) continue;
    if (state === undefined && age < OWNERLESS_MS) continue;
    try {
      rmSync(path, { recursive: true, force: true });
      deleted.push(name);
    } catch (error) {
      journalCaught(error, "storage-cleanup.sweepTemporaryFiles", null);
    }
  }
  return deleted;
}
