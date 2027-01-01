import { createHash } from "node:crypto";
import { readEvidenceBytes, type EvidenceStorage } from "../evidence";
import { inertMarkdown } from "../core";
import { type StoredEvidence, type Db } from "../db";
import { journalCaught } from "../journal";
import { EVIDENCE_INLINE_LIMITS, evidenceFilesSteps } from "./artifacts";

export const PULL_REQUEST_SCREENSHOT_LIMIT = 20;

export const screenshotLine = ({ displayName }: StoredEvidence, link: string) =>
  `![${inertMarkdown(displayName)}](${link})`;

const screenshotSection = (rows: StoredEvidence[], links: string[]) =>
  ["## Screenshots", ...rows.map((row, index) => screenshotLine(row, links[index]!))].join("\n\n");

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

export async function pullRequestScreenshotRows(
  store: Db,
  itemId: string,
): Promise<StoredEvidence[]> {
  return (await store.run((q) => evidenceFilesSteps(q, itemId)))
    .filter(
      (row) =>
        !row.copyDeletedAt &&
        EXTENSIONS[row.mediaType] !== undefined &&
        row.sizeBytes <= EVIDENCE_INLINE_LIMITS.image,
    )
    .slice(0, PULL_REQUEST_SCREENSHOT_LIMIT);
}

export async function pullRequestScreenshots(input: {
  db: Db;
  itemId: string;
  storage: EvidenceStorage | undefined;
  store: (files: { bytes: Uint8Array; extension: string }[]) => Promise<string[]>;
  journal?: (line: string) => void;
}): Promise<string> {
  const rows = await pullRequestScreenshotRows(input.db, input.itemId);
  if (rows.length === 0 || input.storage === undefined) return "";
  const storage = input.storage;
  try {
    const files = await Promise.all(
      rows.map(async (row) => ({
        bytes: await readPullRequestFile(input.db, storage, row),
        extension: EXTENSIONS[row.mediaType]!,
      })),
    );
    return screenshotSection(rows, await input.store(files));
  } catch (error) {
    journalCaught(
      error,
      "orchestrator.publishForMerge.screenshots",
      input.itemId,
      undefined,
      input.journal,
    );
    return "";
  }
}

export async function readPullRequestFile(
  store: Db,
  storage: EvidenceStorage,
  row: StoredEvidence,
): Promise<Uint8Array> {
  if (row.copyDeletedAt) throw new Error("Paws deleted its copy of this file.");
  const bytes = await readEvidenceBytes(store, storage, row.id);
  if (
    bytes.byteLength !== row.sizeBytes ||
    createHash("sha256").update(bytes).digest("hex") !== row.sha256
  )
    throw new Error(`Evidence file ${row.id} failed its integrity check`);
  return bytes;
}
