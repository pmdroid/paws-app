import {
  deletesUploadedEvidence,
  getWorkItemSteps,
  lockUploadedCopySteps,
  recordCopyDeletedSteps,
  uploadedCopiesSteps,
  type Db,
  type Q,
  type UploadedCopy,
  type WorkItemRecord,
} from "../db";
import { removeEvidenceFile, type EvidenceStorage } from "../evidence";
import { readyValue } from "../git";
import { journalCaught } from "../journal";
import type { CodeHost } from "../plugins";
import { rejectedEvidenceIdsSteps } from "../questions";

export const UPLOADED_COPIES_JOB = "evidence.delete-uploaded";
export const UPLOADED_COPIES_EVERY_MS = 86_400_000;
const FILES_PER_STEP = 200;

/* Invariant: The time is saved only once the file is gone. A run that broke off in between finds the
 * row again, and removing a file twice does no harm.
 */
export async function deleteUploadedCopies(input: {
  store: Db;
  storage: EvidenceStorage | undefined;
  hostFor(item: WorkItemRecord, repository: string): Promise<Pick<CodeHost, "changes"> | null>;
  now(): number;
  signal: AbortSignal;
  perStep?: number;
}): Promise<number> {
  const { store, storage, now, signal, perStep: limit = FILES_PER_STEP } = input;
  if (!storage) return 0;
  let deleted = 0;
  for (let after = ""; await deletesUploadedEvidence(store);) {
    signal.throwIfAborted();
    const copies = await store.run((q) => uploadedCopiesSteps(q, { after, limit }));
    const ended = new Map<string, Promise<boolean>>();
    for (const copy of copies) {
      signal.throwIfAborted();
      const pull = JSON.stringify([copy.itemId, copy.destination, copy.pullRequest]);
      if (!ended.has(pull)) ended.set(pull, pullEnded(input, copy));
      if (!(await ended.get(pull))) continue;
      if (!(await store.transaction((q) => deletableSteps(q, copy)))) continue;
      try {
        await removeEvidenceFile(store, storage, copy.id);
        await store.run((q) => recordCopyDeletedSteps(q, copy.id, now()));
        deleted++;
      } catch (error) {
        journalCaught(error, "uploaded-copies.remove", copy.itemId);
      }
    }
    if (copies.length < limit) break;
    after = copies.at(-1)!.id;
  }
  return deleted;
}

function* deletableSteps(q: Q, copy: UploadedCopy) {
  if (!(yield* lockUploadedCopySteps(q, copy))) return false;
  return !(yield* rejectedEvidenceIdsSteps(q, copy.itemId)).has(copy.id);
}

/* Why: Without a clear answer from the code host the pull request may still be open, so the copy stays. */
async function pullEnded(
  { store, hostFor, signal }: Parameters<typeof deleteUploadedCopies>[0],
  { itemId, destination: repository, pullRequest: number }: UploadedCopy,
): Promise<boolean> {
  try {
    const item = await store.run((q) => getWorkItemSteps(q, itemId));
    const host = item && (await hostFor(item, repository));
    if (!host) return false;
    const change = readyValue(await host.changes.read({ repository, number }, { signal }));
    return change?.state === "merged" || change?.state === "closed";
  } catch (error) {
    signal.throwIfAborted();
    journalCaught(error, "uploaded-copies.pull", itemId);
    return false;
  }
}
