import {
  getEvidenceSteps,
  getVisualReviewMarkSteps,
  getWorkItemSteps,
  uploadedEvidenceUrlSteps,
  type Q,
  type Db,
  itemVisibleWith,
} from "../db";
import { openEvidenceFile, type EvidenceObjects } from "./objects";
import { ULID_PATTERN } from "../core";

const EVIDENCE_API_PATH = "/api/evidence/";

export function isEvidenceFilePath(path: string): boolean {
  return path.startsWith(EVIDENCE_API_PATH) && !path.slice(EVIDENCE_API_PATH.length).includes("/");
}

export type EvidenceRequestOptions = {
  store: Db;
  root: string;
  objects?: EvidenceObjects;
  sessionIds: readonly string[] | undefined;
};

const PRIVATE = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
};

export async function handleEvidenceRequest(
  request: Request,
  options: EvidenceRequestOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!isEvidenceFilePath(path)) return null;
  if (options.sessionIds === undefined)
    return Response.json({ error: "Sign in to Paws." }, { status: 401, headers: PRIVATE });
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { ...PRIVATE, allow: "GET, HEAD" } });
  const id = path.slice(EVIDENCE_API_PATH.length);
  if (!ULID_PATTERN.test(id)) return notFound();
  const store = options.store;
  const evidence = await store.run(function* (q) {
    return (yield* getEvidenceSteps(q, id)) ?? (yield* markedEvidenceSteps(q, id));
  });
  if (evidence === null) return notFound();
  const item = await store.run((q) => getWorkItemSteps(q, evidence.itemId));
  if (item === null || !itemVisibleWith(item, options.sessionIds)) return notFound();
  if ("copyDeletedAt" in evidence && evidence.copyDeletedAt)
    return Response.json(
      {
        error: "Paws deleted its copy. The file is on the pull request.",
        url: await store.run((q) => uploadedEvidenceUrlSteps(q, id)),
      },
      { status: 410, headers: PRIVATE },
    );
  const size = evidence.sizeBytes;
  const headers: Record<string, string> = {
    ...PRIVATE,
    "content-type": evidence.mediaType,
    "content-disposition": disposition(evidence.displayName),
    "accept-ranges": "bytes",
  };
  const header = request.headers.get("range");
  const range = header === null ? null : parseRange(header, size);
  if (range === "unsatisfiable")
    return new Response(null, {
      status: 416,
      headers: { ...headers, "content-range": `bytes */${size}` },
    });
  const head = request.method === "HEAD";
  const file = await openEvidenceFile(options.store, options, id, range ?? undefined);
  if (file === null || file.size !== size) return notFound();
  if (head && file.body instanceof ReadableStream) await file.body.cancel();
  if (range === null)
    return new Response(head ? null : file.body, {
      status: 200,
      headers: { ...headers, "content-length": String(size) },
    });
  return new Response(head ? null : file.body, {
    status: 206,
    headers: {
      ...headers,
      "content-length": String(range.end - range.start + 1),
      "content-range": `bytes ${range.start}-${range.end}/${size}`,
    },
  });
}

function* markedEvidenceSteps(q: Q, id: string) {
  const mark = yield* getVisualReviewMarkSteps(q, id);
  if (mark === null) return null;
  const marked = yield* getEvidenceSteps(q, mark.evidenceId);
  return {
    itemId: mark.itemId,
    sizeBytes: mark.sizeBytes,
    mediaType: "image/png",
    displayName: `marked-${marked?.displayName ?? "screenshot.png"}`,
  };
}

function notFound(): Response {
  return Response.json({ error: "Not found." }, { status: 404, headers: PRIVATE });
}

export function parseRange(
  header: string,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return null;
  const [, first = "", last = ""] = match;
  if (first === "" && last === "") return null;
  if (first === "") {
    const suffix = Number(last);
    if (suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  if (last !== "" && Number(last) < start) return null;
  if (start >= size) return "unsatisfiable";
  return { start, end };
}

function disposition(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `inline; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
