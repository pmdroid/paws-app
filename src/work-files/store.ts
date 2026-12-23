import { createHash } from "node:crypto";
import { isTerminalWorkItemState, ulid } from "../core";
import {
  deleteWorkItemFileSteps,
  deleteWorkItemFilesSteps,
  getWorkItemFileSteps,
  getWorkItemSteps,
  insertWorkItemFileSteps,
  workItemFilesSteps,
  type Db,
  type WorkItemFileDirection,
  type WorkItemFileRecord,
  type WorkItemFileSource,
} from "../db";
import {
  openEvidenceFile,
  removeEvidenceFile,
  writeEvidenceFile,
  type EvidenceStorage,
} from "../evidence";
import { journalCaught } from "../journal";
import {
  checkWorkFile,
  isWorkFileText,
  mib,
  WORK_FILE_INPUT_LIMITS,
  WORK_FILE_OUTPUT_LIMIT,
  type WorkFileRefusal,
} from "./limits";

/** Where the bytes of work item files live: the evidence object store, under its own folder. */
export type WorkFileStorage = EvidenceStorage & {
  secrets?: ((text: string) => Promise<boolean>) | undefined;
};

const SECRET_REFUSAL: WorkFileRefusal = {
  reason: "secret",
  message:
    "This file contains a Paws token. The agent's access was ended. Remove the token and upload again.",
};
const SECRET_CHECK_REFUSAL: WorkFileRefusal = {
  reason: "secret_check",
  message: "The file could not be checked. Try again.",
};
const textDecoder = new TextDecoder("utf-8");

export type AddWorkFileInput = {
  itemId: string;
  direction: WorkItemFileDirection;
  source: WorkItemFileSource;
  filename: string;
  bytes: Uint8Array;
  addedBy?: string | null;
  grantId?: string | null;
  runId?: string | null;
  now?: number;
};

export type AddWorkFileResult =
  | { ok: true; created: boolean; file: WorkItemFileRecord }
  | { ok: false; refusal: WorkFileRefusal };

export type CheckedWorkFile = { filename: string; mediaType: string; bytes: Uint8Array };

/**
 * Checks a set of files a person attaches to one item, against the item's files already stored.
 * All of them are refused when one is, so a person never ends up with half an upload.
 */
export async function checkWorkFileInputs(
  store: Db,
  itemId: string | null,
  files: readonly { name: string; bytes: Uint8Array }[],
): Promise<{ ok: true; files: CheckedWorkFile[] } | { ok: false; refusal: WorkFileRefusal }> {
  const existing =
    itemId === null ? [] : await store.run((q) => workItemFilesSteps(q, itemId, "input"));
  const checked: CheckedWorkFile[] = [];
  for (const file of files) {
    const result = checkWorkFile(file.name, file.bytes);
    if (!result.ok) return result;
    checked.push({ filename: result.filename, mediaType: result.mediaType, bytes: file.bytes });
  }
  const fresh = checked.filter(
    (file) =>
      !existing.some(
        (stored) => stored.filename === file.filename && stored.sha256 === digest(file.bytes),
      ),
  );
  if (existing.length + fresh.length > WORK_FILE_INPUT_LIMITS.files)
    return {
      ok: false,
      refusal: {
        reason: "count",
        message: `A work item takes at most ${WORK_FILE_INPUT_LIMITS.files} attached files.`,
      },
    };
  const total =
    existing.reduce((sum, stored) => sum + stored.sizeBytes, 0) +
    fresh.reduce((sum, file) => sum + file.bytes.byteLength, 0);
  if (total > WORK_FILE_INPUT_LIMITS.bytes)
    return {
      ok: false,
      refusal: {
        reason: "size",
        message: `The files attached to a work item add up to at most ${mib(WORK_FILE_INPUT_LIMITS.bytes)}.`,
      },
    };
  return { ok: true, files: checked };
}

/**
 * Stores one file of a work item: its bytes first, then its row, so a row never names missing
 * bytes. A file with the same name and content in the same direction is kept once.
 */
export async function addWorkItemFile(
  store: Db,
  storage: WorkFileStorage,
  input: AddWorkFileInput,
): Promise<AddWorkFileResult> {
  const checked = checkWorkFile(input.filename, input.bytes);
  if (!checked.ok) return checked;
  const secret = await secretRefusal(storage, checked.mediaType, input.bytes, input.itemId);
  if (secret !== null) return { ok: false, refusal: secret };
  if (input.direction === "output") {
    const outputs = await store.run((q) => workItemFilesSteps(q, input.itemId, "output"));
    const sha256 = digest(input.bytes);
    const same = outputs.find(
      (file) => file.filename === checked.filename && file.sha256 === sha256,
    );
    if (same) return { ok: true, created: false, file: same };
    if (outputs.length >= WORK_FILE_OUTPUT_LIMIT)
      return {
        ok: false,
        refusal: {
          reason: "count",
          message: `This work already produced ${WORK_FILE_OUTPUT_LIMIT} files, the most Paws keeps.`,
        },
      };
  }
  const now = input.now ?? Date.now();
  const id = ulid(now);
  const row: WorkItemFileRecord = {
    id,
    itemId: input.itemId,
    direction: input.direction,
    source: input.source,
    filename: checked.filename,
    mediaType: checked.mediaType,
    sizeBytes: input.bytes.byteLength,
    sha256: digest(input.bytes),
    addedBy: input.addedBy ?? null,
    grantId: input.grantId ?? null,
    runId: input.runId ?? null,
    createdAt: now,
  };
  await writeEvidenceFile(store, storage, { workItemFile: input.itemId }, id, input.bytes, now);
  try {
    const saved = await store.transaction(function* (q) {
      if (input.direction === "input") {
        // Serialize with dismissal and other state changes so a late upload cannot attach to a
        // closed item after its files were removed.
        const item = yield* getWorkItemSteps(q, input.itemId, true);
        if (item === null || isTerminalWorkItemState(item.state)) return null;
      }
      return yield* insertWorkItemFileSteps(q, row);
    });
    if (saved === null) {
      await removeBytes(store, storage, id, input.itemId);
      return {
        ok: false,
        refusal: {
          reason: "not_allowed",
          message: "This work is closed, so it takes no more files.",
        },
      };
    }
    if (!saved.created) await removeBytes(store, storage, id, input.itemId);
    return { ok: true, created: saved.created, file: saved.file };
  } catch (error) {
    await removeBytes(store, storage, id, input.itemId);
    throw error;
  }
}

async function secretRefusal(
  storage: WorkFileStorage,
  mediaType: string,
  bytes: Uint8Array,
  itemId: string,
): Promise<WorkFileRefusal | null> {
  if (!isWorkFileText(mediaType)) return null;
  if (!storage.secrets) return SECRET_CHECK_REFUSAL;
  let found: boolean;
  try {
    found = await storage.secrets(textDecoder.decode(bytes));
  } catch (error) {
    journalCaught(checkFailure(error), "work-files.secrets", itemId);
    return SECRET_CHECK_REFUSAL;
  }
  return found === false ? null : SECRET_REFUSAL;
}

function checkFailure(error: unknown): Error {
  const name = error instanceof Error ? error.name : typeof error;
  const code =
    error !== null && typeof error === "object" && "code" in error ? ` ${String(error.code)}` : "";
  return new Error(`The Paws token check failed: ${name}${code}`);
}

export async function removeAddedWorkItemFiles(
  store: Db,
  storage: WorkFileStorage,
  files: readonly WorkItemFileRecord[],
): Promise<void> {
  for (const file of files) {
    await store.run((q) => deleteWorkItemFileSteps(q, file.id));
    await removeBytes(store, storage, file.id, file.itemId);
  }
}

async function removeBytes(store: Db, storage: WorkFileStorage, id: string, itemId: string) {
  await removeEvidenceFile(store, storage, id).catch((error: unknown) =>
    journalCaught(error, "work-files.removeBytes", itemId),
  );
}

export async function removeWorkItemFiles(
  store: Db,
  storage: WorkFileStorage,
  itemId: string,
): Promise<number> {
  const removed = await store.run((q) => deleteWorkItemFilesSteps(q, itemId));
  for (const id of removed) await removeBytes(store, storage, id, itemId);
  return removed.length;
}

export async function removeWorkItemFile(
  store: Db,
  storage: WorkFileStorage,
  file: { id: string; itemId: string },
): Promise<boolean> {
  const found = await store.run((q) => getWorkItemFileSteps(q, file.id));
  if (found === null) return false;
  await store.run((q) => deleteWorkItemFileSteps(q, file.id));
  await removeBytes(store, storage, file.id, file.itemId);
  return true;
}

export function createFakeWorkFileStorage(
  options: EvidenceStorage & { secrets?: (text: string) => Promise<boolean> },
): WorkFileStorage & { scanned: string[] } {
  const scanned: string[] = [];
  const secrets = options.secrets ?? (async () => false);
  return {
    root: options.root,
    objects: options.objects,
    scanned,
    async secrets(text: string) {
      scanned.push(text);
      return secrets(text);
    },
  };
}

export async function listWorkItemFiles(
  store: Db,
  itemId: string,
  direction?: WorkItemFileDirection,
): Promise<WorkItemFileRecord[]> {
  return store.run((q) => workItemFilesSteps(q, itemId, direction));
}

/** The file's row and bytes, checked against the size and digest its row recorded. */
export async function readWorkItemFile(
  store: Db,
  storage: WorkFileStorage,
  id: string,
): Promise<{ file: WorkItemFileRecord; bytes: Uint8Array } | null> {
  const file = await store.run((q) => getWorkItemFileSteps(q, id));
  if (file === null) return null;
  const opened = await openEvidenceFile(store, storage, id);
  if (opened === null) return null;
  const bytes = new Uint8Array(await new Response(opened.body).arrayBuffer());
  if (bytes.byteLength !== file.sizeBytes || digest(bytes) !== file.sha256) return null;
  return { file, bytes };
}

export async function readWorkItemFileStart(
  store: Db,
  storage: WorkFileStorage,
  id: string,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const file = await store.run((q) => getWorkItemFileSteps(q, id));
  if (file === null) return null;
  const length = Math.min(Math.max(0, Math.floor(maxBytes)), file.sizeBytes);
  if (length === 0) return new Uint8Array(0);
  const opened = await openEvidenceFile(store, storage, id, { start: 0, end: length - 1 });
  if (opened === null || opened.size !== file.sizeBytes) return null;
  const bytes = new Uint8Array(await new Response(opened.body).arrayBuffer());
  return bytes.byteLength === length ? bytes : null;
}

export function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
