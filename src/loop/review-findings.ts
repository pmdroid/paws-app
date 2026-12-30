import { bugClass, reviewRecordsAt } from "../closeout";
import type { OwnEvent } from "../extensions";
import type { ReviewNote } from "../plugins";
import { findingPlace, repositoryIdOf, reviewFindingKey, storable } from "../core";
import {
  acceptedCloseoutReviewsSteps,
  getWorkItemRepositorySteps,
  recordReviewFindingsSteps,
  type AcceptedCloseoutReviews,
  type Db,
  type ReviewFindingReport,
} from "../db";
import {
  acceptedReviewRecords,
  nonBlockingFindings,
  sorted,
  type ReviewRecord,
} from "./open-findings";

export async function recordAcceptedFindings(
  store: Db,
  input: {
    itemId: string;
    head: string;
    pawsRoot: string;
    now: number;
    changedPaths?: readonly string[];
  },
): Promise<{ recorded: number; gone: number }> {
  const [repository, accepted] = await store.run(function* (q) {
    const binding = yield* getWorkItemRepositorySteps(q, input.itemId);
    return [binding, yield* acceptedCloseoutReviewsSteps(q, input.itemId, input.head)] as const;
  });
  if (repository === null || accepted === null || accepted.reviews.length === 0)
    return { recorded: 0, gone: 0 };
  const records = await reviewRecordsAt(accepted.taskId, accepted.head, input.pawsRoot);
  return recordRun(store, {
    itemId: input.itemId,
    repository: repositoryIdOf(repository),
    head: accepted.head,
    seenAt: input.now,
    reviews: accepted.reviews,
    records,
    changedPaths: input.changedPaths ?? [],
  });
}

async function recordRun(
  store: Db,
  input: {
    itemId: string;
    repository: string;
    head: string;
    seenAt: number;
    reviews: AcceptedCloseoutReviews["reviews"];
    records: readonly ReviewRecord[];
    changedPaths: readonly string[];
  },
): Promise<{ recorded: number; gone: number }> {
  const findings: ReviewFindingReport[] = nonBlockingFindings(input.reviews, input.records).map(
    (finding) => ({
      review: finding.reviewId,
      severity: finding.severity,
      location: finding.location,
      text: finding.explanation,
      bugClass: bugClass(finding.explanation),
      why: finding.why,
    }),
  );
  const reviewed = acceptedReviewRecords(input.reviews, input.records).map(
    ({ review, record }) => ({
      review: review.id,
      paths: [
        ...input.changedPaths,
        ...record.findings.map((finding) => findingPlace(finding.location).path),
      ],
    }),
  );
  return store.transaction((q) =>
    recordReviewFindingsSteps(q, {
      itemId: input.itemId,
      repository: input.repository,
      head: input.head,
      seenAt: input.seenAt,
      findings,
      reviewed,
    }),
  );
}

const MAX_EVENT_FINDINGS = 200;
const MAX_EVENT_BYTES = 256 * 1024;

export async function acceptedReviewEvent(
  store: Db,
  input: { itemId: string; head: string; now: number; repository: string; pawsRoot: string },
): Promise<OwnEvent<"review.completed"> | null> {
  const { itemId, head, repository } = input;
  const accepted = await store.run((q) => acceptedCloseoutReviewsSteps(q, itemId, head));
  if (!accepted || accepted.head !== head || !accepted.reviews.length) return null;
  const { reviews } = accepted;
  const records = await reviewRecordsAt(accepted.taskId, head, input.pawsRoot);
  const found = sorted(nonBlockingFindings(reviews, records));
  const findings: ReviewNote[] = [];
  let bytes = 0;
  for (const { reviewId, severity, location, explanation, why } of found) {
    const note: ReviewNote = {
      key: Bun.SHA256.hash(reviewFindingKey({ repository, location, text: explanation }), "hex"),
      review: reviewId,
      severity,
      location: storable(location, 500),
      explanation: storable(explanation, 1000),
      reason: why,
    };
    bytes += Buffer.byteLength(JSON.stringify(note)) + 1;
    if (findings.length >= MAX_EVENT_FINDINGS || bytes > MAX_EVENT_BYTES) break;
    findings.push(note);
  }
  // Security: A review without its record may have had findings, so nobody may read the event as a clean review.
  const complete =
    findings.length === found.length &&
    acceptedReviewRecords(reviews, records).length === reviews.length;
  return {
    name: "review.completed",
    // Invariant: Accepting the same reviews of the same commit again is the same event.
    id: Bun.SHA256.hash(
      JSON.stringify([itemId, head, reviews.map(({ id, attempt }) => [id, attempt])]),
      "hex",
    ),
    at: input.now,
    data: { itemId, repository, head, findings, ...(complete ? {} : { truncated: true }) },
  };
}
