import { createHash } from "node:crypto";
import { readEvidenceBytes, type EvidenceStorage } from "../evidence";
import { listEvidenceSteps, type StoredEvidence, type Db } from "../db";
import type { StoredEvidenceFiles } from "../github";
import { journalCaught } from "../journal";
import { rejectedEvidenceIdsSteps } from "../questions";
import { EVIDENCE_INLINE_LIMITS } from "./artifacts";

export const PULL_REQUEST_SCREENSHOT_LIMIT = 20;
const ATTACHMENT_IMAGE_LIMIT = 10 * 1024 * 1024;

export type PullRequestScreenshots = { section: string; rows: StoredEvidence[]; links: string[] };

export type AttachScreenshot = (file: {
  name: string;
  contentType: string;
  bytes: Uint8Array;
}) => Promise<string>;

const NO_SCREENSHOTS: PullRequestScreenshots = { section: "", rows: [], links: [] };

const screenshotSection = (rows: StoredEvidence[], links: string[]) =>
  [
    "## Screenshots",
    ...rows.map(
      (row, index) => `![${row.displayName.replace(/[\\[\]]/g, "\\$&")}](${links[index]})`,
    ),
  ].join("\n\n");

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

export async function pullRequestScreenshotRows(
  store: Db,
  itemId: string,
): Promise<StoredEvidence[]> {
  const rejected = await store.run((q) => rejectedEvidenceIdsSteps(q, itemId));
  const latest = new Map<string, StoredEvidence>();
  for (const row of await store.run((q) => listEvidenceSteps(q, itemId)))
    latest.set(JSON.stringify([row.checkId, row.displayName]), row);
  return [...latest.values()]
    .filter(
      (row) =>
        !rejected.has(row.id) &&
        EXTENSIONS[row.mediaType] !== undefined &&
        row.sizeBytes <= EVIDENCE_INLINE_LIMITS.image,
    )
    .slice(0, PULL_REQUEST_SCREENSHOT_LIMIT);
}

export async function pullRequestScreenshots(input: {
  db: Db;
  itemId: string;
  storage: EvidenceStorage | undefined;
  owner: string;
  repo: string;
  store: (files: { bytes: Uint8Array; extension: string }[]) => Promise<StoredEvidenceFiles>;
  journal?: (line: string) => void;
}): Promise<PullRequestScreenshots> {
  const rows = await pullRequestScreenshotRows(input.db, input.itemId);
  if (rows.length === 0 || input.storage === undefined) return NO_SCREENSHOTS;
  const storage = input.storage;
  try {
    const files = await Promise.all(
      rows.map(async (row) => ({
        bytes: await readEvidence(input.db, storage, row),
        extension: EXTENSIONS[row.mediaType]!,
      })),
    );
    const stored = await input.store(files);
    const base = `https://github.com/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/blob/${stored.commit}`;
    const links = stored.files.map((file) => `${base}/${file}?raw=true`);
    return { section: screenshotSection(rows, links), rows, links };
  } catch (error) {
    journalCaught(
      error,
      "orchestrator.publishForMerge.screenshots",
      input.itemId,
      undefined,
      input.journal,
    );
    return NO_SCREENSHOTS;
  }
}

export async function artifactScreenshots(input: {
  db: Db;
  itemId: string;
  storage: EvidenceStorage | undefined;
  committed: PullRequestScreenshots;
  attach: AttachScreenshot;
  journal?: (line: string) => void;
}): Promise<string> {
  const { rows, links, section } = input.committed;
  const storage = input.storage;
  if (rows.length === 0 || storage === undefined) return section;
  try {
    const attached: string[] = [];
    for (const [index, row] of rows.entries())
      attached.push(
        row.sizeBytes > ATTACHMENT_IMAGE_LIMIT
          ? links[index]!
          : await input.attach({
              name: `${row.sha256}.${EXTENSIONS[row.mediaType]!}`,
              contentType: row.mediaType,
              bytes: await readEvidence(input.db, storage, row),
            }),
      );
    return screenshotSection(rows, attached);
  } catch (error) {
    journalCaught(
      error,
      "orchestrator.pullRequestArtifact.attachments",
      input.itemId,
      "linking the committed screenshots",
      input.journal,
    );
    return section;
  }
}

async function readEvidence(
  store: Db,
  storage: EvidenceStorage,
  row: StoredEvidence,
): Promise<Uint8Array> {
  const bytes = await readEvidenceBytes(store, storage, row.id);
  if (
    bytes.byteLength !== row.sizeBytes ||
    createHash("sha256").update(bytes).digest("hex") !== row.sha256
  )
    throw new Error(`Evidence file ${row.id} failed its integrity check`);
  return bytes;
}
