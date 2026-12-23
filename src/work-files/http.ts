import { ULID_PATTERN } from "../core";
import {
  auditWorkspaceAccessSteps,
  deleteWorkItemFileSteps,
  getEvidenceSteps,
  getWorkItemFileSteps,
  workItemFilesSteps,
  workspaceMemberNamesSteps,
  type Db,
  type WorkItemFileRecord,
} from "../db";
import { openEvidenceFile, parseRange, removeEvidenceFile } from "../evidence";
import { journalCaught } from "../journal";
import { createBodyReader } from "../webhook-body";
import type { WorkspacePrincipal } from "../workspace";
import {
  addWorkFilesAccess,
  deleteWorkFileAccess,
  seeWorkFiles,
  type WorkFilesSeen,
} from "./access";
import {
  WORK_FILE_INPUT_LIMITS,
  WORK_FILE_MAX_BYTES,
  WORK_FILE_TYPES_TEXT,
  workFileDownloadName,
  workFileServedType,
} from "./limits";
import { WORK_FILES_API_PATH, workFilePath } from "./publisher";
import {
  addWorkItemFile,
  checkWorkFileInputs,
  removeAddedWorkItemFiles,
  removeWorkItemFiles,
  type WorkFileStorage,
} from "./store";
import {
  TOO_MANY_UPLOADS,
  uploadLimits,
  type UploadLimits,
  type UploadMember,
} from "./upload-limits";

/** One file as the work item page shows it. */
export type WorkFileView = {
  id: string;
  filename: string;
  mediaType: string;
  sizeBytes: number;
  source: WorkItemFileRecord["source"];
  addedByName: string | null;
  createdAt: number;
  url: string;
};

/** `GET /api/work/files?item=<id>`: the files of one item with no issue, and whether you may add. */
export type WorkFilesResponse = {
  itemId: string;
  canAdd: boolean;
  /** Why the signed-in person may not add files, when they may not. */
  reason: string | null;
  limits: { maxFileBytes: number; maxFiles: number; maxBytes: number; types: string };
  inputs: WorkFileView[];
  outputs: WorkFileView[];
};

export type WorkFilesRequestOptions = {
  store: Db;
  storage: WorkFileStorage | undefined;
  principal: WorkspacePrincipal | undefined;
  now?: () => number;
  /** The shared upload limits unless a test passes its own. */
  uploads?: UploadLimits;
};

const PRIVATE = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const NOT_FOUND = "This work is not available.";
const FILE_NOT_FOUND = "Not found.";
export const WORK_FILE_DELETE_FORBIDDEN = "You cannot delete this file.";
const FILE_METHODS = "GET, HEAD, DELETE";
const MAX_UPLOAD = WORK_FILE_INPUT_LIMITS.bytes + 1024 * 1024;

/** Whether a path is one this module serves. */
export function isWorkFilesPath(path: string): boolean {
  return path === WORK_FILES_API_PATH || path.startsWith(`${WORK_FILES_API_PATH}/`);
}

/**
 * The files of work that has no issue. Work that came from Linear keeps its files in Linear, so
 * these routes answer 404 for it. Any other path returns null.
 *
 * `POST /api/work/files?item=<id>` answers 429 with `retry-after` in seconds and
 * `{ error: "Too many uploads. Try again later." }` once the member uploaded 120 files in the
 * past hour, counting the New work form too. It answers 429 with `retry-after: 5` and
 * `{ error: "Too many uploads at once. Try again in a few seconds." }` while 4 uploads are being
 * read. Neither reads the body.
 */
export async function handleWorkFilesRequest(
  request: Request,
  options: WorkFilesRequestOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!isWorkFilesPath(url.pathname)) return null;
  const { principal } = options;
  if (principal === undefined)
    return Response.json({ error: "Sign in to Paws." }, { status: 401, headers: PRIVATE });
  if (url.pathname === WORK_FILES_API_PATH) return listOrAdd(request, url, options, principal);
  if (!FILE_METHODS.split(", ").includes(request.method))
    return new Response(null, { status: 405, headers: { ...PRIVATE, allow: FILE_METHODS } });
  const id = fileId(url.pathname);
  if (request.method === "DELETE") return remove(id, options, principal);
  return download(request, id, options, principal);
}

/** Null when the person may add files to the item, else why not. */
function addRefusal(principal: WorkspacePrincipal, seen: WorkFilesSeen): string | null {
  const access = addWorkFilesAccess(principal, seen);
  return access.status === "forbidden" ? access.reason : null;
}

async function listOrAdd(
  request: Request,
  url: URL,
  options: WorkFilesRequestOptions,
  principal: WorkspacePrincipal,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST")
    return new Response(null, { status: 405, headers: { ...PRIVATE, allow: "GET, POST" } });
  const itemId = url.searchParams.get("item") ?? "";
  const seen = await seeWorkFiles(options.store, principal, itemId);
  if (seen === null) return Response.json({ error: NOT_FOUND }, { status: 404, headers: PRIVATE });
  if (request.method === "GET")
    return Response.json(await filesResponse(options, principal, seen), { headers: PRIVATE });
  const refusal = addRefusal(principal, seen);
  if (refusal !== null) return Response.json({ error: refusal }, { status: 403, headers: PRIVATE });
  if (!options.storage)
    return Response.json(
      { error: "Paws has no place to keep files." },
      { status: 503, headers: PRIVATE },
    );
  const uploads = options.uploads ?? uploadLimits;
  const admitted = uploads.admit(request, principal, MAX_UPLOAD);
  if (!admitted.ok) return tooManyUploads(admitted.error, admitted.retryAfterSeconds);
  try {
    const files = await formFiles(request);
    if (typeof files === "string")
      return Response.json(
        { error: files },
        { status: files === TOO_LARGE ? 413 : 400, headers: PRIVATE },
      );
    const wait = uploads.take(principal, files.length);
    if (wait !== null) return tooManyUploads(TOO_MANY_UPLOADS, wait);
    const stored = await storeWorkFormFiles(options.store, options.storage, {
      itemId,
      userId: principal.userId,
      files,
      ...(options.now ? { now: options.now() } : {}),
    });
    if (stored !== null) return Response.json({ error: stored }, { status: 400, headers: PRIVATE });
    return Response.json(await filesResponse(options, principal, seen), {
      status: 201,
      headers: PRIVATE,
    });
  } finally {
    admitted.release();
  }
}

function tooManyUploads(error: string, retryAfterSeconds: number): Response {
  return Response.json(
    { error },
    { status: 429, headers: { ...PRIVATE, "retry-after": String(retryAfterSeconds) } },
  );
}

const TOO_LARGE = "The files are too large to send at once.";
/** Uploads read at once, and the bytes they may hold in memory together. */
const readUpload = createBodyReader({ slots: 4, maxBufferedBytes: 4 * MAX_UPLOAD });

/** The `file` fields of a form upload, or what is wrong with it. */
async function formFiles(
  request: Request,
): Promise<{ name: string; bytes: Uint8Array }[] | string> {
  const body = await readUpload(request, MAX_UPLOAD, 60_000);
  if (body instanceof Response) return body.status === 413 ? TOO_LARGE : "Send the files again.";
  let form: Awaited<ReturnType<Request["formData"]>>;
  try {
    form = await new Response(body, {
      headers: { "content-type": request.headers.get("content-type") ?? "" },
    }).formData();
  } catch (error) {
    journalCaught(error, "work-files.formFiles", null);
    return "Send the files as a form.";
  }
  return readFormFiles(form);
}

/** The `file` fields of a parsed form, or what is wrong with them. */
export async function readFormFiles(
  form: Awaited<ReturnType<Request["formData"]>>,
): Promise<{ name: string; bytes: Uint8Array }[] | string> {
  const files: { name: string; bytes: Uint8Array }[] = [];
  for (const value of form.getAll("file") as Bun.FormDataEntryValue[]) {
    if (typeof value === "string") return "Attach files, not text.";
    if (value.size > WORK_FILE_MAX_BYTES * 2) return TOO_LARGE;
    files.push({ name: value.name, bytes: new Uint8Array(await value.arrayBuffer()) });
  }
  if (files.length === 0) return "Choose a file to attach.";
  if (files.length > WORK_FILE_INPUT_LIMITS.files)
    return `Attach at most ${WORK_FILE_INPUT_LIMITS.files} files.`;
  return files;
}

/**
 * Stores files a person attaches to an item: all of them, or none when one is refused. Each file
 * is a millisecond after the one before, so they list in the order attached. Null when they were
 * stored, else why not, written for that person.
 */
export async function storeWorkFormFiles(
  store: Db,
  storage: WorkFileStorage,
  input: {
    itemId: string;
    userId: string;
    files: readonly { name: string; bytes: Uint8Array }[];
    now?: number;
  },
): Promise<string | null> {
  const checked = await checkWorkFileInputs(store, input.itemId, input.files);
  if (!checked.ok) return checked.refusal.message;
  const at = input.now ?? Date.now();
  const added: WorkItemFileRecord[] = [];
  for (const [index, file] of checked.files.entries()) {
    const result = await addWorkItemFile(store, storage, {
      itemId: input.itemId,
      direction: "input",
      source: "person",
      filename: file.filename,
      bytes: file.bytes,
      addedBy: input.userId,
      now: at + index,
    });
    if (!result.ok) {
      await removeAddedWorkItemFiles(store, storage, added);
      return result.refusal.message;
    }
    if (result.created) added.push(result.file);
  }
  return null;
}

async function filesResponse(
  options: WorkFilesRequestOptions,
  principal: WorkspacePrincipal,
  seen: WorkFilesSeen,
): Promise<WorkFilesResponse> {
  const { files, members } = await options.store.run(function* (q) {
    const rows = yield* workItemFilesSteps(q, seen.item.id);
    const named = rows.some((row) => row.addedBy !== null)
      ? yield* workspaceMemberNamesSteps(q, principal.workspaceId)
      : [];
    return { files: rows, members: named };
  });
  const view = (row: WorkItemFileRecord): WorkFileView => ({
    id: row.id,
    filename: row.filename,
    mediaType: row.mediaType,
    sizeBytes: row.sizeBytes,
    source: row.source,
    addedByName:
      row.addedBy === null
        ? null
        : (members.find((member) => member.id === row.addedBy)?.name ?? null),
    createdAt: row.createdAt,
    url: workFilePath(row.id),
  });
  const reason = options.storage ? addRefusal(principal, seen) : "Paws has no place to keep files.";
  return {
    itemId: seen.item.id,
    canAdd: reason === null,
    reason,
    limits: {
      maxFileBytes: WORK_FILE_MAX_BYTES,
      maxFiles: WORK_FILE_INPUT_LIMITS.files,
      maxBytes: WORK_FILE_INPUT_LIMITS.bytes,
      types: WORK_FILE_TYPES_TEXT,
    },
    inputs: files.filter((row) => row.direction === "input").map(view),
    outputs: files.filter((row) => row.direction === "output").map(view),
  };
}

function fileId(path: string): string {
  try {
    return decodeURIComponent(path.slice(WORK_FILES_API_PATH.length + 1));
  } catch {
    return "";
  }
}

const fileNotFound = () =>
  Response.json({ error: FILE_NOT_FOUND }, { status: 404, headers: PRIVATE });

async function download(
  request: Request,
  id: string,
  options: WorkFilesRequestOptions,
  principal: WorkspacePrincipal,
): Promise<Response> {
  if (!ULID_PATTERN.test(id) || !options.storage) return fileNotFound();
  const file = await options.store.run((q) => getWorkItemFileSteps(q, id));
  if (file === null) return fileNotFound();
  if ((await seeWorkFiles(options.store, principal, file.itemId)) === null) return fileNotFound();
  const size = file.sizeBytes;
  const headers: Record<string, string> = {
    ...PRIVATE,
    "content-type": workFileServedType(file.mediaType),
    "content-disposition": attachment(workFileDownloadName(file.filename, file.mediaType)),
    "content-security-policy": "sandbox; default-src 'none'",
    "cross-origin-resource-policy": "same-origin",
    "accept-ranges": "bytes",
  };
  const header = request.headers.get("range");
  const range = header === null ? null : parseRange(header, size);
  if (range === "unsatisfiable")
    return new Response(null, {
      status: 416,
      headers: { ...headers, "content-range": `bytes */${size}` },
    });
  const opened = await openEvidenceFile(options.store, options.storage, id, range ?? undefined);
  if (opened === null || opened.size !== size) return fileNotFound();
  const head = request.method === "HEAD";
  if (head && opened.body instanceof ReadableStream) await opened.body.cancel();
  if (range === null)
    return new Response(head ? null : opened.body, {
      status: 200,
      headers: { ...headers, "content-length": String(size) },
    });
  return new Response(head ? null : opened.body, {
    status: 206,
    headers: {
      ...headers,
      "content-length": String(range.end - range.start + 1),
      "content-range": `bytes ${range.start}-${range.end}/${size}`,
    },
  });
}

function attachment(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

async function remove(
  id: string,
  options: WorkFilesRequestOptions,
  principal: WorkspacePrincipal,
): Promise<Response> {
  const access = await deleteWorkFileAccess(options.store, principal, id);
  if (access.status === "forbidden")
    return Response.json({ error: WORK_FILE_DELETE_FORBIDDEN }, { status: 403, headers: PRIVATE });
  if (access.status === "hidden" || access.file === undefined) return fileNotFound();
  const { storage } = options;
  if (!storage)
    return Response.json(
      { error: "Paws has no place to keep files." },
      { status: 503, headers: PRIVATE },
    );
  const file = access.file;
  const audit = {
    workspaceId: principal.workspaceId,
    userId: principal.userId,
    action: "work_file.deleted",
    subject: `${file.itemId}/${file.id} ${file.filename}`,
    now: options.now?.() ?? Date.now(),
  };
  const evidence = await options.store.transaction(function* (q) {
    yield* deleteWorkItemFileSteps(q, file.id);
    yield* auditWorkspaceAccessSteps(q, audit);
    return yield* getEvidenceSteps(q, file.id);
  });
  if (evidence === null)
    await removeEvidenceFile(options.store, storage, file.id).catch((error: unknown) =>
      journalCaught(error, "work-files.remove", file.itemId),
    );
  return new Response(null, { status: 204, headers: PRIVATE });
}

/**
 * The New work form's files: `admit` takes a shared upload slot before the form is read, `check`
 * counts and checks the form's `file` fields before the work is saved, and its `keep` stores them
 * on the saved item before the work starts.
 */
export function workFormFiles(
  store: Db,
  storage: WorkFileStorage,
  uploads: UploadLimits = uploadLimits,
) {
  return {
    admit(request: Request, member: UploadMember, maxBytes: number) {
      return uploads.admit(request, member, maxBytes);
    },
    remove(itemId: string) {
      return removeWorkItemFiles(store, storage, itemId);
    },
    async check(form: Awaited<ReturnType<Request["formData"]>>, member: UploadMember) {
      if (form.getAll("file").length === 0) return { ok: true as const, keep: async () => null };
      const files = await readFormFiles(form);
      if (typeof files === "string") return { ok: false as const, error: files };
      const wait = uploads.take(member, files.length);
      if (wait !== null)
        return { ok: false as const, error: TOO_MANY_UPLOADS, retryAfterSeconds: wait };
      const checked = await checkWorkFileInputs(store, null, files);
      if (!checked.ok) return { ok: false as const, error: checked.refusal.message };
      return {
        ok: true as const,
        keep: (itemId: string, userId: string, now?: number) =>
          storeWorkFormFiles(store, storage, {
            itemId,
            userId,
            files,
            ...(now !== undefined ? { now } : {}),
          }),
      };
    },
  };
}
