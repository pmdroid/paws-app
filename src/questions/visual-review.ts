import { randomUUID } from "node:crypto";
import {
  approvedVisualReviewRowsSteps,
  insertVisualReviewRowSteps,
  itemVisualReviewRowsSteps,
  lastVisualReviewFeedbackRowSteps,
  markVisualReviewRowStaleSteps,
  recordVisualReviewAnswerRowSteps,
  visualReviewRoundCountsSteps,
  visualReviewRowSteps,
  type Q,
  type Steps,
  type Db,
} from "../db";
import type { RecordedApproval } from "../core";
import { askSteps } from "./lifecycle";
import type { StoredQuestion } from "./store";

export const VISUAL_REVIEW_QUESTION = "Visual review: accept, or describe the changes you want.";

export const VISUAL_REVIEW_OPTIONS = ["Accept", "Request changes"] as const;

export const VISUAL_REVIEW_ROUNDS = 3;

export const VISUAL_REVIEW_CONTINUE_OPTIONS = ["Keep going"] as const;

export function visualReviewContinueQuestion(rounds: number): string {
  return `Visual review: ${rounds} rounds of changes so far. Keep going, or stop the task. A reply other than Keep going goes to the agent with the last feedback.`;
}

export type VisualReviewKind = "review" | "continue";

export type VisualReviewOutcome = "accepted" | "changes_requested" | "stale" | "continued";

export type VisualReviewCarry = {
  evidenceId: string;
  fromEvidenceId: string;
  approvalId: string;
  approvedBy: string;
  approvedAt: number;
  match: "identical" | "similar";
};

export type StoredVisualReview = {
  questionId: string;
  itemId: string;
  checkId: string;
  evidenceIds: string[];
  createdAt: number;
  kind: VisualReviewKind;
  outcome: VisualReviewOutcome | null;
  answeredBy: string | null;
  answeredAt: number | null;
  feedback: string | null;
  headCommit: string | null;
  carried: VisualReviewCarry[];
  /* Invariant: What a check asked and showed. Null for the review of an evidence check's own files. */
  approval: RecordedApproval | null;
};

type VisualReviewRow = {
  question_id: string;
  item_id: string;
  check_id: string;
  evidence_ids: string;
  created_at: number;
  kind: VisualReviewKind;
  outcome: VisualReviewOutcome | null;
  answered_by: string | null;
  answered_at: number | null;
  feedback: string | null;
  head_commit: string | null;
  carried: string | null;
  approval: string | null;
};

type StepsAsk = (
  q: Q,
  asker: { itemId: string; runId: string | null; sessionId: string },
  kind: "visual-review",
  body: string,
  input: { options: string[]; context?: string; now: number },
) => Steps<{ question: StoredQuestion }>;

type InsertInput = {
  questionId: string;
  itemId: string;
  checkId: string;
  evidenceIds: readonly string[];
  headCommit: string;
  now: number;
  carried?: readonly VisualReviewCarry[];
  approval?: RecordedApproval;
};

export function* insertVisualReviewSteps(q: Q, input: InsertInput): Steps<StoredVisualReview> {
  yield* insertVisualReviewRowSteps(q, {
    questionId: input.questionId,
    itemId: input.itemId,
    checkId: input.checkId,
    evidenceIds: input.evidenceIds,
    createdAt: input.now,
    headCommit: input.headCommit,
    ...(input.carried?.length ? { carried: input.carried } : {}),
    ...(input.approval ? { approval: input.approval } : {}),
  });
  return (yield* getVisualReviewSteps(q, input.questionId))!;
}

export function visualReviewLinkDetail(
  checkId: string,
  screens: readonly string[],
  carried: readonly string[] = [],
): string {
  const count = screens.length === 1 ? "1 changed screen" : `${screens.length} changed screens`;
  return [
    `${count} for ${checkId}${screens.length ? `: ${screens.join(", ")}` : ""}.`,
    ...(carried.length
      ? [`Unchanged since your approval, so not asked again: ${carried.join(", ")}.`]
      : []),
  ].join(" ");
}

type CarriedInput = {
  itemId: string;
  checkId: string;
  evidenceIds: readonly string[];
  carried: readonly VisualReviewCarry[];
  headCommit: string;
  now: number;
};

export function* recordCarriedVisualReviewSteps(
  q: Q,
  input: CarriedInput,
): Steps<StoredVisualReview> {
  const latest = input.carried.reduce((last, entry) =>
    entry.approvedAt > last.approvedAt ? entry : last,
  );
  const id = `carry_${randomUUID()}`;
  yield* insertVisualReviewRowSteps(q, {
    questionId: id,
    itemId: input.itemId,
    checkId: input.checkId,
    evidenceIds: input.evidenceIds,
    createdAt: input.now,
    headCommit: input.headCommit,
    carried: input.carried,
    outcome: "accepted",
    answeredBy: latest.approvedBy,
    answeredAt: input.now,
  });
  return (yield* getVisualReviewSteps(q, id))!;
}

export function carriedInFull(review: {
  evidenceIds: readonly string[];
  carried: readonly { evidenceId: string }[];
}): boolean {
  return (
    review.carried.length > 0 &&
    review.evidenceIds.every((id) => review.carried.some((entry) => entry.evidenceId === id))
  );
}

type ApprovedScreen = Omit<VisualReviewCarry, "evidenceId" | "match">;

export function* humanApprovedScreensSteps(
  q: Q,
  itemId: string,
  checkId: string,
): Steps<ApprovedScreen[]> {
  const rows = (yield* approvedVisualReviewRowsSteps(q, itemId, checkId)) as VisualReviewRow[];
  const seen = new Map<string, ApprovedScreen>();
  for (const review of rows.map(mapVisualReview)) {
    const carried = new Map(review.carried.map((entry) => [entry.evidenceId, entry]));
    for (const id of review.evidenceIds) {
      const from = carried.get(id);
      const origin = from
        ? {
            fromEvidenceId: from.fromEvidenceId,
            approvalId: from.approvalId,
            approvedBy: from.approvedBy,
            approvedAt: from.approvedAt,
          }
        : {
            fromEvidenceId: id,
            approvalId: review.questionId,
            approvedBy: review.answeredBy!,
            approvedAt: review.answeredAt ?? review.createdAt,
          };
      seen.delete(origin.fromEvidenceId);
      seen.set(origin.fromEvidenceId, origin);
    }
  }
  return [...seen.values()];
}

export function* getVisualReviewSteps(q: Q, questionId: string): Steps<StoredVisualReview | null> {
  const row = (yield* visualReviewRowSteps(q, questionId)) as VisualReviewRow | undefined;
  return row === undefined ? null : mapVisualReview(row);
}

export async function getVisualReview(
  store: Db,
  questionId: string,
): Promise<StoredVisualReview | null> {
  return store.run((q) => getVisualReviewSteps(q, questionId));
}

type ContinueInput = {
  itemId: string;
  runId: string | null;
  sessionId: string;
  checkId: string;
  now: number;
};

export function* openVisualReviewContinueSteps(
  q: Q,
  input: ContinueInput & { ask?: StepsAsk },
): Steps<StoredQuestion> {
  const { question } = yield* (input.ask ?? askSteps)(
    q,
    { itemId: input.itemId, runId: input.runId, sessionId: input.sessionId },
    "visual-review",
    visualReviewContinueQuestion(VISUAL_REVIEW_ROUNDS),
    { options: [...VISUAL_REVIEW_CONTINUE_OPTIONS], now: input.now },
  );
  yield* insertVisualReviewRowSteps(q, {
    questionId: question.id,
    itemId: input.itemId,
    checkId: input.checkId,
    evidenceIds: [],
    createdAt: input.now,
    kind: "continue",
  });
  return question;
}

type ReviewAnswer = {
  outcome: VisualReviewOutcome;
  answeredBy: string;
  now: number;
  feedback?: string;
  headCommit?: string;
};

export function* recordVisualReviewAnswerSteps(q: Q, questionId: string, input: ReviewAnswer) {
  yield* recordVisualReviewAnswerRowSteps(q, questionId, input);
}

export function* markVisualReviewStaleSteps(q: Q, questionId: string) {
  yield* markVisualReviewRowStaleSteps(q, questionId);
}

export function* acceptedVisualReviewsSteps(q: Q, itemId: string) {
  return (
    (yield* itemVisualReviewRowsSteps(q, itemId, ["accepted"], true)) as VisualReviewRow[]
  ).map(mapVisualReview);
}

export function* rejectedEvidenceIdsSteps(q: Q, itemId: string): Steps<Set<string>> {
  const rows = (yield* itemVisualReviewRowsSteps(
    q,
    itemId,
    ["changes_requested", "stale", "accepted"],
    false,
  )) as VisualReviewRow[];
  const rejected = new Set<string>();
  // Why: The rows come in the order of their answers, and the last answer about a file counts.
  for (const { outcome, approval, evidenceIds } of rows.map(mapVisualReview)) {
    if (outcome === "stale" && approval) continue;
    for (const id of evidenceIds) {
      if (outcome === "accepted") rejected.delete(id);
      else rejected.add(id);
    }
  }
  return rejected;
}

export function* visualReviewRoundsSteps(q: Q, itemId: string, checkId: string): Steps<number> {
  const row = yield* visualReviewRoundCountsSteps(q, itemId, checkId);
  return row.changes - VISUAL_REVIEW_ROUNDS * row.continued;
}

export function* lastVisualReviewFeedbackSteps(q: Q, itemId: string, checkId: string) {
  return yield* lastVisualReviewFeedbackRowSteps(q, itemId, checkId);
}

export type VisualReviewAnswer =
  | { kind: "accept" }
  | { kind: "changes"; feedback: string }
  | { kind: "describe" };

export function parseVisualReviewAnswer(answer: string): VisualReviewAnswer {
  const text = answer.trim();
  if (/^(accept|accepted|approve|approved)[.!]?$/i.test(text)) return { kind: "accept" };
  const feedback = text.replace(/^request changes\s*[:.\-–—]?\s*/i, "").trim();
  return feedback === "" ? { kind: "describe" } : { kind: "changes", feedback };
}

export function visualReviewAcceptedHandoff(checkId: string): string {
  return [
    "Handoff from the previous session.",
    `The visual review of check ${checkId} was accepted. The check passes for the files it covered.`,
    "Finish Closeout and open the pull request. Do not change files under the check's paths unless you have to; a change there needs another visual review.",
  ].join("\n");
}

export function approvalLinkDetail(
  checkId: string,
  head: string,
  approval: RecordedApproval,
): string {
  const listed = approval.show.slice(0, 5).map((entry) => entry.title);
  const more = approval.show.length - listed.length;
  return `${checkId} asks about ${head.slice(0, 7)} and shows: ${listed.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`;
}

export function approvalGivenHandoff(checkId: string): string {
  return [
    "Handoff from the previous session.",
    `A person approved what check ${checkId} showed. That counts for this one commit.`,
    "Finish Closeout and open the pull request. Do not commit again unless you have to: Paws asks again for every new commit.",
  ].join("\n");
}

export function approvalChangesHandoff(
  checkId: string,
  question: string,
  feedback: string,
  marked: readonly VisualReviewMarkedFile[],
  republish: readonly string[],
): string {
  return [
    "Handoff from the previous session.",
    `Check ${checkId} asked a person: ${question}`,
    "The person asked for changes:",
    feedback,
    ...markedLines(marked),
    ...republish.map(
      (id) =>
        `The files you published for ${id} no longer count. Publish new ones with publish_artifact and checkId "${id}".`,
    ),
    `Fix this and commit. Check ${checkId} runs again on the new commit, and a person decides again.`,
  ].join("\n");
}

function markedLines(marked: readonly VisualReviewMarkedFile[]): string[] {
  return marked.length
    ? [
        "The reviewer drew on these screenshots to show what to change. Open each image and look at the marks:",
        ...marked.map(
          (file) =>
            `- ${file.path}: ${file.displayName} (evidence ${file.evidenceId}, published at commit ${file.headCommit.slice(0, 7)})`,
        ),
      ]
    : [];
}

export type VisualReviewMarkedFile = {
  path: string;
  displayName: string;
  evidenceId: string;
  headCommit: string;
};

export function visualReviewChangesHandoff(
  checkId: string,
  feedback: string,
  marked: readonly VisualReviewMarkedFile[] = [],
): string {
  return [
    "Handoff from the previous session.",
    `The reviewer requested changes in the visual review of check ${checkId}:`,
    feedback,
    ...markedLines(marked),
    `The screenshots you published for ${checkId} no longer count. Fix the screens, then publish new screenshots with publish_artifact and checkId "${checkId}". Paws asks for another visual review.`,
  ].join("\n");
}

export function visualReviewStaleHandoff(checkId: string): string {
  return [
    "Handoff from the previous session.",
    `Files under the paths of check ${checkId} changed after its visual review was accepted, so that review no longer counts.`,
    `Publish new screenshots of the changed screens with publish_artifact and checkId "${checkId}". Paws asks for another visual review.`,
  ].join("\n");
}

export function visualReviewCarriedNote(approvedAt: number, now: number): string {
  return `Visual review carried over: unchanged since your approval at ${approvalTime(approvedAt, now)}.`;
}

export function approvalTime(at: number, now: number): string {
  const iso = new Date(at).toISOString();
  const time = `${iso.slice(11, 16)} UTC`;
  return iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10)
    ? time
    : `${iso.slice(0, 10)} ${time}`;
}

function mapVisualReview(row: VisualReviewRow): StoredVisualReview {
  return {
    questionId: row.question_id,
    itemId: row.item_id,
    checkId: row.check_id,
    evidenceIds: JSON.parse(row.evidence_ids) as string[],
    createdAt: row.created_at,
    kind: row.kind,
    outcome: row.outcome,
    answeredBy: row.answered_by,
    answeredAt: row.answered_at,
    feedback: row.feedback,
    headCommit: row.head_commit,
    carried: row.carried ? (JSON.parse(row.carried) as VisualReviewCarry[]) : [],
    approval: row.approval ? (JSON.parse(row.approval) as RecordedApproval) : null,
  };
}
