import type { StageNeed } from "./stage-api";

/* Invariant: What Paws can give a check plugin. One that needs more is refused, because it could never finish. */
const GIVEN: ReadonlySet<StageNeed> = new Set([
  "storeEvidence",
  "reportProgress",
  "compareScreenshots",
  "readAgentEvidence",
  "readChanges",
  "readReviews",
]);

export function missingStageNeeds(needs: readonly string[]): string[] {
  return needs.filter((need) => !GIVEN.has(need as StageNeed));
}
