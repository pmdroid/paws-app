import type { SubIssueDraft } from "../core";
import { dashboardIssuePath } from "../dashboard-links";
import { enqueueOutboxOnceSteps, recordSessionActivitySteps } from "../db";
import type { Q, Steps, WorkItemRecord } from "../db";
import { saveFollowUpsSteps, type SaveFollowUpsResult } from "../follow-ups";
import { journal } from "../journal";

export function followUpSummary(saved: SaveFollowUpsResult, drafts: readonly SubIssueDraft[]) {
  if (!saved.ok)
    return [
      saved.refusal.message,
      ...drafts.map((d) => `- ${d.title}\n${d.description}\n${d.acceptanceCriteria.join("\n")}`),
    ].join("\n");
  return saved.items
    .map((step) => `- [${step.identifier}](<${dashboardIssuePath(step.identifier)}>) ${step.title}`)
    .join("\n");
}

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
    const body = "Left for later\n" + followUpSummary(saved, drafts);
    const sourceKey = `reply:remaining:${item.id}`;
    if (item.sessionKey)
      yield* enqueueOutboxOnceSteps(q, {
        target: "linear",
        op: "activity",
        orderingKey: item.sessionKey,
        idempotencyKey: sourceKey,
        payload: {
          sessionId: item.sessionKey,
          itemId: item.id,
          kind: "response",
          body,
        },
        now: now(),
      });
    else
      yield* recordSessionActivitySteps(q, {
        sessionId: item.sessionId,
        itemId: item.id,
        kind: "response",
        sourceKey,
        body,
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
