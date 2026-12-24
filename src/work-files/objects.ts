import {
  deleteEvidenceObject,
  localWorkItemFilesSteps,
  orphanWorkItemFileObjectsSteps,
  type Db,
} from "../db";
import { uploadLocalEvidence, WORK_ITEM_FILE_OBJECT_PREFIX } from "../evidence";
import { journalCaught } from "../journal";
import { RUN_FILE_CHUNK_BYTES } from "../run-files";
import type { WorkFileStorage } from "./store";

export const WORK_FILE_ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;

async function localWorkItemFiles(store: Db) {
  const files = await store.run((q) => localWorkItemFilesSteps(q));
  return files.map((file) => ({ ...file, workItemFile: file.itemId }));
}

export function uploadLocalWorkItemFiles(
  store: Db,
  storage: WorkFileStorage,
  now: () => number = Date.now,
): Promise<number> {
  return uploadLocalEvidence(store, storage, now, localWorkItemFiles);
}

export async function sweepWorkItemFileObjects(
  store: Db,
  storage: WorkFileStorage,
  now: number = Date.now(),
): Promise<number> {
  const objects = storage.objects?.();
  if (!objects) return 0;
  const orphans = await store.run((q) =>
    orphanWorkItemFileObjectsSteps(q, WORK_ITEM_FILE_OBJECT_PREFIX, now - WORK_FILE_ORPHAN_AGE_MS),
  );
  let removed = 0;
  for (const orphan of orphans) {
    try {
      for (let n = 0; n * RUN_FILE_CHUNK_BYTES < orphan.sizeBytes; n++)
        await objects.delete(`${orphan.prefix}/${n}`);
      await deleteEvidenceObject(store, orphan.id);
      removed++;
    } catch (error) {
      journalCaught(error, "work-files.sweepWorkItemFileObjects", null);
    }
  }
  return removed;
}

export async function moveWorkItemFilesToObjects(
  store: Db,
  storage: WorkFileStorage,
  now: () => number = Date.now,
): Promise<{ uploaded: number; removed: number }> {
  const uploaded = await uploadLocalWorkItemFiles(store, storage, now);
  const removed = await sweepWorkItemFileObjects(store, storage, now());
  return { uploaded, removed };
}
