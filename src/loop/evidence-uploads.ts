import { hostPart } from "../code-host";
import {
  addEvidenceUploadsSteps,
  finishEvidenceUploadSteps,
  getEvidenceUploadSteps,
  getPublishedHeadSteps,
  getPullRequestTextSteps,
  getWorkItemSteps,
  listEvidenceUploadsSteps,
  loseEvidenceUploadSteps,
  savePullRequestTextSteps,
  startEvidenceUploadSteps,
  type Db,
  type EvidenceUpload,
  type EvidenceUploadResult,
  type EvidenceUploadTry,
  type Q,
  type StoredEvidence,
  type WorkItemRecord,
} from "../db";
import type { EvidenceStorage } from "../evidence";
import { readyValue } from "../git";
import type { AttachResult, ChangeRef, CodeHost, HostAnswer, HostAttachment } from "../plugins";
import { evidenceFilesSteps } from "./artifacts";
import { readPullRequestFile, screenshotLine } from "./pull-screenshots";
import { publishedMarker } from "./publish-change";

const START = "<!-- paws:evidence -->";
const END = "<!-- /paws:evidence -->";

const EXTENSIONS: Record<StoredEvidence["mediaType"], string> = {
  "application/json": "json",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/webm": "webm",
};

type UploadHost = Pick<CodeHost, "changes" | "attach">;
type UploadedFile = { file: StoredEvidence; url: string };
type Pull = { itemId: string; ref: ChangeRef };

export function* uploadPullRequestEvidenceSteps(q: Q, { itemId, ref }: Pull, now: number) {
  const { repository: destination, number: pullRequest } = ref;
  const files = (yield* evidenceFilesSteps(q, itemId)).filter((file) => !file.copyDeletedAt);
  yield* addEvidenceUploadsSteps(q, { itemId, destination, pullRequest, files, now });
}

/* Invariant: Only text between Paws' own two marks changes. Without them the text stays as it is. */
export function withUploadedLinks(text: string, uploads: readonly UploadedFile[]): string {
  const from = text.indexOf(START) + START.length;
  const to = text.indexOf(END, from);
  if (from < START.length || to < 0) return text;
  const blocks = text
    .slice(from, to)
    .split(/(?:\r?\n){2,}/)
    .map((block) => block.trim())
    .filter(Boolean);
  const missing = uploads.filter(({ url }) => !blocks.some((block) => block.endsWith(`](${url})`)));
  if (!missing.length) return text;
  for (const { file, url } of missing) {
    const video = file.mediaType.startsWith("video/");
    const line = screenshotLine(file, url).slice(video ? 1 : 0);
    const shown = blocks.findIndex(
      (block) =>
        block.startsWith(screenshotLine(file, "").slice(0, -1)) && block.includes(file.sha256),
    );
    if (shown >= 0) blocks[shown] = line;
    else blocks.push(...(blocks.length ? [] : [video ? "## Videos" : "## Screenshots"]), line);
  }
  return `${text.slice(0, from)}\n\n${blocks.map((block) => `${block}\n\n`).join("")}${text.slice(to)}`;
}

function* pullUploadsSteps(q: Q, { itemId, ref }: Pull) {
  const files = yield* evidenceFilesSteps(q, itemId);
  const rows = (yield* listEvidenceUploadsSteps(q, [itemId])).filter(
    (row) => row.destination === ref.repository && row.pullRequest === ref.number,
  );
  const uploads = files.flatMap((file) =>
    rows.filter(({ evidenceId }) => evidenceId === file.id).map((row) => ({ file, ...row })),
  );
  return {
    open: uploads.some(({ state }) => state === "waiting" || state === "sending"),
    uploaded: uploads.flatMap(({ file, state, url }) =>
      state === "confirmed" && url ? [{ file, url }] : [],
    ),
  };
}

export async function pullRequestEvidenceSection(input: {
  store: Db;
  host: Pick<CodeHost, "attach">;
  itemId: string;
  ref: ChangeRef | null;
  storage: EvidenceStorage | undefined;
  screenshots: string;
}): Promise<string> {
  const { store, itemId, ref, screenshots } = input;
  if (!input.host.attach || !input.storage) return screenshots;
  if (!(await store.run((q) => evidenceFilesSteps(q, itemId))).length) return screenshots;
  const section = [START, screenshots, END].filter(Boolean).join("\n\n");
  if (!ref) return section;
  const { uploaded } = await store.run((q) => pullUploadsSteps(q, { itemId, ref }));
  return withUploadedLinks(section, uploaded);
}

/* Why: The last upload to settle writes every link in one edit. */
export async function showEvidenceUploads(
  input: Pull & { store: Db; host: Pick<CodeHost, "changes">; now: number; signal?: AbortSignal },
): Promise<void> {
  const { store, itemId, ref, now } = input;
  const { changes } = input.host;
  const call = input.signal ? { signal: input.signal } : {};
  const { linked, head, open, uploaded } = await store.transaction(function* (q) {
    const uploads = yield* pullUploadsSteps(q, input);
    const text = yield* getPullRequestTextSteps(q, itemId);
    if (text && !uploads.open && uploads.uploaded.length) {
      const body = withUploadedLinks(text.body, uploads.uploaded);
      const evidence = withUploadedLinks(text.evidence, uploads.uploaded);
      if (body !== text.body)
        yield* savePullRequestTextSteps(q, itemId, { ...text, body, evidence }, now);
    }
    return {
      ...uploads,
      linked: Boolean((yield* getWorkItemSteps(q, itemId))?.linkedPull),
      head: yield* getPublishedHeadSteps(q, itemId),
    };
  });
  if (open || !uploaded.length) return;
  if (!linked) {
    const change = readyValue(await changes.read(ref, call));
    if (!change) return;
    const body = withUploadedLinks(change.body, uploaded);
    if (body !== change.body) readyValue(await changes.edit(ref, { body }, call));
    return;
  }
  if (!head) return;
  for (const { id, kind, body } of readyValue(await changes.comments(ref, call))) {
    if (kind !== "conversation" || !body.includes(publishedMarker(head))) continue;
    const next = withUploadedLinks(body, uploaded);
    if (next !== body) readyValue(await changes.editComment(ref, id, next, call));
  }
}

export async function runEvidenceUpload(input: {
  store: Db;
  job: EvidenceUploadTry;
  storage: EvidenceStorage | undefined;
  hostFor(item: WorkItemRecord, repository: string): Promise<UploadHost | null>;
  now(): number;
  signal: AbortSignal;
}): Promise<void> {
  const { store, job, now, signal } = input;
  const { row, item } = await store.run(function* (q) {
    const upload = yield* getEvidenceUploadSteps(q, job.uploadId);
    return { row: upload, item: upload && (yield* getWorkItemSteps(q, upload.itemId)) };
  });
  if (!row || !item) return;
  const ref = { repository: row.destination, number: row.pullRequest };
  const host = await input.hostFor(item, row.destination);
  if (row.state === "waiting") {
    const ready = await prepared(input, row, host);
    if ("state" in ready) {
      await store.run((q) => settleSteps(q, job, ready, now()));
    } else if (await store.run((q) => startEvidenceUploadSteps(q, job, now()))) {
      const result = await sent(() => ready.attach(ref, ready.file, { signal }));
      await store.run((q) => finishEvidenceUploadSteps(q, job, result, now()));
    }
  } else if (row.state === "sending") {
    await store.run((q) => loseEvidenceUploadSteps(q, job, now()));
  }
  if (host) await showEvidenceUploads({ store, host, itemId: item.id, ref, now: now(), signal });
}

function* settleSteps(q: Q, job: EvidenceUploadTry, result: EvidenceUploadResult, now: number) {
  if (yield* startEvidenceUploadSteps(q, job, now))
    yield* finishEvidenceUploadSteps(q, job, result, now);
}

async function prepared(
  { store, storage }: { store: Db; storage: EvidenceStorage | undefined },
  row: EvidenceUpload,
  host: UploadHost | null,
): Promise<
  EvidenceUploadResult | { attach: NonNullable<CodeHost["attach"]>; file: HostAttachment }
> {
  const failed = (error: string) => ({ state: "failed", error }) as const;
  if (!host) return failed("Paws has no connection to the repository's code host.");
  const attach = hostPart(host, "attach");
  if ("state" in attach)
    return { state: "unsupported", error: "The code host can't take files from Paws." };
  const file = (await store.run((q) => evidenceFilesSteps(q, row.itemId))).find(
    ({ id }) => id === row.evidenceId,
  );
  if (!file) return failed("The file is no longer part of the evidence for this work.");
  if (!storage) return failed("Paws has no storage for evidence files.");
  try {
    const bytes = await readPullRequestFile(store, storage, file);
    const name = `${file.sha256}.${EXTENSIONS[file.mediaType]}`;
    return { attach, file: { name, contentType: file.mediaType, bytes } };
  } catch (error) {
    return failed(messageOf(error));
  }
}

async function sent(
  attach: () => Promise<HostAnswer<AttachResult>>,
): Promise<EvidenceUploadResult> {
  try {
    const answer = await attach();
    if (answer.state !== "ready") return { state: "failed", error: answer.message };
    const { value } = answer;
    if (value.outcome !== "attached")
      return {
        state: value.outcome === "unsupported" ? "unsupported" : "uncertain",
        error: value.message,
      };
    return { state: "confirmed", url: value.url, ...(value.id ? { hostId: value.id } : {}) };
  } catch (error) {
    return { state: "uncertain", error: messageOf(error) };
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
