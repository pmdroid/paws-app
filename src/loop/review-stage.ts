import { isDeepStrictEqual } from "node:util";
import type { CodexReviewer, ReviewRequest, ReviewResult } from "../closeout";
import { createPluginRegistry, reviewStage, type StageNeed, type StagePlugin } from "../plugins";
import { withStageContext } from "./stage-context";

const definition = createPluginRegistry([
  { definition: reviewStage.definition, config: {} },
]).resolveInstalled("stage", "review")!;

export const isIndependentOfImplementer = (stage: Pick<StagePlugin<StageNeed>, "independentOf">) =>
  stage.independentOf?.includes("implementer") === true;

/* Invariant: One reviewer turn. Retries, rounds, bypasses, the failing severity and the question when rounds run out stay in Closeout and the loop. */
export async function runReviewStage(
  request: ReviewRequest,
  reviewer: CodexReviewer,
  stage: Pick<typeof reviewStage, "run"> = reviewStage,
): Promise<ReviewResult> {
  let review: ReviewResult | undefined;
  let started = false;
  const verdict = await withStageContext<"runReviewer">(
    definition,
    /* Why: The reviewer stops its own turn when the operation is aborted, and Closeout reads its error. A signal here would replace that error. */
    { signal: new AbortController().signal },
    {
      async runReviewer() {
        if (started) throw new Error("The review stage already ran its reviewer");
        started = true;
        review = await reviewer.review(request);
        return { findings: structuredClone(review.findings) };
      },
    },
    (context) => stage.run({ base: request.base, head: request.head }, context),
  );
  if (!review) throw new Error("The review stage returned without a review");
  const returned =
    verdict.kind === "send_back" ? verdict.findings : verdict.kind === "pass" ? [] : undefined;
  if (!returned) throw new Error(`The review stage returned ${verdict.kind} for a finished review`);
  if (!isDeepStrictEqual(returned, review.findings))
    throw new Error("The review stage changed the reviewer's findings");
  return review;
}
