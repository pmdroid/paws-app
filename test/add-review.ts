import { prepareReview, type PrepareReviewInput, type Reviewer } from "../src/closeout-spec";

export async function addReview(input: PrepareReviewInput & { reviewer: Reviewer }) {
  const prepared = await prepareReview(input);
  if (!prepared.ok) return prepared;
  return prepared.record(await input.reviewer.review(prepared.request));
}
