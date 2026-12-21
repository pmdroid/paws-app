import type { SubIssueDraft } from "../core";
import type { Q, Steps, WorkItemRecord } from "../db";
import { saveFollowUpsSteps } from "../follow-ups";
import { journal } from "../journal";

/**
 * Work with no Linear issue keeps the parts its merged pull request left for later as follow-up
 * work in Paws: each part becomes a proposed work item linked to the merged item, waiting for a
 * person to start or dismiss it. The item's key saves nothing twice when the merge step runs
 * again, and nothing starts by itself.
 */
export function keepLeftForLaterSteps(now: () => number) {
  return function* (q: Q, item: WorkItemRecord, drafts: SubIssueDraft[]): Steps<void> {
    const saved = yield* saveFollowUpsSteps(q, {
      originItemId: item.id,
      kind: "left_for_later",
      key: `left-for-later:${item.id}`,
      drafts,
      runId: item.currentRunId,
      now: now(),
    });
    if (saved.ok)
      journal(
        `item ${item.key} kept ${saved.items.length} parts left for later as follow-up work: ${saved.items.map((part) => part.identifier).join(", ")}`,
      );
    else
      journal(
        `item ${item.key} merged with ${drafts.length} parts left for later that Paws could not keep: ${saved.refusal.message}`,
      );
  };
}
