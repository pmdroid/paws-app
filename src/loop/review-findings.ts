import { bugClass, reviewRecordsAt } from "../closeout";
import { findingPlace, repositoryIdOf } from "../core";
import {
  acceptedCloseoutReviewsSteps,
  getWorkItemRepositorySteps,
  recordReviewFindingsSteps,
  type AcceptedCloseoutReviews,
  type Db,
  type ReviewFindingReport,
} from "../db";
import { acceptedReviewRecords, nonBlockingFindings, type ReviewRecord } from "./open-findings";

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
