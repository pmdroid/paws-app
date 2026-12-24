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
  const verdict = await withStageContext<"runReviewer">(
    definition,
    /* Why: The reviewer stops its own turn when the operation is aborted, and Closeout reads its error. A signal here would replace that error. */
    { signal: new AbortController().signal },
    {
      async runReviewer() {
        if (review) throw new Error("The review stage already ran its reviewer");
        review = await reviewer.review(request);
        return { findings: structuredClone(review.findings) };
      },
    },
    (context) => stage.run({ base: request.base, head: request.head }, context),
  );
  if (!review) throw new Error("The review stage returned without a review");
  if (verdict.kind === "send_back") return { ...review, findings: [...verdict.findings] };
  if (verdict.kind === "pass" && review.findings.length === 0) return review;
  throw new Error(`The review stage returned ${verdict.kind} for a finished review`);
}
