import {
  auditWorkspaceAccessSteps,
  workspaceMemberUsable,
  getEvidence,
  getLinkAskSteps,
  getWorkItem,
  openVisualReviewFiles,
  sourcelessItemDeciderSteps,
  workspaceMember,
  workspaceReachesItemSteps,
  type StoredEvidence,
  type VisualReviewMark,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import { pawsAnswererId, pawsOnlySession } from "../questions";
import { createHash } from "node:crypto";
import { sniffMedia } from "./media";
import {
  removeEvidenceFile,
  writeEvidenceFile,
  type EvidenceObjects,
  type EvidenceStorage,
} from "./objects";
import { EVIDENCE_LIMITS } from "./store";
import { ulid } from "../core";

export const VISUAL_REVIEW_CHANGES_PATH = "/api/visual-review-changes";

const MAX_NOTE = 10_000;
const MAX_MARKS = 20;
const NO_NOTE = "See the marks on the screenshots.";

export type VisualReviewBinding = {
  itemId: string;
  workspaceId: string;
  headCommit: string;
  evidenceIds: readonly string[];
};

export type VisualReviewChanges = (input: {
  questionId: string;
  answeredBy: string;
  note: string;
  marks: readonly VisualReviewMark[];
  /** The Paws account for the Audit history row. */
  actor: { workspaceId: string; userId: string; name: string };
  /** The open review the upload was checked against; the decision rechecks it in its transaction. */
  binding?: VisualReviewBinding;
}) => Promise<"answered" | "forbidden" | "rejected">;

export type VisualReviewChangesOptions = {
  store: Db;
  root: string;
  objects?: EvidenceObjects;
  principal: { workspaceId: string; userId: string } | undefined;
  sessionIds: readonly string[] | undefined;
  submit: VisualReviewChanges;
  now?: () => number;
};

export async function handleVisualReviewChanges(
  request: Request,
  options: VisualReviewChangesOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== VISUAL_REVIEW_CHANGES_PATH) return null;
  const { store, principal, sessionIds } = options;
  if (principal === undefined || sessionIds === undefined)
    return Response.json({ error: "Sign in to Paws." }, { status: 401 });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  const length = Number(request.headers.get("content-length") ?? NaN);
  if (!Number.isSafeInteger(length) || length > MAX_MARKS * EVIDENCE_LIMITS.image)
    return Response.json({ error: "The marked screenshots are too large." }, { status: 413 });
  let form: Awaited<ReturnType<Request["formData"]>>;
  try {
    form = await request.formData();
  } catch (caughtError1) {
    journalCaught(caughtError1, "review-marks.handleVisualReviewChanges.formData", null);
    return Response.json({ error: "Send the review as a form." }, { status: 400 });
  }
  const questionId = form.get("questionId");
  const note = form.get("note") ?? "";
  if (typeof questionId !== "string" || typeof note !== "string" || note.length > MAX_NOTE)
    return Response.json({ error: "Send a question and a note." }, { status: 400 });
  const member = await workspaceMember(store, principal.workspaceId, principal.userId);
  if (!workspaceMemberUsable(member))
    return Response.json({ error: "Your membership can't answer reviews." }, { status: 403 });
  const review = await openVisualReviewFiles(store, questionId);
  const item = review ? await getWorkItem(store, review.itemId) : null;
  const headCommit = review?.headCommit?.toLowerCase() ?? null;
  if (
    !review ||
    item === null ||
    headCommit === null ||
    !(await store.run((q) =>
      workspaceReachesItemSteps(q, item, { workspaceId: principal.workspaceId, sessionIds }),
    ))
  )
    return Response.json(
      { error: "This review is no longer waiting. Refresh the run." },
      { status: 409 },
    );
  const ask = await store.run((q) => getLinkAskSteps(q, questionId));
  if (
    ask !== null &&
    (ask.closedAt !== null || ask.itemId !== item.id || ask.headCommit.toLowerCase() !== headCommit)
  )
    return Response.json(
      { error: "This review is no longer waiting. Refresh the run." },
      { status: 409 },
    );
  const pawsOnly = pawsOnlySession(item);
  const linearUserId = member.linearUserId?.trim() || null;
  const answeredBy = linearUserId ?? (pawsOnly ? pawsAnswererId(principal.userId) : null);
  const now = (options.now ?? Date.now)();
  const refuse = async (error: string) => {
    await store.run((q) =>
      auditWorkspaceAccessSteps(q, {
        workspaceId: principal.workspaceId,
        userId: principal.userId,
        action: "decision.refused",
        subject: `${item.linearIdentifier ?? item.key ?? item.id} ${headCommit.slice(0, 7)} screenshots`,
        now,
      }),
    );
    return Response.json({ error }, { status: 403 });
  };
  if (!answeredBy)
    return Response.json({ error: "Your membership can't answer reviews." }, { status: 403 });
  if (
    pawsOnly &&
    item.issue === null &&
    !(await store.run((q) =>
      sourcelessItemDeciderSteps(q, {
        itemId: item.id,
        workspaceId: principal.workspaceId,
        userId: principal.userId,
      }),
    ))
  )
    return refuse("Only the people who may decide on this work can request changes.");
  const files: { evidence: StoredEvidence; bytes: Uint8Array }[] = [];
  for (const [key, value] of form.entries() as Iterable<[string, Bun.FormDataEntryValue]>) {
    if (!key.startsWith("mark:")) continue;
    const evidenceId = key.slice("mark:".length);
    const evidence = await getEvidence(store, evidenceId);
    if (
      typeof value === "string" ||
      files.length >= MAX_MARKS ||
      !review.evidenceIds.includes(evidenceId) ||
      files.some((file) => file.evidence.id === evidenceId) ||
      evidence === null ||
      evidence.itemId !== item.id ||
      evidence.checkId !== review.checkId ||
      evidence.headCommit.toLowerCase() !== headCommit ||
      !evidence.mediaType.startsWith("image/") ||
      value.size > EVIDENCE_LIMITS.image
    )
      return Response.json({ error: "A mark doesn't match a screenshot." }, { status: 400 });
    const bytes = new Uint8Array(await value.arrayBuffer());
    if (sniffMedia(bytes.subarray(0, 64)) !== "image/png")
      return Response.json({ error: "Marked screenshots must be PNG." }, { status: 400 });
    files.push({ evidence, bytes });
  }
  for (const evidenceId of review.evidenceIds) {
    const evidence = await getEvidence(store, evidenceId);
    if (
      evidence === null ||
      evidence.itemId !== item.id ||
      evidence.checkId !== review.checkId ||
      evidence.headCommit.toLowerCase() !== headCommit
    )
      return Response.json(
        { error: "This review is no longer waiting. Refresh the run." },
        { status: 409 },
      );
  }
  if (files.length === 0 && note.trim() === "")
    return Response.json(
      { error: "Draw on a screenshot or write what to change." },
      { status: 400 },
    );
  const marks: VisualReviewMark[] = [];
  try {
    for (const file of files) {
      const id = ulid(now);
      await writeEvidenceFile(store, options, file.evidence, id, file.bytes, now);
      marks.push({
        id,
        questionId,
        evidenceId: file.evidence.id,
        sizeBytes: file.bytes.byteLength,
        sha256: createHash("sha256").update(file.bytes).digest("hex"),
        createdAt: now,
      });
    }
    const result = await options.submit({
      questionId,
      answeredBy,
      note: note.trim() || NO_NOTE,
      marks,
      actor: { workspaceId: principal.workspaceId, userId: principal.userId, name: member.name },
      binding: {
        itemId: item.id,
        workspaceId: principal.workspaceId,
        headCommit,
        evidenceIds: review.evidenceIds,
      },
    });
    if (result === "answered") return Response.json({ ok: true, marks: marks.length });
    await removeMarks(store, options, marks);
    if (result === "forbidden")
      return refuse("Only the people who may decide on this work can request changes.");
    return Response.json(
      { error: "This review is no longer waiting. Refresh the run." },
      { status: 409 },
    );
  } catch (error) {
    await removeMarks(store, options, marks);
    throw error;
  }
}

async function removeMarks(
  store: Db,
  storage: EvidenceStorage,
  marks: readonly VisualReviewMark[],
): Promise<void> {
  await Promise.all(marks.map((mark) => removeEvidenceFile(store, storage, mark.id)));
}
