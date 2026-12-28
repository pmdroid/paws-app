import { fixtureRepositoryConfig } from "./fixture-agents";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  getLinkAsk,
  getWorkItem,
  getWorkItemSteps,
  insertQueuedItem,
  listJobs,
  listVisualReviewMarks,
  putWorkspaceUser,
  saveVisualReviewMarks,
  syncWorkspaceMember,
  type VisualReviewMark,
} from "../src/db";
import {
  createEvidenceStore,
  evidencePath,
  handleEvidenceRequest,
  handleVisualReviewChanges,
  type VisualReviewChanges,
} from "../src/evidence";
import {
  askSteps,
  getQuestion,
  getVisualReview,
  insertVisualReviewSteps,
  VISUAL_REVIEW_OPTIONS,
  VISUAL_REVIEW_QUESTION,
} from "../src/questions";
import { attachOrchestrator } from "../src/loop";
import { askWithLinkSteps, decideLinkAsk } from "../src/loop/link-ask";
import { askForVisualReviewSteps } from "../src/loop/visual-review";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { sessionTimeline } from "./session-timeline";

const HEAD = "a".repeat(40);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7]);
const MARKED = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function harness(input: { active?: boolean; native?: boolean } | boolean = {}) {
  const options = typeof input === "boolean" ? { active: input } : input;
  const active = options.active ?? true;
  const native = options.native === true;
  const db = (await tempStore()).db;
  await seed(db, (q) =>
    q.orm.insert(q.t.workspace).values({
      id: "ws-1",
      linearOrganizationId: native ? null : "org-1",
      name: "Workspace",
      createdAt: 1,
    }),
  );
  const nativeUsers = { starter: "user-sam", admin: "user-ada", member: "user-pat" } as const;
  let userId: string = nativeUsers.starter;
  if (native) {
    await seed(db, (q) =>
      q.orm.insert(q.t.workspaceUser).values([
        { id: "user-sam", githubId: 101, name: "Sam", email: "sam@example.invalid" },
        { id: "user-ada", githubId: 102, name: "Ada", email: "ada@example.invalid" },
        { id: "user-pat", githubId: 103, name: "Pat", email: "pat@example.invalid" },
      ]),
    );
    for (const [id, role] of [
      ["user-sam", "member"],
      ["user-ada", "admin"],
      ["user-pat", "member"],
    ] as const)
      await syncWorkspaceMember(db, {
        workspaceId: "ws-1",
        userId: id,
        role,
        active,
        teamIds: [],
        now: 1,
      });
  } else {
    userId = await putWorkspaceUser(db, {
      id: "user-ada",
      linearUserId: "delegator-1",
      name: "Ada",
      email: "ada@example.invalid",
    });
    await syncWorkspaceMember(db, {
      workspaceId: "ws-1",
      userId,
      role: "admin",
      active,
      teamIds: [],
      now: 1,
    });
  }
  await insertQueuedItem(
    db,
    native ? { id: "item", title: "Sort widgets" } : { id: "item", sessionKey: "ses_1" },
  );
  if (native)
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({
          linearIssueId: null,
          linearIdentifier: null,
          issueProvider: null,
          issueExternalId: null,
          issueKey: null,
          pawsKey: "PAWS-1",
          ownerUserId: nativeUsers.starter,
          sessionKey: null,
          sessionId: "ses-native",
        })
        .where(eq(q.t.workItem.id, "item")),
    );
  else
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ ownerUserId: userId }).where(eq(q.t.workItem.id, "item")),
    );
  await insertQueuedItem(db, { id: "foreign", sessionKey: "ses_foreign" });
  const home = mkdtempSync(join(tmpdir(), "paws-review-marks-"));
  roots.push(home);
  const root = join(home, "evidence");
  const store = createEvidenceStore({ store: db, root });
  const shot = (itemId: string, name: string, source: Uint8Array) =>
    store.save({
      itemId,
      runId: "run-1",
      checkId: "visual-proof",
      attempt: 1,
      displayName: name,
      headCommit: HEAD,
      source: new Blob([source]),
    });
  const first = await shot("item", "first.png", PNG);
  const second = await shot("item", "second.png", PNG);
  const other = await shot("item", "other.png", PNG);
  const foreign = await shot("foreign", "foreign.png", PNG);
  const sessionId = native ? "ses-native" : "ses_1";
  const { question } = await db.transaction(function* (q) {
    const asked = native
      ? yield* askWithLinkSteps(q, {
          item: (yield* getWorkItemSteps(q, "item"))!,
          runId: null,
          kind: "screenshots",
          head: HEAD,
          detail: "Review the screenshots.",
          publicUrl: "https://paws.example/",
          now: 1,
        })
      : yield* askSteps(
          q,
          { itemId: "item", runId: "run-1", sessionId },
          "visual-review",
          VISUAL_REVIEW_QUESTION,
          { options: [...VISUAL_REVIEW_OPTIONS], now: 1 },
        );
    yield* insertVisualReviewSteps(q, {
      questionId: asked.question.id,
      itemId: "item",
      checkId: "visual-proof",
      evidenceIds: [first.id, second.id],
      headCommit: HEAD,
      now: 1,
    });
    return asked;
  });
  const calls: Parameters<VisualReviewChanges>[0][] = [];
  let result: Awaited<ReturnType<VisualReviewChanges>> = "answered";
  const send = async (
    form: FormData,
    sendOptions: {
      sessionIds?: string[];
      signedIn?: boolean;
      userId?: string;
      workspaceId?: string;
    } = {},
  ) => {
    const encoded = new Response(form);
    const type = encoded.headers.get("content-type")!;
    const body = await encoded.arrayBuffer();
    const response = await handleVisualReviewChanges(
      new Request("https://paws.example/api/visual-review-changes", {
        method: "POST",
        headers: {
          "content-type": type,
          "content-length": String(body.byteLength),
        },
        body: new Uint8Array(body),
      }),
      {
        store: db,
        root,
        principal:
          sendOptions.signedIn === false
            ? undefined
            : {
                workspaceId: sendOptions.workspaceId ?? "ws-1",
                userId: sendOptions.userId ?? userId,
              },
        sessionIds: sendOptions.sessionIds ?? (native ? [] : ["ses_1"]),
        submit: async (submission) => {
          calls.push(submission);
          return result;
        },
        now: () => 1_700_000_000_000,
      },
    );
    return response!;
  };
  const form = (fields: Record<string, string | Uint8Array>) => {
    const body = new FormData();
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === "string") body.append(key, value);
      else body.append(key, new Blob([value]), "mark.png");
    }
    return body;
  };
  return {
    db,
    root,
    store,
    questionId: question.id,
    first,
    second,
    other,
    foreign,
    userId,
    users: native ? nativeUsers : { starter: userId, admin: userId, member: userId },
    calls,
    send,
    form,
    answer(next: typeof result) {
      result = next;
    },
    markFiles: () =>
      readdirSync(root).filter(
        (name) => ![first, second, other, foreign].some((row) => row.id === name),
      ),
  };
}

describe("POST /api/visual-review-changes", () => {
  test("stores each marked screenshot apart from the original and submits it with the note", async () => {
    const h = await harness();
    const response = await h.send(
      h.form({
        questionId: h.questionId,
        note: "  Move the save button left  ",
        [`mark:${h.first.id}`]: MARKED,
      }),
    );
    expect(response.status).toBe(200);
    expect(h.calls).toHaveLength(1);
    const [call] = h.calls;
    expect(call).toMatchObject({
      questionId: h.questionId,
      answeredBy: "delegator-1",
      note: "Move the save button left",
    });
    const [mark] = call!.marks as VisualReviewMark[];
    expect(mark).toMatchObject({
      questionId: h.questionId,
      evidenceId: h.first.id,
      sizeBytes: MARKED.byteLength,
      sha256: createHash("sha256").update(MARKED).digest("hex"),
    });
    expect(mark!.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(new Uint8Array(readFileSync(evidencePath(h.root, mark!.id)))).toEqual(MARKED);
    expect(statSync(evidencePath(h.root, mark!.id)).mode & 0o777).toBe(0o600);
    expect(new Uint8Array(readFileSync(evidencePath(h.root, h.first.id)))).toEqual(PNG);
  });

  test("marks on several screenshots stay with their own screenshot, and no note gets a default", async () => {
    const h = await harness();
    const response = await h.send(
      h.form({
        questionId: h.questionId,
        [`mark:${h.second.id}`]: MARKED,
        [`mark:${h.first.id}`]: PNG,
      }),
    );
    expect(response.status).toBe(200);
    const marks = h.calls[0]!.marks;
    expect(marks.map((mark) => mark.evidenceId)).toEqual([h.second.id, h.first.id]);
    expect(new Uint8Array(readFileSync(evidencePath(h.root, marks[0]!.id)))).toEqual(MARKED);
    expect(new Uint8Array(readFileSync(evidencePath(h.root, marks[1]!.id)))).toEqual(PNG);
    expect(h.calls[0]!.note).toBe("See the marks on the screenshots.");
  });

  test("refuses a request without a session or with another method", async () => {
    const h = await harness();
    expect(
      (await h.send(h.form({ questionId: h.questionId, note: "x" }), { signedIn: false })).status,
    ).toBe(401);
    const get = await handleVisualReviewChanges(
      new Request("https://paws.example/api/visual-review-changes"),
      {
        store: h.db,
        root: h.root,
        principal: { workspaceId: "ws-1", userId: "user-ada" },
        sessionIds: [],
        submit: async () => "answered",
      },
    );
    expect(get!.status).toBe(405);
    expect(h.calls).toHaveLength(0);
  });

  test("a review outside the member's sessions or no longer open answers 409", async () => {
    const h = await harness();
    const hidden = await h.send(h.form({ questionId: h.questionId, note: "x" }), {
      sessionIds: ["ses_other"],
    });
    expect(hidden.status).toBe(409);
    expect((await h.send(h.form({ questionId: "missing", note: "x" }))).status).toBe(409);
    expect(h.calls).toHaveLength(0);
  });

  test("an inactive member can't request changes", async () => {
    const h = await harness(false);
    expect((await h.send(h.form({ questionId: h.questionId, note: "x" }))).status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });

  test("a mark must be a PNG of a screenshot in this review", async () => {
    const h = await harness();
    const invalid: Record<string, string | Uint8Array>[] = [
      { [`mark:${h.other.id}`]: MARKED },
      { [`mark:${h.first.id}`]: JPEG },
      { [`mark:${h.first.id}`]: "not a file" },
      { note: "   " },
    ];
    for (const fields of invalid) {
      const response = await h.send(h.form({ questionId: h.questionId, ...fields }));
      expect(response.status).toBe(400);
    }
    expect(h.calls).toHaveLength(0);
    expect(h.markFiles()).toEqual([]);
  });

  test("when the answer is refused the marked files are removed", async () => {
    const h = await harness();
    h.answer("forbidden");
    const forbidden = await h.send(
      h.form({ questionId: h.questionId, [`mark:${h.first.id}`]: MARKED }),
    );
    expect(forbidden.status).toBe(403);
    expect(((await forbidden.json()) as { error: string }).error).toBe(
      "Only the people who may decide on this work can request changes.",
    );
    h.answer("rejected");
    const rejected = await h.send(
      h.form({ questionId: h.questionId, [`mark:${h.first.id}`]: MARKED }),
    );
    expect(rejected.status).toBe(409);
    expect(h.markFiles()).toEqual([]);
    expect(existsSync(evidencePath(h.root, h.first.id))).toBe(true);
  });

  test("native marks resolve one review", async () => {
    const h = await harness({ native: true });
    const response = await h.send(
      h.form({
        questionId: h.questionId,
        note: "Move the save button left",
        [`mark:${h.first.id}`]: MARKED,
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, marks: 1 });
    expect(h.calls).toHaveLength(1);
    const [call] = h.calls;
    expect(call).toMatchObject({
      questionId: h.questionId,
      answeredBy: "paws:user-sam",
      note: "Move the save button left",
      actor: { workspaceId: "ws-1", userId: "user-sam", name: "Sam" },
      binding: {
        itemId: "item",
        workspaceId: "ws-1",
        headCommit: HEAD,
        evidenceIds: [h.first.id, h.second.id],
      },
    });
    const [mark] = call!.marks as VisualReviewMark[];
    expect(new Uint8Array(readFileSync(evidencePath(h.root, mark!.id)))).toEqual(MARKED);
    expect(new Uint8Array(readFileSync(evidencePath(h.root, h.first.id)))).toEqual(PNG);
  });

  test("a native admin can send note-only feedback", async () => {
    const h = await harness({ native: true });
    const response = await h.send(
      h.form({ questionId: h.questionId, note: "  Make the hint shorter  " }),
      { userId: h.users.admin },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, marks: 0 });
    expect(h.calls[0]).toMatchObject({
      answeredBy: "paws:user-ada",
      note: "Make the hint shorter",
      marks: [],
      actor: { workspaceId: "ws-1", userId: "user-ada", name: "Ada" },
    });
    expect(h.markFiles()).toEqual([]);
  });

  test("a native member who is not the starter or an admin gets 403", async () => {
    const h = await harness({ native: true });
    const response = await h.send(
      h.form({ questionId: h.questionId, [`mark:${h.first.id}`]: MARKED }),
      { userId: h.users.member },
    );
    expect(response.status).toBe(403);
    expect(await getQuestion(h.db, h.questionId)).toMatchObject({ status: "open" });
    expect(h.calls).toHaveLength(0);
    expect(h.markFiles()).toEqual([]);
  });

  test("a bound native submission requires a current starter or admin", async () => {
    const h = await harness({ native: true });
    await seed(h.db, (q) =>
      q.orm
        .update(q.t.linkAsk)
        .set({ answerers: [`paws:${h.users.starter}`] })
        .where(eq(q.t.linkAsk.questionId, h.questionId)),
    );
    await syncWorkspaceMember(h.db, {
      workspaceId: "ws-1",
      userId: h.users.starter,
      role: "member",
      active: false,
      teamIds: [],
      now: 2,
    });
    const mark: VisualReviewMark = {
      id: "01JAAAAAAAAAAAAAAAAAAAAAAA",
      questionId: h.questionId,
      evidenceId: h.first.id,
      sizeBytes: MARKED.byteLength,
      sha256: createHash("sha256").update(MARKED).digest("hex"),
      createdAt: 2,
    };
    const outcome = await decideLinkAsk(h.db, {
      questionId: h.questionId,
      decision: "changes",
      note: "Move the save button left",
      answeredBy: `paws:${h.users.starter}`,
      actor: { workspaceId: "ws-1", userId: h.users.starter, name: "Sam" },
      marks: [mark],
      binding: {
        itemId: "item",
        workspaceId: "ws-1",
        headCommit: HEAD,
        evidenceIds: [h.first.id, h.second.id],
      },
      now: 2,
    });
    expect(outcome).toBe("forbidden");
    expect(await getQuestion(h.db, h.questionId)).toMatchObject({ status: "open" });
    expect(await getLinkAsk(h.db, h.questionId)).toMatchObject({ closedAt: null });
    expect(await listVisualReviewMarks(h.db, h.questionId)).toEqual([]);
    expect(await getVisualReview(h.db, h.questionId)).toMatchObject({ outcome: null });
  });

  test("a native review with a screenshot from an earlier commit still accepts marks and notes", async () => {
    const ancestorHead = "b".repeat(40);
    const withAncestor = async () => {
      const h = await harness({ native: true });
      const ancestor = await h.store.save({
        itemId: "item",
        runId: "run-1",
        checkId: "visual-proof",
        attempt: 1,
        displayName: "ancestor.png",
        headCommit: ancestorHead,
        source: new Blob([PNG]),
      });
      await seed(h.db, (q) =>
        q.orm
          .update(q.t.visualReview)
          .set({ evidenceIds: [h.first.id, h.second.id, ancestor.id] })
          .where(eq(q.t.visualReview.questionId, h.questionId)),
      );
      return { h, ancestor };
    };
    const marked = await withAncestor();
    const response = await marked.h.send(
      marked.h.form({
        questionId: marked.h.questionId,
        note: "Move the save button left",
        [`mark:${marked.ancestor.id}`]: MARKED,
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, marks: 1 });
    expect(marked.h.calls).toHaveLength(1);
    const [call] = marked.h.calls;
    expect(call).toMatchObject({
      note: "Move the save button left",
      binding: {
        headCommit: HEAD,
        evidenceIds: [marked.h.first.id, marked.h.second.id, marked.ancestor.id],
      },
    });
    const [mark] = call!.marks as VisualReviewMark[];
    expect(mark).toMatchObject({ evidenceId: marked.ancestor.id, sizeBytes: MARKED.byteLength });
    expect(new Uint8Array(readFileSync(evidencePath(marked.h.root, mark!.id)))).toEqual(MARKED);
    expect(new Uint8Array(readFileSync(evidencePath(marked.h.root, marked.ancestor.id)))).toEqual(
      PNG,
    );

    const noted = await withAncestor();
    const noteResponse = await noted.h.send(
      noted.h.form({ questionId: noted.h.questionId, note: "  Make the hint shorter  " }),
    );
    expect(noteResponse.status).toBe(200);
    expect(await noteResponse.json()).toEqual({ ok: true, marks: 0 });
    expect(noted.h.calls[0]).toMatchObject({
      note: "Make the hint shorter",
      marks: [],
      binding: { headCommit: HEAD },
    });
  });

  test("native marks reject another workspace's review and evidence", async () => {
    const h = await harness({ native: true });
    await seed(
      h.db,
      (q) =>
        q.orm.insert(q.t.workspace).values({
          id: "ws-2",
          linearOrganizationId: null,
          name: "Other workspace",
          createdAt: 1,
        }),
      (q) =>
        q.orm.insert(q.t.workspaceUser).values({
          id: "user-out",
          githubId: 104,
          name: "Outsider",
          email: "outsider@example.invalid",
        }),
    );
    await syncWorkspaceMember(h.db, {
      workspaceId: "ws-2",
      userId: "user-out",
      role: "admin",
      active: true,
      teamIds: [],
      now: 1,
    });
    await seed(h.db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({
          linearIssueId: null,
          linearIdentifier: null,
          issueProvider: null,
          issueExternalId: null,
          issueKey: null,
          pawsKey: "PAWS-2",
          ownerUserId: "user-out",
          sessionKey: null,
          sessionId: "ses-foreign",
        })
        .where(eq(q.t.workItem.id, "foreign")),
    );
    const outside = await h.send(
      h.form({
        questionId: h.questionId,
        note: "Change it",
        [`mark:${h.first.id}`]: MARKED,
      }),
      { userId: "user-out", workspaceId: "ws-2" },
    );
    expect(outside.status).toBe(409);
    await seed(h.db, (q) =>
      q.orm
        .update(q.t.visualReview)
        .set({ evidenceIds: [h.first.id, h.second.id, h.foreign.id] })
        .where(eq(q.t.visualReview.questionId, h.questionId)),
    );
    expect(
      (await h.send(h.form({ questionId: h.questionId, [`mark:${h.foreign.id}`]: MARKED }))).status,
    ).toBe(400);
    expect(
      (await h.send(h.form({ questionId: h.questionId, note: "Cross workspace" }))).status,
    ).toBe(409);
    expect(h.calls).toHaveLength(0);
    expect(h.markFiles()).toEqual([]);
  });

  test("native marks reject foreign evidence and a stale head without storing files", async () => {
    const h = await harness({ native: true });
    expect(
      (await h.send(h.form({ questionId: h.questionId, [`mark:${h.foreign.id}`]: MARKED }))).status,
    ).toBe(400);
    await seed(h.db, (q) =>
      q.orm
        .update(q.t.visualReview)
        .set({ evidenceIds: [h.first.id, h.second.id, h.foreign.id] })
        .where(eq(q.t.visualReview.questionId, h.questionId)),
    );
    expect(
      (await h.send(h.form({ questionId: h.questionId, [`mark:${h.foreign.id}`]: MARKED }))).status,
    ).toBe(400);
    await seed(h.db, (q) =>
      q.orm
        .update(q.t.visualReview)
        .set({ evidenceIds: [h.first.id, h.second.id] })
        .where(eq(q.t.visualReview.questionId, h.questionId)),
    );
    await seed(h.db, (q) =>
      q.orm
        .update(q.t.linkAsk)
        .set({ headCommit: "b".repeat(40) })
        .where(eq(q.t.linkAsk.questionId, h.questionId)),
    );
    expect(
      (await h.send(h.form({ questionId: h.questionId, [`mark:${h.first.id}`]: MARKED }))).status,
    ).toBe(409);
    expect((await h.send(h.form({ questionId: h.questionId, note: "stale" }))).status).toBe(409);
    expect(h.calls).toHaveLength(0);
    expect(h.markFiles()).toEqual([]);
  });
});

test("a stored mark is served like evidence to members who can see the task", async () => {
  const h = await harness();
  await h.send(h.form({ questionId: h.questionId, [`mark:${h.first.id}`]: MARKED }));
  const [mark] = h.calls[0]!.marks;
  await saveVisualReviewMarks(h.db, [mark!]);
  const get = (sessionIds: string[]) =>
    handleEvidenceRequest(new Request(`https://paws.example/api/evidence/${mark!.id}`), {
      store: h.db,
      root: h.root,
      sessionIds,
    });
  const visible = (await get(["ses_1"]))!;
  expect(visible.status).toBe(200);
  expect(visible.headers.get("content-type")).toBe("image/png");
  expect(visible.headers.get("content-disposition")).toContain("marked-first.png");
  expect(new Uint8Array(await visible.arrayBuffer())).toEqual(MARKED);
  expect((await get(["ses_other"]))!.status).toBe(404);
});

test("native marks resolve one review on the Paws session and deliver once", async () => {
  const { db, close } = await tempStore();
  const home = mkdtempSync(join(tmpdir(), "paws-native-review-"));
  roots.push(home);
  const NOW = 1_700_000_000_000;
  try {
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.workspace).values({
          id: "ws-1",
          linearOrganizationId: null,
          name: "Workspace",
          createdAt: NOW,
        }),
      (q) =>
        q.orm.insert(q.t.workspaceUser).values([
          { id: "user-sam", githubId: 201, name: "Sam", email: "sam@example.invalid" },
          { id: "user-ada", githubId: 202, name: "Ada", email: "ada@example.invalid" },
        ]),
    );
    for (const [id, role] of [
      ["user-sam", "member"],
      ["user-ada", "admin"],
    ] as const)
      await syncWorkspaceMember(db, {
        workspaceId: "ws-1",
        userId: id,
        role,
        active: true,
        teamIds: [],
        now: NOW,
      });
    await insertQueuedItem(db, { id: "native", title: "Sort widgets" });
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({
          linearIssueId: null,
          linearIdentifier: null,
          issueProvider: null,
          issueExternalId: null,
          issueKey: null,
          pawsKey: "PAWS-1",
          ownerUserId: "user-sam",
          sessionKey: null,
          sessionId: "ses-native",
        })
        .where(eq(q.t.workItem.id, "native")),
    );
    const { run } = await beginImplementRun(db, "native", NOW - 10);
    await applyWorkItemEvent(db, "native", "turn_ended");
    const root = join(home, "evidence");
    const evidenceStore = createEvidenceStore({ store: db, root });
    const shot = await evidenceStore.save({
      itemId: "native",
      runId: run.id,
      checkId: "visual-proof",
      attempt: 1,
      displayName: "shot.png",
      headCommit: HEAD,
      source: new Blob([PNG]),
    });
    const item = (await getWorkItem(db, "native"))!;
    expect(item.state).toBe("verifying");
    const asked = await db.transaction((q) =>
      askForVisualReviewSteps(q, {
        item,
        runId: run.id,
        sessionId: item.sessionId,
        checkId: "visual-proof",
        evidenceIds: [shot.id],
        base: "base",
        head: HEAD,
        publicUrl: "https://paws.example/",
        now: NOW,
      }),
    );
    expect(asked).toBe(true);
    const questionId = (await sessionTimeline(db, "native")).openQuestionId!;
    expect(await getLinkAsk(db, questionId)).toMatchObject({
      kind: "screenshots",
      headCommit: HEAD,
    });
    const clock = new FakeClock(NOW + 1_000);
    const orchestrator = attachOrchestrator({
      readRepositoryConfig: fixtureRepositoryConfig,
      store: db,
      jobs: new JobLoop(db, clock),
      outbox: new OutboxDispatcher(db, clock),
      pawsRoot: join(home, "paws"),
      clock,
    });
    const send = async (note: string, marked: Uint8Array) => {
      const body = new FormData();
      body.append("questionId", questionId);
      body.append("note", note);
      body.append(`mark:${shot.id}`, new Blob([marked]), "mark.png");
      const encoded = new Response(body);
      const type = encoded.headers.get("content-type")!;
      const bytes = await encoded.arrayBuffer();
      return (await handleVisualReviewChanges(
        new Request("https://paws.example/api/visual-review-changes", {
          method: "POST",
          headers: {
            "content-type": type,
            "content-length": String(bytes.byteLength),
          },
          body: new Uint8Array(bytes),
        }),
        {
          store: db,
          root,
          principal: { workspaceId: "ws-1", userId: "user-sam" },
          sessionIds: [],
          submit: (input) => orchestrator.decideLinkAsk({ ...input, decision: "changes" }),
          now: () => NOW + 10,
        },
      ))!;
    };
    const response = await send("Move the save button left", MARKED);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, marks: 1 });
    expect(await getQuestion(db, questionId)).toMatchObject({
      status: "answered",
      answeredBy: "paws:user-sam",
    });
    expect(await getVisualReview(db, questionId)).toMatchObject({
      outcome: "changes_requested",
      feedback: "Move the save button left",
      answeredBy: "paws:user-sam",
      headCommit: HEAD,
    });
    const marks = await listVisualReviewMarks(db, questionId);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ questionId, evidenceId: shot.id });
    expect(new Uint8Array(readFileSync(evidencePath(root, marks[0]!.id)))).toEqual(MARKED);
    expect(new Uint8Array(readFileSync(evidencePath(root, shot.id)))).toEqual(PNG);
    const page = await sessionTimeline(db, "native");
    expect(page.questions.find((question) => question.id === questionId)).toMatchObject({
      status: "answered",
      answeredByName: "Sam",
    });
    expect(page.activities.map((entry) => entry.body)).toContain(
      `Sam requested changes to ${HEAD.slice(0, 7)} in Paws: Move the save button left`,
    );
    const resume = (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);
    expect(resume).toHaveLength(1);
    expect(resume[0]).toMatchObject({ jobKey: `resume:answer:${questionId}` });
    const handoff = (resume[0]!.payload as { handoff: string }).handoff;
    expect(handoff).toContain("Move the save button left");
    expect(handoff).toContain(
      `./.paws-visual-review/${marks[0]!.id}.png: shot.png (evidence ${shot.id}, published at commit ${HEAD.slice(0, 7)})`,
    );
    const filesBefore = readdirSync(root).sort();
    const again = await send("Move the save button left", MARKED);
    expect(again.status).toBe(409);
    expect(await listVisualReviewMarks(db, questionId)).toHaveLength(1);
    expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume)).toHaveLength(1);
    expect((await getVisualReview(db, questionId))?.outcome).toBe("changes_requested");
    expect(readdirSync(root).sort()).toEqual(filesBefore);
    expect(
      (await sessionTimeline(db, "native")).activities.filter((entry) =>
        entry.body.includes("requested changes"),
      ),
    ).toHaveLength(1);
  } finally {
    await close();
  }
});
