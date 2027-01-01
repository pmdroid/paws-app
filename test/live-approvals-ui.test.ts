import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { JOB_KIND, type RecordedApproval } from "../src/core";
import {
  parseApprovalDetailResponse,
  parseApprovalListResponse,
} from "../src/dashboard/src/contract";
import { createApprovalCount } from "../src/dashboard/src/client/needs-input";
import { render, type RenderModel } from "../src/dashboard/src/client/render";
import { createLiveStatusProvider } from "../src/dashboard/src/live/provider";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getWorkItem,
  listJobs,
  nativeItemVisibilityKey,
  recordCopyDeletedSteps,
  recordPreviewSteps,
  saveEvidence,
  type Db,
} from "../src/db";
import { closeLinkAsksOnHead, decideLinkAsk } from "../src/loop/link-ask";
import { askForVisualReviewSteps } from "../src/loop/visual-review";
import { findOpenQuestion, pawsAnswererId } from "../src/questions";
import { tempStore } from "./pglite";
import { addTestMember, insertSavedWork } from "./saved-work-item";
import { TEST_STARTER, TEST_WORKSPACE } from "./start-work";

const NOW = 1_700_000_000_000;
const HEAD = "4b317d5aa1b2c3d4e5f6".padEnd(40, "0");
const NEXT = "77f0c2aa".padEnd(40, "0");
const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const file = (id: string) => ({ id, sha256: id.padEnd(64, "0") });
const PICTURE: RecordedApproval = {
  question: "Is the export page right?",
  show: [{ kind: "image", title: "Export page", file: file("shot") }],
  draw: true,
  digest: "one",
};
const EVERY_KIND: RecordedApproval = {
  question: "Does <b>this</b> release look right?",
  show: [
    { kind: "text", title: "Notes", text: "<script>alert(1)</script>\n[link](https://evil.test)" },
    { kind: "image", title: 'Export "page"', file: file("shot") },
    { kind: "video", title: "Create an export", file: file("clip") },
    {
      kind: "compare",
      title: "Header",
      before: file("before"),
      after: file("after"),
      difference: file("difference"),
    },
    { kind: "preview", title: "The running app" },
  ],
  digest: "two",
};

async function store() {
  const { db, close } = await tempStore();
  open.push(close);
  return db;
}

async function ask(db: Db, id: string, approval: RecordedApproval, now = NOW, head = HEAD) {
  let item = await getWorkItem(db, id);
  if (!item) {
    item = await insertSavedWork(db, {
      id,
      title: `Work ${id}`,
      now: NOW - 20,
      ...(id === "ENG-2" ? { issueKey: id } : {}),
    });
    await beginImplementRun(db, id, NOW - 10);
    await applyWorkItemEvent(db, id, "turn_ended");
    item = (await getWorkItem(db, id))!;
  }
  const runId = item.currentRunId!;
  const files = approval.show.flatMap((entry) =>
    entry.kind === "image" || entry.kind === "video"
      ? [entry.file.id]
      : entry.kind === "compare"
        ? [entry.before.id, entry.after.id, ...(entry.difference ? [entry.difference.id] : [])]
        : [],
  );
  const evidenceIds = files.map((name) => `${id}-${name}-${now}`);
  for (const [index, evidenceId] of evidenceIds.entries())
    await saveEvidence(db, {
      id: evidenceId,
      itemId: id,
      runId,
      checkId: "screens",
      attempt: 1,
      mediaType: files[index] === "clip" ? "video/webm" : "image/png",
      sizeBytes: 10,
      sha256: files[index]!.padEnd(64, "0"),
      displayName: files[index]!,
      headCommit: head,
      createdAt: now - 5,
    });
  const own = JSON.parse(
    JSON.stringify(approval).replace(/"id":"([a-z]+)"/g, `"id":"${id}-$1-${now}"`),
  ) as RecordedApproval;
  const asked = await db.transaction((q) =>
    askForVisualReviewSteps(q, {
      item: item!,
      runId,
      sessionId: item!.sessionId,
      checkId: "screens",
      evidenceIds,
      base: "base",
      head,
      publicUrl: "https://paws.example/",
      now,
      approval: own,
    }),
  );
  expect(asked).toBe(true);
  return (await findOpenQuestion(db, item.sessionId))!.id;
}

type Reader = { userId?: string; sees?: string[]; now?: number };

const reader = (
  db: Db,
  { userId = TEST_STARTER, sees = ["ENG-1", "ENG-2"], now = NOW + 60_000 }: Reader = {},
) =>
  createLiveStatusProvider(db, {
    sessionIds: sees.map(nativeItemVisibilityKey),
    viewer: { workspaceId: TEST_WORKSPACE, userId },
    now: () => new Date(now),
  });

async function list(db: Db, as?: Reader) {
  const raw = await reader(db, as).approvals();
  const parsed = parseApprovalListResponse(JSON.parse(JSON.stringify(raw)));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.response;
}

function page(model: Pick<RenderModel, "route"> & Partial<RenderModel>) {
  const { document } = new Window();
  document.body.innerHTML = render({
    phase: "ready",
    error: null,
    engineUrl: null,
    ...model,
  }).content;
  return document.body;
}

const listPage = async (db: Db, as?: Reader) =>
  page({ route: { view: "approvals", id: null }, approvals: await list(db, as) });

async function requestPage(db: Db, id: string, as?: Reader) {
  const raw = await reader(db, as).approval(id);
  const parsed = raw && parseApprovalDetailResponse(JSON.parse(JSON.stringify(raw)));
  if (parsed && !parsed.ok) throw new Error(parsed.error);
  return page({
    route: { view: "approvals", id },
    approval: parsed ? parsed.response : null,
    missingApproval: parsed ? null : id,
  });
}

const workPage = async (db: Db, id: string) =>
  page({ route: { view: "issues", id }, issue: await reader(db).issue(id) });

const answer = (db: Db, questionId: string, decision: "approve" | "changes", marked?: string) =>
  decideLinkAsk(db, {
    questionId,
    decision,
    note: decision === "changes" ? "Move the button." : null,
    answeredBy: pawsAnswererId(TEST_STARTER),
    actor: { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER, name: "Ada" },
    ...(marked
      ? {
          marks: [
            {
              id: "mark-1",
              questionId,
              evidenceId: marked,
              sizeBytes: 12,
              sha256: "a".repeat(64),
              createdAt: NOW + 90,
            },
          ],
        }
      : {}),
    now: NOW + 100,
  });

const text = (node: { textContent: string } | null | undefined) =>
  node?.textContent.replace(/\s+/g, " ").trim() ?? "";

function preview(db: Db, runId: string, state: "ready" | "stopped", now: number) {
  const url = "https://preview.example/app";
  return db.transaction((q) =>
    recordPreviewSteps(
      q,
      "ENG-1",
      runId,
      { type: "preview", state, ...(state === "ready" ? { url } : {}) },
      30,
      now,
    ),
  );
}

describe("the Approvals page", () => {
  test("lists open requests oldest first and counts those that the reader may answer", async () => {
    const db = await store();
    await ask(db, "ENG-2", EVERY_KIND, NOW + 10);
    const first = await ask(db, "ENG-1", PICTURE, NOW);
    await addTestMember(db, "colleague", NOW);
    await addTestMember(db, "boss", NOW, "admin");

    const html = await listPage(db);
    expect([...html.querySelectorAll(".approval-row a")].map((link) => text(link))).toEqual([
      PICTURE.question,
      EVERY_KIND.question,
    ]);
    expect(html.querySelector(".approval-row a")!.getAttribute("href")).toBe(`/approvals/${first}`);
    expect(html.querySelectorAll("h1")).toHaveLength(1);
    const answerable = async (userId: string) =>
      (await list(db, { userId })).approvals.map((entry) => entry.mayAnswer);
    expect(await answerable(TEST_STARTER)).toEqual([true, true]);
    expect(await answerable("boss")).toEqual([true, true]);
    expect(await answerable("colleague")).toEqual([false, false]);

    const counts: number[] = [];
    const responses = [
      Response.json(await list(db)),
      Response.json(await list(db, { userId: "colleague" })),
      Response.json({ error: "Forbidden" }, { status: 403 }),
    ];
    const count = createApprovalCount(
      (value) => counts.push(value),
      async () => responses.shift()!,
    );
    for (let read = 0; read < 3; read++) await count.refresh("https://paws.example/");
    expect(counts).toEqual([2, 0, 0]);
  });

  test("a person who can't see the work sees neither the request nor the count", async () => {
    const db = await store();
    const id = await ask(db, "ENG-1", PICTURE);
    const other = { sees: ["ENG-2"] };
    expect((await list(db, other)).approvals).toEqual([]);
    expect(text(await listPage(db, other))).toContain("No open requests.");
    const html = await requestPage(db, id, other);
    expect(text(html)).toContain("You don't have access to this request");
    expect(text(html)).not.toContain(PICTURE.question);
  });

  test("shows the five kinds in the check's order, with plugin text as plain text", async () => {
    const db = await store();
    const id = await ask(db, "ENG-1", EVERY_KIND);
    const html = await requestPage(db, id);
    const names = [...html.querySelectorAll("#visual-review > ul > li")].map((item) =>
      text(item.querySelector("h3") ?? item.querySelector(".evidence-meta")),
    );
    expect(names).toEqual(EVERY_KIND.show.map((item) => item.title));
    expect(text(html.querySelector(".visual-review-question"))).toBe(EVERY_KIND.question);
    expect(html.querySelector(".visual-review-text")!.textContent).toBe(
      (EVERY_KIND.show[0] as { text: string }).text,
    );
    expect(html.querySelectorAll("script, .visual-review-text *")).toHaveLength(0);
    expect(html.querySelectorAll("img")).toHaveLength(4);
    for (const picture of html.querySelectorAll("img"))
      expect(picture.getAttribute("loading")).toBe("lazy");
    expect(html.querySelector("video")!.getAttribute("preload")).toBe("none");
    expect(html.querySelector("[data-review-video]")!.getAttribute("aria-label")).toBe(
      "Play Create an export",
    );
    expect(html.querySelectorAll("[data-review-draw]")).toHaveLength(0);
    expect(html.querySelectorAll("[name=decision]")).toHaveLength(2);
  });

  test("a preview is a link only while it runs", async () => {
    const db = await store();
    const id = await ask(db, "ENG-1", EVERY_KIND);
    const { currentRunId } = (await getWorkItem(db, "ENG-1"))!;
    await preview(db, currentRunId!, "ready", NOW);
    const link = (html: Awaited<ReturnType<typeof requestPage>>) =>
      html.querySelector('a[href^="https://preview.example"]');
    expect(text(link(await requestPage(db, id)))).toBe("Open live preview");
    const expired = await requestPage(db, id, { now: NOW + 31 * 60_000 });
    await preview(db, currentRunId!, "stopped", NOW + 20);
    for (const html of [expired, await requestPage(db, id), await workPage(db, "ENG-1")]) {
      expect(link(html)).toBeNull();
      expect(text(html)).toContain("The preview has stopped.");
    }
  });

  test("the work's own page shows the same card, and an answer there closes the request here", async () => {
    const db = await store();
    const id = await ask(db, "ENG-1", PICTURE);
    const card = (html: Awaited<ReturnType<typeof requestPage>>) => {
      const section = html.querySelector("#visual-review")!;
      section.querySelector(".visual-review-stop")?.remove();
      return section.innerHTML;
    };
    const here = await requestPage(db, id);
    expect(card(await workPage(db, "ENG-1"))).toBe(card(here));
    expect(text(here)).toContain("Any new commit asks again, a rebase too.");
    expect(here.querySelectorAll("[data-review-draw]")).toHaveLength(1);

    expect(await answer(db, id, "approve")).toBe("answered");
    expect((await list(db)).approvals).toEqual([]);
    const closed = await requestPage(db, id);
    expect(text(closed.querySelector("[role=status]"))).toBe(
      "Ada already answered this request. It can't be answered again.",
    );
    expect(closed.querySelector("form")).toBeNull();
    expect(await answer(db, id, "changes")).not.toBe("answered");
  });

  test("marks stay visible in the history of the round, here and on the work's page", async () => {
    const db = await store();
    const id = await ask(db, "ENG-1", PICTURE);
    const picture = `ENG-1-shot-${NOW}`;
    expect(await answer(db, id, "changes", picture)).toBe("answered");
    const resume = (await listJobs(db)).find((job) => job.queue === JOB_KIND.resume);
    const { handoff } = resume!.payload as { handoff: string };
    expect(handoff).toContain("Move the button.");
    expect(handoff).toContain(picture);
    const pages = async () => [await requestPage(db, id), await workPage(db, "ENG-1")];
    const check = (html: Awaited<ReturnType<typeof workPage>>) => {
      const mark = html.querySelector('img[src$="/mark-1"]')!;
      expect(mark.getAttribute("alt")).toBe("Marked Export page");
      expect(mark.getAttribute("loading")).toBe("lazy");
      expect(text(html.querySelector(".visual-review-feedback"))).toBe("Move the button.");
    };
    (await pages()).forEach(check);
    await db.run((q) => recordCopyDeletedSteps(q, picture, NOW + 200));
    for (const html of await pages()) {
      check(html);
      expect(html.querySelector(`img[src$="/${picture}"]`)).toBeNull();
      expect(text(html)).toContain("Export page");
    }
  });

  test("a request that a new commit replaced says so and can't be answered", async () => {
    const db = await store();
    const old = await ask(db, "ENG-1", PICTURE);
    await closeLinkAsksOnHead(db, "ENG-1", NEXT, NOW + 50);
    const next = await ask(db, "ENG-1", PICTURE, NOW + 60, NEXT);
    expect((await list(db)).approvals.map((entry) => [entry.questionId, entry.round])).toEqual([
      [next, 2],
    ]);
    const html = await requestPage(db, old);
    expect(text(html.querySelector("[role=status]"))).toBe(
      "A newer change replaced this request. It can't be answered again. Open round 2",
    );
    expect(html.querySelector("[role=status] a")!.getAttribute("href")).toBe(`/approvals/${next}`);
    expect(html.querySelector("form")).toBeNull();
    expect(await answer(db, old, "approve")).not.toBe("answered");
    expect(text(await requestPage(db, next))).toContain("Earlier rounds");
  });

  test("a person who may not answer sees who can, and no form", async () => {
    const db = await store();
    const id = await ask(db, "ENG-1", PICTURE);
    await addTestMember(db, "colleague", NOW);
    const html = await requestPage(db, id, { userId: "colleague" });
    expect(html.querySelector("form, [data-review-draw]")).toBeNull();
    expect(text(html)).toContain("a workspace admin can answer.");
  });
});
