import { lstatSync, readdirSync, rmSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { PawsPaths } from "../config";
import { isAt } from "../core";
import { worksSteps, type Db } from "../db";
import { journalCaught } from "../journal";

const HOUR = 3_600_000;
export const TEMPORARY_FILE_HOURS = 24;
const OWNERLESS_MS = 7 * 24 * HOUR;
const ACTIVE = ["slot", "agent", "interrupted", "closeout", "resume"] as const;
const OWNED = /^paws-[a-z]+-([0-9A-HJKMNP-TV-Z]{26})-/;

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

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
  const works = await options.store.run((q) => worksSteps(q, owners));
  const deleted: string[] = [];
  for (const name of names) {
    const path = join(options.paths.tmpDir, name);
    const stats = lstatOrNull(path);
    if (!stats) continue;
    const owner = OWNED.exec(name)?.[1];
    const work = owner === undefined ? undefined : works.get(owner);
    const age = now - stats.mtimeMs;
    if (isAt(work, ...ACTIVE)) continue;
    if (age < TEMPORARY_FILE_HOURS * HOUR) continue;
    if (!work && age < OWNERLESS_MS) continue;
    try {
      rmSync(path, { recursive: true, force: true });
      deleted.push(name);
    } catch (error) {
      journalCaught(error, "storage-cleanup.sweepTemporaryFiles", null);
    }
  }
  return deleted;
}
