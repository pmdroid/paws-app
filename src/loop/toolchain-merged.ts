import { isAt } from "../core";
import type { CodeHostDelivery } from "../plugins";
import {
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  listOpenQuestionsSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { journal } from "../journal";
import { answerSteps } from "../questions";
import { parseToolchainQuestion } from "../runner-protocol";
import { questionEffects } from "./question-effects";
import { TOOLCHAIN_BRANCH } from "./toolchain-pull";

export const TOOLCHAIN_MERGED_REASON = "toolchain_merged";

type ToolchainMerge = { owner: string; repo: string; mergedAt: number | null };

export function toolchainMerge({ repository, detail }: CodeHostDelivery): ToolchainMerge | null {
  if (
    detail.kind !== "change" ||
    detail.action !== "merged" ||
    !repository ||
    detail.branch !== TOOLCHAIN_BRANCH ||
    detail.headRepository !== repository ||
    detail.base !== (detail.defaultBranch ?? "main") ||
    detail.baseRepository !== repository
  )
    return null;
  const [owner, repo] = repository.split("/");
  return owner && repo ? { owner, repo, mergedAt: detail.mergedAt } : null;
}

export function* resumeToolchainWaitsSteps(
  q: Q,
  store: Db,
  merge: ToolchainMerge,
  deliveryId: string,
  now: number,
): Steps<string[]> {
  const before = merge.mergedAt ?? now;
  const effects = questionEffects(store, { now });
  const resumed: string[] = [];
  for (const open of yield* listOpenQuestionsSteps(q)) {
    if (open.createdAt >= before || parseToolchainQuestion(open.body) === null) continue;
    if (!isAt(yield* getWorkItemSteps(q, open.itemId), "answer")) continue;
    const repository = yield* getWorkItemRepositorySteps(q, open.itemId);
    if (repository?.owner !== merge.owner || repository.repo !== merge.repo) continue;
    const answered = yield* answerSteps(
      q,
      {
        sessionId: open.sessionId,
        questionId: open.id,
        deliveryId: `${TOOLCHAIN_MERGED_REASON}:${deliveryId}`,
        body: "retry",
        answeredBy: "Paws",
        now,
      },
      effects,
    );
    if (answered.status === "answered" && answered.question.id === open.id)
      resumed.push(open.itemId);
  }
  if (resumed.length > 0)
    journal(
      `${TOOLCHAIN_BRANCH} merged in ${merge.owner}/${merge.repo}: answered retry reason=${TOOLCHAIN_MERGED_REASON} items=${resumed.join(",")}`,
    );
  return resumed;
}
