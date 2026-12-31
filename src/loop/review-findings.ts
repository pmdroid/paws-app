import { reviewRecordsAt } from "../closeout";
import type { OwnEvent } from "../extensions";
import type { ReviewNote } from "../plugins";
import { reviewFindingKey, storable } from "../core";
import { acceptedCloseoutReviewsSteps, type Db } from "../db";
import { acceptedReviewRecords, nonBlockingFindings, sorted } from "./open-findings";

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
