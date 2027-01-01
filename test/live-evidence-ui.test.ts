import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  addEvidenceUploadsSteps,
  finishCloseoutProgress,
  finishEvidenceUploadSteps,
  insertQueuedItem,
  insertRun,
  listEvidenceUploadsSteps,
  recordCopyDeletedSteps,
  saveEvidence,
  startEvidenceUploadSteps,
  type EvidenceUploadResult,
} from "../src/db";
import type { EvidenceMediaType } from "../src/db";
import { handleStatusRequest } from "../src/dashboard";
import {
  parseEvidenceListResponse,
  parseEvidenceMetadataResponse,
  type EvidenceListResponse,
  type IssueDetailResponse,
} from "../src/dashboard/src/contract";
import { createLiveStatusProvider } from "../src/dashboard/src/live/provider";
import { issueRecords } from "../src/dashboard/test/issue-records";
import { render, type RenderModel } from "../src/dashboard/src/client/render";
import {
  filterEvidence,
  mediaSummary,
  renderEvidenceGallery,
  sizeLabel,
  timeLabel,
} from "../src/dashboard/src/client/evidence";
import { tempStore } from "./pglite";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const VIDEO = "01JA0000000000000000000001";
const IMAGE = "01JA0000000000000000000002";
const OTHER_RUN = "01JA0000000000000000000003";
const HIDDEN = "01JA0000000000000000000004";

async function seeded() {
  const db = (await tempStore()).db;
  await insertQueuedItem(db, { id: "item", title: "Checkout flow", sessionKey: "visible", now: 1 });
  await insertQueuedItem(db, {
    id: "secret",
    title: "Secret project",
    sessionKey: "hidden",
    now: 2,
  });
  const run = await insertRun(db, { itemId: "item", now: 10, agent: "claude" });
  const later = await insertRun(db, { itemId: "item", now: 20, agent: "codex" });
  const hidden = await insertRun(db, { itemId: "secret", now: 30, agent: "claude" });
  const save = async (
    id: string,
    itemId: string,
    runId: string,
    mediaType: EvidenceMediaType,
    displayName: string,
    createdAt: number,
  ) =>
    await saveEvidence(db, {
      id,
      itemId,
      runId,
      checkId: "e2e",
      attempt: 2,
      mediaType,
      sizeBytes: 3 * 1024 * 1024,
      sha256: "f".repeat(64),
      displayName,
      headCommit: HEAD,
      createdAt,
    });
  await save(VIDEO, "item", run.id, "video/webm", "checkout.webm", 1_700_000_000_000);
  await save(IMAGE, "item", run.id, "image/png", "Cart <total>.png", 1_700_000_001_000);
  await save(OTHER_RUN, "item", later.id, "image/png", "later.png", 1_700_000_002_000);
  await save(HIDDEN, "secret", hidden.id, "image/png", "secret-file.png", 1_700_000_003_000);
  return { db, run, later, hidden };
}

async function galleryFor(
  db: Awaited<ReturnType<typeof seeded>>["db"],
): Promise<EvidenceListResponse> {
  const raw = await createLiveStatusProvider(db, {
    sessionIds: ["visible"],
    now: () => new Date(1_700_000_010_000),
  }).evidence();
  const parsed = parseEvidenceListResponse(JSON.parse(JSON.stringify(raw)));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.response;
}

async function runPage(
  db: Awaited<ReturnType<typeof seeded>>["db"],
  runId: string,
): Promise<string> {
  const provider = createLiveStatusProvider(db, {
    sessionIds: ["visible"],
    now: () => new Date(1_700_000_010_000),
  });
  const itemId = (await issueRecords(provider)).runs.find(
    (run) => run.id === runId || run.attempts?.includes(runId),
  )!.itemId;
  return page({ view: "issues", id: itemId }, await provider.issue(itemId));
}

async function evidencePage(
  db: Awaited<ReturnType<typeof seeded>>["db"],
  id: string,
): Promise<string> {
  const response = await createLiveStatusProvider(db, {
    sessionIds: ["visible"],
    now: () => new Date(1_700_000_010_000),
  }).evidenceMetadata(id);
  const parsed = response === null ? null : parseEvidenceMetadataResponse(response);
  if (parsed !== null && !parsed.ok) throw new Error(parsed.error);
  return page({ view: "evidence", id }, null, {
    evidence: parsed === null ? null : parsed.response,
    missingEvidence: parsed === null ? id : null,
  });
}

function page(
  route: RenderModel["route"],
  detail: IssueDetailResponse | null = null,
  evidence: Pick<RenderModel, "evidence" | "missingEvidence"> = {},
): string {
  return render({
    route,
    phase: "ready",
    issue: detail,
    ...evidence,
    error: null,
    engineUrl: null,
    mediaInfo: new Map([
      [VIDEO, { durationMs: 83_000 }],
      [IMAGE, { width: 1280, height: 720 }],
    ]),
  }).content;
}

describe("live evidence", () => {
  test("the gallery lists only the evidence of items the reader can see", async () => {
    const { db, run, later } = await seeded();
    const gallery = await galleryFor(db);
    expect(gallery.evidence.map((entry) => [entry.id, entry.kind, entry.runId])).toEqual([
      [VIDEO, "video", run.id],
      [IMAGE, "image", run.id],
      [OTHER_RUN, "image", later.id],
    ]);
    const video = gallery.evidence[0]!;
    expect(video.publisher).toBe("Claude");
    expect(video.publishedAt).toBe(new Date(1_700_000_000_000).toISOString());
    expect(JSON.stringify(gallery)).not.toContain("secret-file.png");
  });

  test("the run page has an Evidence slot only when the run has evidence", async () => {
    const { db, run, later } = await seeded();
    const gallery = await galleryFor(db);
    expect(await runPage(db, run.id)).toContain(
      `<div id="evidence-gallery" data-run="${run.id}"></div>`,
    );
    expect(filterEvidence(gallery.evidence, "video").map((entry) => entry.id)).toEqual([VIDEO]);
    expect(await runPage(db, later.id)).toContain("evidence-gallery");
    await insertQueuedItem(db, {
      id: "bare-item",
      title: "No evidence",
      sessionKey: "visible",
      now: 3,
    });
    const bare = await insertRun(db, { itemId: "bare-item", now: 40, agent: "claude" });
    expect(await runPage(db, bare.id)).not.toContain("evidence-gallery");
  });

  test("the evidence page shows the file details and the rest of the run", async () => {
    const { db } = await seeded();
    const html = await evidencePage(db, VIDEO);
    const item = (await galleryFor(db)).evidence[0]!.itemId;
    const content = new Window().document.createRange().createContextualFragment(html);
    const download = content.querySelector("a[download]");
    expect(download?.getAttribute("href")).toBe(`/api/evidence/${VIDEO}`);
    expect(download?.getAttribute("download")).toBe("checkout.webm");
    expect(download?.textContent.trim()).toBe("Download");
    const related = content.querySelector(`a[href="/evidence/${IMAGE}"]`);
    expect(related?.textContent).toContain("Cart <total>.png");
    expect(related?.querySelector("total")).toBeNull();
    for (const text of [
      item,
      "checkout.webm",
      "Attempt 2",
      ">e2e</a>",
      "No verdict",
      "Claude",
      "3.0 MB",
      "1:23",
      HEAD.slice(0, 7),
      'data-action="evidence-copy"',
      `<div id="evidence-player" data-evidence="${VIDEO}"`,
      'aria-label="More from this issue"',
      `href="/issues/${item}#check=2/e2e">Closeout output</a>`,
    ])
      expect(html).toContain(text);
    expect(html).toContain(OTHER_RUN);
    const image = await evidencePage(db, IMAGE);
    expect(image).toContain("1280×720");
  });

  test("the list and the page carry Closeout's latest decision on the file's commit", async () => {
    const { db } = await seeded();
    expect((await galleryFor(db)).evidence.map((entry) => entry.verdict)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    const decide = async (head: string, decision: string, now: number) =>
      await finishCloseoutProgress(
        db,
        "item",
        { taskId: "task", base: "b".repeat(40), head, policyDigest: decision, policyPath: null },
        decision,
        now,
      );
    await decide(HEAD, "rejected", 10);
    await decide(HEAD, "accepted", 20);
    await decide("c".repeat(40), "rejected", 30);
    expect((await galleryFor(db)).evidence.map((entry) => entry.verdict)).toEqual([
      "accepted",
      "accepted",
      "accepted",
    ]);
    expect(await evidencePage(db, VIDEO)).toContain("</svg>Accepted</span>");
    await decide(HEAD, "superseded", 40);
    expect((await galleryFor(db)).evidence[0]!.verdict).toBeUndefined();
  });

  test("every file shows its upload to the pull request, more than 20 of them", async () => {
    const { db, run } = await seeded();
    const files = [VIDEO, IMAGE, OTHER_RUN];
    for (let index = 0; index < 22; index++) {
      const id = `01JB${String(index).padStart(22, "0")}`;
      files.push(id);
      await saveEvidence(db, {
        id,
        itemId: "item",
        runId: run.id,
        checkId: "visual-proof",
        attempt: 1,
        mediaType: "image/png",
        sizeBytes: 1,
        sha256: "e".repeat(64),
        displayName: `screen-${index}.png`,
        headCommit: HEAD,
        createdAt: 1_700_000_003_000 + index,
      });
    }
    await db.transaction((q) =>
      addEvidenceUploadsSteps(q, {
        itemId: "item",
        destination: "acme/widgets",
        pullRequest: 1,
        files: files.map((id) => ({ id, sha256: "f".repeat(64) })),
        now: 1,
      }),
    );
    const results = new Map<string, EvidenceUploadResult>([
      [VIDEO, { state: "failed", error: "GitHub answered <422>" }],
      [IMAGE, { state: "confirmed", url: "https://files.example/1" }],
      [OTHER_RUN, { state: "uncertain", error: "The upload broke off" }],
      [files[3]!, { state: "unsupported", error: "over the limit" }],
    ]);
    const uploads = await db.run((q) => listEvidenceUploadsSteps(q, ["item"]));
    for (const { id: uploadId, evidenceId } of uploads) {
      const result = results.get(evidenceId);
      if (!result) continue;
      await db.transaction(function* (q) {
        yield* startEvidenceUploadSteps(q, { uploadId, attempt: 1 }, 2);
        yield* finishEvidenceUploadSteps(q, { uploadId, attempt: 1 }, result, 3);
      });
    }

    const content = new Window().document
      .createRange()
      .createContextualFragment(renderEvidenceGallery(await galleryFor(db)));
    const cell = (id: string) =>
      content.querySelectorAll(`[data-evidence-row="${id}"] [role="cell"]`)[7]!;
    expect(cell(VIDEO).textContent).toBe("Upload failed Try again");
    expect(cell(VIDEO).querySelector("span")?.title).toBe("GitHub answered <422>");
    expect(cell(IMAGE).textContent).toBe("Uploaded");
    const link = cell(IMAGE).querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://files.example/1");
    expect(link?.title).toContain("only people with access to it can open this link");
    expect(cell(OTHER_RUN).textContent).toBe("Upload uncertain");
    expect(cell(files[3]!).textContent).toBe("Not supported");
    for (const id of files.slice(4)) expect(cell(id).textContent).toBe("Waiting to upload");
    const retries = content.querySelectorAll('[data-action="evidence-upload-retry"]');
    expect(retries).toHaveLength(1);
    expect(retries[0]!.getAttribute("data-upload")).toBe(
      uploads.find(({ evidenceId }) => evidenceId === VIDEO)!.id,
    );

    const file = await evidencePage(db, VIDEO);
    expect(file).toContain("GitHub answered &lt;422&gt;");
    expect(file).toContain('data-action="evidence-upload-retry"');
  });

  test("a deleted copy keeps its details and shows the link that the pull request confirmed", async () => {
    const { db } = await seeded();
    await db.run(function* (q) {
      const files = [{ id: IMAGE, sha256: "f".repeat(64) }];
      const pull = { itemId: "item", destination: "acme/web", files };
      yield* addEvidenceUploadsSteps(q, { ...pull, pullRequest: 1, now: 1 });
      yield* addEvidenceUploadsSteps(q, { ...pull, pullRequest: 2, now: 2 });
      const [first, second] = yield* listEvidenceUploadsSteps(q, ["item"]);
      const url = "https://files.example/1";
      yield* startEvidenceUploadSteps(q, { uploadId: first!.id, attempt: 1 }, 3);
      const confirmed = { state: "confirmed", url } as const;
      yield* finishEvidenceUploadSteps(q, { uploadId: first!.id, attempt: 1 }, confirmed, 3);
      yield* startEvidenceUploadSteps(q, { uploadId: second!.id, attempt: 1 }, 4);
      const failed = { state: "failed", error: "Refused" } as const;
      yield* finishEvidenceUploadSteps(q, { uploadId: second!.id, attempt: 1 }, failed, 4);
      yield* recordCopyDeletedSteps(q, IMAGE, 1_700_000_005_000);
    });
    const entry = (await galleryFor(db)).evidence.find(({ id }) => id === IMAGE)!;
    expect(entry).toMatchObject({
      displayName: "Cart <total>.png",
      sizeBytes: 3 * 1024 * 1024,
      headCommit: HEAD,
      checkId: "e2e",
      copyDeletedAt: new Date(1_700_000_005_000).toISOString(),
      upload: { state: "confirmed", url: "https://files.example/1" },
    });
    const html = await evidencePage(db, IMAGE);
    expect(html).toContain("https://files.example/1");
    expect(html).not.toContain(`/api/evidence/${IMAGE}`);
  });

  test("evidence the reader cannot see shows the no-access state and nothing about it", async () => {
    const { db } = await seeded();
    for (const id of [HIDDEN, "01JAZZZZZZZZZZZZZZZZZZZZZZ"]) {
      const html = await evidencePage(db, id);
      expect(html).toContain("You don't have access to this evidence");
      for (const leak of ["secret", "Secret project", "secret-file.png", "evidence-player"])
        expect(html).not.toContain(leak);
    }
  });

  test("labels for size, duration and kind", () => {
    expect(sizeLabel(512)).toBe("512 B");
    expect(sizeLabel(1536)).toBe("1.5 KB");
    expect(sizeLabel(200 * 1024 * 1024)).toBe("200 MB");
    expect(timeLabel(9_400)).toBe("0:09");
    expect(timeLabel(3_725_000)).toBe("1:02:05");
    expect(mediaSummary("video", undefined)).toBe("Video");
    expect(mediaSummary("image", { width: 640, height: 480 })).toBe("Image 640×480");
  });

  test("a bare evidence link redirects to the dashboard page", async () => {
    const response = await handleStatusRequest(
      new Request(`http://127.0.0.1:8787/evidence/${VIDEO}`),
      { staticDir: null },
    );
    expect(response?.status).toBe(307);
    expect(response?.headers.get("location")).toBe(`/dashboard/evidence/${VIDEO}`);
    expect(
      await handleStatusRequest(new Request("http://127.0.0.1:8787/evidence/../x"), {
        staticDir: null,
      }),
    ).toBeNull();
  });

  test("the contract rejects malformed evidence", async () => {
    const { db } = await seeded();
    const raw = JSON.parse(JSON.stringify(await galleryFor(db)));
    raw.evidence[0].kind = "audio";
    expect(parseEvidenceListResponse(raw).ok).toBe(false);
    raw.evidence[0].kind = "video";
    raw.evidence[0].upload = { id: "up-1", state: "lost", url: null, error: null };
    expect(parseEvidenceListResponse(raw).ok).toBe(false);
    raw.evidence[0].upload.state = "failed";
    expect(parseEvidenceListResponse(raw).ok).toBe(true);
    raw.evidence[0].attempt = 0;
    expect(parseEvidenceListResponse(raw).ok).toBe(false);
  });
});
