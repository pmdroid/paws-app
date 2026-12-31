import { latestPreviewSteps, previewApprovalsSteps } from "../db";
import { askSteps, restartSteps } from "./operations";
import { askWithLinkSteps, linkAskAvailable } from "./link-ask";
import { questionSession } from "./item-reads";
import { journalCaught } from "../journal";
import { randomUUID } from "node:crypto";
import type { EvidenceApproval, ResolvedEvidence } from "../closeout-spec";
import {
  mediaKind,
  readEvidenceBytes,
  type EvidenceStorage,
  type VisualReviewBinding,
} from "../evidence";
import { inertMarkdown, JOB_KIND, type RecordedApproval } from "../core";
import {
  setQuestionHandoffVersionSteps,
  type LinkAsk,
  type WorkItemRecord,
  applyWorkItemEventSteps,
  closeLinkAskSteps,
  enqueueJobOnceSteps,
  enqueueOutboxOnceSteps,
  getEvidenceSteps,
  getLinkAskSteps,
  getWorkItemSteps,
  itemSourceSteps,
  latestEvidence,
  listEvidenceSteps,
  listVisualReviewMarksSteps,
  listVisualReviewsSteps,
  saveCheckpointSteps,
  saveVisualReviewMarksSteps,
  pawsWorkInWorkspaceSteps,
  type Db,
  type Q,
  type Steps,
  type StoredEvidence,
  type VisualReviewMark,
} from "../db";
import { reviewMarkPath } from "./input-files";
import { pawsIssueUrl } from "./open-findings";
import { compareScreenshots } from "./screenshot-diff";
import {
  acceptedVisualReviewsSteps,
  approvalChangesHandoff,
  approvalGivenHandoff,
  approvalLinkDetail,
  approvalTime,
  carriedInFull,
  humanApprovedScreensSteps,
  recordCarriedVisualReviewSteps,
  visualReviewCarriedNote,
  type VisualReviewCarry,
  cancelQuestionSteps,
  findOpenQuestionSteps,
  getQuestionSteps,
  getVisualReviewSteps,
  insertVisualReviewSteps,
  lastVisualReviewFeedbackSteps,
  openVisualReviewContinueSteps,
  parseVisualReviewAnswer,
  recordVisualReviewAnswerSteps,
  rejectedEvidenceIdsSteps,
  shortCommit,
  visualReviewAcceptedHandoff,
  visualReviewChangesHandoff,
  visualReviewLinkDetail,
  visualReviewRoundsSteps,
  VISUAL_REVIEW_ROUNDS,
  type StoredQuestion,
  type StoredVisualReview,
} from "../questions";

type DueReview = { requirement: ResolvedEvidence; evidenceIds: string[] } | null;

export function* dueVisualReviewSteps(
  q: Q,
  itemId: string,
  requirements: readonly ResolvedEvidence[],
  approvals: readonly EvidenceApproval[],
): Steps<DueReview> {
  const rejected = yield* rejectedEvidenceIdsSteps(q, itemId);
  const evidence = latestEvidence(yield* listEvidenceSteps(q, itemId));
  for (const requirement of requirements) {
    const evidenceIds = evidence
      .filter(
        (row) =>
          row.checkId === requirement.id &&
          !rejected.has(row.id) &&
          requirement.media.some((media) => media === mediaKind(row.mediaType)),
      )
      .map((row) => row.id);
    if (evidenceIds.length < requirement.minimum) continue;
    const covered = approvals.some(
      (approval) =>
        approval.checkId === requirement.id &&
        evidenceIds.every((id) => approval.evidenceIds.includes(id)),
    );
    if (!covered) return { requirement, evidenceIds };
  }
  return null;
}

export type VisualReviewCarryPlan = {
  carried: VisualReviewCarry[];
};

export async function planVisualReviewCarry(
  store: Db,
  itemId: string,
  checkId: string,
  evidenceIds: readonly string[],
  storage: EvidenceStorage | undefined,
): Promise<VisualReviewCarryPlan> {
  const plan: VisualReviewCarryPlan = { carried: [] };
  const origins = await store.run((q) => humanApprovedScreensSteps(q, itemId, checkId));
  const approved: ((typeof origins)[number] & { row: StoredEvidence })[] = [];
  for (const origin of origins) {
    const row = await store.run((q) => getEvidenceSteps(q, origin.fromEvidenceId));
    if (row) approved.push({ ...origin, row });
  }
  for (const id of evidenceIds) {
    const row = await store.run((q) => getEvidenceSteps(q, id));
    if (row === null) continue;
    const before = approved.findLast(
      (entry) => entry.row.displayName === row.displayName && entry.row.checkId === row.checkId,
    );
    if (before === undefined) continue;
    const { row: seen, ...origin } = before;
    if (seen.sha256 === row.sha256) {
      plan.carried.push({ ...origin, evidenceId: id, match: "identical" });
      continue;
    }
    if (
      storage !== undefined &&
      seen.mediaType.startsWith("image/") &&
      row.mediaType.startsWith("image/") &&
      (await looksTheSame(store, storage, seen.id, row.id))
    ) {
      plan.carried.push({ ...origin, evidenceId: id, match: "similar" });
    }
  }
  return plan;
}

async function looksTheSame(
  store: Db,
  storage: EvidenceStorage,
  before: string,
  after: string,
): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([
      readEvidenceBytes(store, storage, before),
      readEvidenceBytes(store, storage, after),
    ]);
    return (await compareScreenshots(a, b))?.same === true;
  } catch (caughtError1) {
    journalCaught(caughtError1, "visual-review.looksTheSame.all", null);
    return false;
  }
}

type CarryInput = {
  item: WorkItemRecord;
  sessionId: string;
  checkId: string;
  evidenceIds: readonly string[];
  carried: readonly VisualReviewCarry[];
  head: string;
  now: number;
};

export function* carryVisualReviewSteps(q: Q, input: CarryInput): Steps<StoredVisualReview> {
  const review = yield* recordCarriedVisualReviewSteps(q, {
    itemId: input.item.id,
    checkId: input.checkId,
    evidenceIds: input.evidenceIds,
    carried: input.carried,
    headCommit: input.head,
    now: input.now,
  });
  const approvedAt = Math.max(...input.carried.map((entry) => entry.approvedAt));
  yield* postNoteSteps(
    q,
    input.sessionId,
    input.item,
    visualReviewCarriedNote(approvedAt, input.now),
    `visual-review-carried:${review.questionId}`,
    input.now,
  );
  return review;
}

type PendingReview = { question: StoredQuestion; review: StoredVisualReview } | null;

export function* pendingVisualReviewSteps(q: Q, item: WorkItemRecord): Steps<PendingReview> {
  const question = yield* findOpenQuestionSteps(q, item.sessionId);
  if (question?.itemId !== item.id) return null;
  if (question.kind !== "visual-review" && question.kind !== "link") return null;
  const review = yield* getVisualReviewSteps(q, question.id);
  return review?.kind === "review" ? { question, review } : null;
}

export function* cancelVisualReviewQuestionSteps(
  q: Q,
  questionId: string,
  reason: "head_moved" | "cancelled",
  now: number,
): Steps<void> {
  yield* cancelQuestionSteps(q, questionId, now);
  if ((yield* getLinkAskSteps(q, questionId))?.closedAt !== null) return;
  yield* closeLinkAskSteps(q, questionId, { reason, now });
}

export function reviewable(item: WorkItemRecord | null): item is WorkItemRecord {
  return item?.state === "verifying" && !item.cancelRequested;
}

/* Why: An accepted change checks again when its base moves, and its approval ends with the old base. The new request must open from the merge queue too. */
export function approvable(item: WorkItemRecord | null): item is WorkItemRecord {
  return item?.state === "merge_queue" ? !item.cancelRequested : reviewable(item);
}

type AskForReview = {
  item: WorkItemRecord;
  runId: string | null;
  sessionId: string;
  checkId: string;
  evidenceIds: readonly string[];
  base: string;
  head: string;
  publicUrl: string;
  now: number;
  carried?: readonly VisualReviewCarry[];
  approval?: RecordedApproval;
};

export function* askForVisualReviewSteps(q: Q, input: AskForReview): Steps<boolean> {
  const { item, sessionId } = input;
  const carried = input.carried ?? [];
  const current = yield* getWorkItemSteps(q, item.id);
  if (!approvable(current) || (!input.approval && !reviewable(current))) return false;
  if ((yield* findOpenQuestionSteps(q, sessionId)) !== null) return false;
  if (!linkAskAvailable(input.publicUrl) || questionSession(current) !== sessionId) {
    yield* postNoteSteps(
      q,
      sessionId,
      current,
      VISUAL_REVIEW_NEEDS_LINK,
      `visual-review-needs-link:${item.id}:${input.head}`,
      input.now,
    );
    return false;
  }
  const skipped = new Set(carried.map((entry) => entry.evidenceId));
  const names = new Map<string, string>();
  for (const id of input.evidenceIds)
    names.set(id, (yield* getEvidenceSteps(q, id))?.displayName ?? id);
  const name = (id: string) => names.get(id) ?? id;
  const { question } = yield* askWithLinkSteps(q, {
    item: current,
    runId: input.runId,
    kind: "screenshots",
    head: input.head,
    ...(input.approval
      ? {
          title: input.approval.question,
          detail: approvalLinkDetail(input.checkId, input.head, input.approval),
          plain: true,
        }
      : {
          detail: visualReviewLinkDetail(
            input.checkId,
            input.evidenceIds.filter((id) => !skipped.has(id)).map(name),
            carried.map((entry) => name(entry.evidenceId)),
          ),
        }),
    publicUrl: input.publicUrl,
    now: input.now,
    pending: true,
  });
  yield* insertVisualReviewSteps(q, {
    questionId: question.id,
    itemId: item.id,
    checkId: input.checkId,
    evidenceIds: input.evidenceIds,
    headCommit: input.head,
    now: input.now,
    carried,
    ...(input.approval ? { approval: input.approval } : {}),
  });
  return true;
}

export const VISUAL_REVIEW_NEEDS_LINK =
  "This work needs a person's approval, and Paws has no dashboard link that a person can open. Set PAWS_PUBLIC_URL to an https address. A reply here can't approve it.";

export function* postNoteSteps(
  q: Q,
  sessionId: string,
  item: WorkItemRecord,
  body: string,
  key: string,
  now: number,
): Steps<void> {
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "activity",
    orderingKey: sessionId,
    idempotencyKey: key,
    delivery: "critical",
    payload: {
      id: randomUUID(),
      sessionId,
      itemId: item.id,
      issueId: null,
      kind: "thought",
      body,
    },
    now,
  });
}

export function* recordVisualReviewOutcomeSteps(
  q: Q,
  question: StoredQuestion,
  review: StoredVisualReview,
  now: number,
): Steps<"changes" | "asked"> {
  const answer = question.answer ?? "";
  const answeredBy = question.answeredBy ?? "";
  if (review.kind === "continue") {
    const extra = /^keep going[.!]?$/i.test(answer.trim()) ? undefined : answer.trim();
    yield* recordVisualReviewAnswerSteps(q, question.id, {
      outcome: "continued",
      answeredBy,
      now,
      ...(extra ? { feedback: extra } : {}),
    });
    return "changes";
  }
  const parsed = parseVisualReviewAnswer(answer);
  yield* recordVisualReviewAnswerSteps(q, question.id, {
    outcome: "changes_requested",
    answeredBy,
    now,
    feedback: parsed.kind === "changes" ? parsed.feedback : answer.trim(),
  });
  if ((yield* visualReviewRoundsSteps(q, question.itemId, review.checkId)) < VISUAL_REVIEW_ROUNDS)
    return "changes";
  yield* openVisualReviewContinueSteps(q, {
    ask: askSteps,
    itemId: question.itemId,
    runId: question.runId,
    sessionId: question.sessionId,
    checkId: review.checkId,
    now,
  });
  return "asked";
}

export function* visualReviewBindingValidSteps(
  q: Q,
  input: {
    questionId: string;
    item: WorkItemRecord;
    review: StoredVisualReview;
    binding: VisualReviewBinding;
    linkAsk?: LinkAsk | null;
    marks?: readonly VisualReviewMark[];
  },
): Steps<boolean> {
  const { item, review, binding } = input;
  const head = binding.headCommit.toLowerCase();
  if (
    review.kind !== "review" ||
    review.outcome !== null ||
    review.questionId !== input.questionId ||
    review.itemId !== item.id ||
    binding.itemId !== item.id ||
    review.headCommit === null ||
    review.headCommit.toLowerCase() !== head
  )
    return false;
  if (
    input.linkAsk &&
    (input.linkAsk.kind !== "screenshots" ||
      input.linkAsk.closedAt !== null ||
      input.linkAsk.questionId !== input.questionId ||
      input.linkAsk.itemId !== item.id ||
      input.linkAsk.headCommit.toLowerCase() !== head)
  )
    return false;
  const carried = new Set(review.carried.map((entry) => entry.evidenceId));
  const evidenceIds = review.evidenceIds.filter((id) => !carried.has(id));
  const bound = [...new Set(binding.evidenceIds)];
  if (
    bound.length !== binding.evidenceIds.length ||
    evidenceIds.length !== bound.length ||
    evidenceIds.some((id) => !bound.includes(id))
  )
    return false;
  if (!(yield* pawsWorkInWorkspaceSteps(q, item.id, binding.workspaceId))) return false;
  for (const mark of input.marks ?? []) {
    if (mark.questionId !== input.questionId || !bound.includes(mark.evidenceId)) return false;
    const evidence = yield* getEvidenceSteps(q, mark.evidenceId);
    if (
      evidence === null ||
      evidence.itemId !== item.id ||
      (review.approval ? !review.approval.draw : evidence.checkId !== review.checkId)
    )
      return false;
  }
  return true;
}

/* Why: A decision on the screenshots link ask, inside its transaction, after the question is answered. `approve` comes only from the item page and passes the check for the ask's head and files. `changes` comes from the page, with the drawn marks, or from a Linear reply. Returns false when the ask has no visual review, so the caller hands the decision back as usual. */
export function* decideVisualReviewSteps(
  q: Q,
  input: {
    linkAsk: LinkAsk;
    decision: "approve" | "changes";
    feedback: string;
    answeredBy: string;
    marks?: readonly VisualReviewMark[];
    now: number;
  },
  notifications: { ready: boolean },
): Steps<boolean> {
  const { linkAsk, now } = input;
  const review = yield* getVisualReviewSteps(q, linkAsk.questionId);
  const question = yield* getQuestionSteps(q, linkAsk.questionId);
  if (review?.kind !== "review" || question === null) return false;
  if (input.decision === "approve") {
    yield* recordVisualReviewAnswerSteps(q, review.questionId, {
      outcome: "accepted",
      answeredBy: input.answeredBy,
      headCommit: linkAsk.headCommit,
      now,
    });
    const item = yield* getWorkItemSteps(q, review.itemId);
    if (
      item?.state !== "awaiting_input" ||
      (yield* findOpenQuestionSteps(q, question.sessionId)) !== null
    )
      return true;
    yield* applyWorkItemEventSteps(q, item.id, "reverify_requested", { now });
    if (item.checkpoint)
      yield* saveCheckpointSteps(q, item.id, { ...item.checkpoint, phase: "verifying" });
    const { inserted } = yield* enqueueJobOnceSteps(q, {
      queue: JOB_KIND.reverify,
      jobKey: `visual-review-accepted:${review.questionId}`,
      payload: { itemId: item.id, decide: true },
      now,
    });
    if (inserted) notifications.ready = true;
    return true;
  }
  if (input.marks?.length) yield* saveVisualReviewMarksSteps(q, input.marks);
  yield* recordVisualReviewAnswerSteps(q, review.questionId, {
    outcome: "changes_requested",
    answeredBy: input.answeredBy,
    feedback: input.feedback,
    headCommit: linkAsk.headCommit,
    now,
  });
  if ((yield* visualReviewRoundsSteps(q, review.itemId, review.checkId)) >= VISUAL_REVIEW_ROUNDS) {
    yield* openVisualReviewContinueSteps(q, {
      ask: askSteps,
      itemId: review.itemId,
      runId: question.runId,
      sessionId: question.sessionId,
      checkId: review.checkId,
      now,
    });
    return true;
  }
  const item = yield* getWorkItemSteps(q, review.itemId);
  if (item === null) return true;
  const restarted = yield* restartSteps(q, item, {
    reason: "review",
    body: (yield* visualReviewHandoffSteps(q, review.questionId)) ?? "",
    jobKey: `resume:answer:${review.questionId}`,
    now,
  });
  if (restarted?.armed) notifications.ready = true;
  if (restarted !== null)
    yield* setQuestionHandoffVersionSteps(
      q,
      review.questionId,
      (yield* getWorkItemSteps(q, item.id))!.version,
    );
  return true;
}

export function* visualReviewHandoffSteps(q: Q, questionId: string): Steps<string | null> {
  const review = yield* getVisualReviewSteps(q, questionId);
  if (review === null) return null;
  if (review.approval && review.outcome === "accepted") return approvalGivenHandoff(review.checkId);
  if (review.approval && review.outcome === "changes_requested")
    return yield* approvalChangesSteps(q, review, review.feedback ?? "");
  if (review.outcome === "accepted") return visualReviewAcceptedHandoff(review.checkId);
  if (review.outcome === "changes_requested")
    return visualReviewChangesHandoff(
      review.checkId,
      review.feedback ?? "",
      yield* markedFilesSteps(q, review.itemId, questionId),
    );
  if (review.outcome === "continued") {
    const last = yield* lastVisualReviewFeedbackSteps(q, review.itemId, review.checkId);
    const feedback = [last?.feedback ?? "", review.feedback].filter(Boolean).join("\n\n");
    const asked = last ? yield* getVisualReviewSteps(q, last.questionId) : null;
    if (asked?.approval) return yield* approvalChangesSteps(q, asked, feedback);
    return visualReviewChangesHandoff(
      review.checkId,
      feedback,
      last ? yield* markedFilesSteps(q, review.itemId, last.questionId) : [],
    );
  }
  return null;
}

function* approvalChangesSteps(q: Q, review: StoredVisualReview, feedback: string) {
  const published = new Set<string>();
  for (const id of review.evidenceIds) {
    const checkId = (yield* getEvidenceSteps(q, id))?.checkId;
    if (checkId && checkId !== review.checkId) published.add(checkId);
  }
  return approvalChangesHandoff(
    review.checkId,
    review.approval!.question,
    feedback,
    yield* markedFilesSteps(q, review.itemId, review.questionId),
    [...published],
  );
}

function* markedFilesSteps(q: Q, itemId: string, questionId: string) {
  const evidence = new Map((yield* listEvidenceSteps(q, itemId)).map((row) => [row.id, row]));
  return (yield* listVisualReviewMarksSteps(q, questionId)).flatMap((mark) => {
    const row = evidence.get(mark.evidenceId);
    return row
      ? [
          {
            path: reviewMarkPath(mark.id),
            displayName: row.displayName,
            evidenceId: row.id,
            headCommit: row.headCommit,
          },
        ]
      : [];
  });
}

export function* visualReviewApprovalsSteps(
  q: Q,
  itemId: string,
  task: string,
): Steps<EvidenceApproval[]> {
  return [
    ...(yield* previewApprovalsSteps(q, itemId, task)),
    ...(yield* acceptedVisualReviewsSteps(q, itemId))
      .filter((review) => review.approval === null)
      .map((review) => ({
        task,
        checkId: review.checkId,
        evidenceIds: review.evidenceIds,
        approvedBy: review.answeredBy ?? "",
        approvedAt: new Date(review.answeredAt ?? review.createdAt).toISOString(),
        ...(review.headCommit ? { commit: review.headCommit } : {}),
      })),
  ];
}

/* Invariant: Where the visual review was answered, for the pull request note: the tracker's page for work that has one, else the item's Paws page, or Paws without a link when Paws has no public address. */
async function reviewPlace(
  store: Db,
  item: WorkItemRecord,
  publicUrl: string | null,
): Promise<string> {
  const source = await store.run((q) => itemSourceSteps(q, item));
  if (source?.url) return `[${source.label}](<${source.url}>)`;
  const page = pawsIssueUrl(publicUrl, item);
  return page === null ? "Paws" : `[Paws](<${page}>)`;
}

export async function visualReviewPullRequestNote(
  store: Db,
  item: WorkItemRecord,
  publicUrl: string | null,
  now: number = Date.now(),
): Promise<string> {
  const reviews = await store.run((q) => listVisualReviewsSteps(q, item.id));
  // Invariant: An approval counts for one commit, so only the last answer to each check's question still says anything.
  const accepted = reviews.filter(
    (review, index) =>
      review.outcome === "accepted" &&
      (!review.approval ||
        !reviews.some(
          (later, at) => at > index && later.approval && later.checkId === review.checkId,
        )),
  );
  const last = await store.run((q) => latestPreviewSteps(q, item.id, now));
  const page = last && pawsIssueUrl(publicUrl, item);
  // Why: A recycled VM port can point to a different run. Link to the item's current preview after a run stops.
  const preview = last?.live?.url
    ? `[Live preview](<${last.live.url}>)`
    : page
      ? `[Preview in Paws](<${page}#live-preview>) (available during a live run)`
      : "";
  if (accepted.length === 0) return preview;
  const evidence = await store.run((q) => listEvidenceSteps(q, item.id));
  const question = await reviewPlace(store, item, publicUrl);
  const linkAsked = new Set<string>();
  for (const review of accepted)
    if (
      !carriedInFull(review) &&
      (await store.run((q) => getLinkAskSteps(q, review.questionId))) !== null
    )
      linkAsked.add(review.questionId);
  const base = publicUrl?.replace(/\/+$/, "");
  const names = new Map(evidence.map((row) => [row.id, row.displayName]));
  return (
    (preview ? preview + "\n\n" : "") +
    accepted
      .map((review) => {
        const by = review.answeredBy ?? "a reviewer";
        const full = carriedInFull(review);
        const origins = [
          ...new Map(review.carried.map((entry) => [entry.approvalId, entry])).values(),
        ];
        const carried = origins.map((origin) => {
          const screens = review.carried
            .filter((entry) => entry.approvalId === origin.approvalId)
            .map((entry) => names.get(entry.evidenceId) ?? entry.evidenceId);
          return `${full ? "Visual review carried over" : "Carried over"} from the approval by ${origin.approvedBy} at ${approvalTime(origin.approvedAt, now)} (approval ${origin.approvalId}), unchanged since: ${screens.join(", ")}.`;
        });
        return [
          ...(full
            ? []
            : [
                review.approval
                  ? `${inertMarkdown(review.checkId)}: "${inertMarkdown(review.approval.question)}" Approved by ${by} in Paws for ${shortCommit(review.headCommit ?? "")}.`
                  : !linkAsked.has(review.questionId)
                    ? `Visual review accepted by ${by} in ${question}.`
                    : `Visual review accepted by ${by} in Paws for ${shortCommit(review.headCommit ?? "")}.`,
              ]),
          ...carried,
          ...latestEvidence(evidence.filter((row) => review.evidenceIds.includes(row.id))).flatMap(
            (row) => {
              const label = row.displayName.replace(/[\\[\]]/g, "\\$&");
              const url =
                row.assetUrl || (base ? `${base}/evidence/${encodeURIComponent(row.id)}` : null);
              if (!url) return [];
              return [
                `${row.assetUrl && row.mediaType.startsWith("image/") ? "!" : ""}[${label}](<${url}>)`,
              ];
            },
          ),
        ].join("\n\n");
      })
      .join("\n\n")
  );
}
