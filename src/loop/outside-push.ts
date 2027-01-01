import type { CodeHostDelivery } from "../plugins";
import {
  enqueueOutboxOnceSteps,
  getItemCandidateSteps,
  getLinkAskSteps,
  getWorkItemSteps,
  openQuestionRowSteps,
  recordItemCandidateSteps,
  type WorkItemRecord,
  linearOutboxRecordedSteps,
  type Q,
  type Steps,
} from "../db";
import { closeMovedLinkAskSteps } from "./link-ask";
import { reverifyRiskSteps } from "./risk-approval";
import { itemForBranchSteps } from "./pull-reviews";
import { questionSession } from "./item-reads";

export type OutsidePush = {
  itemId: string;
  branch: string;
  sender: string;
  running: boolean;
  jobReady: boolean;
};

export type OutsidePushDelivery = {
  owner: string;
  repo: string;
  branch: string;
  head: string;
  sender: string;
  bot: boolean;
};

export function outsidePushDelivery({
  repository,
  detail,
}: CodeHostDelivery): OutsidePushDelivery | null {
  if (
    detail.kind !== "change" ||
    detail.action !== "updated" ||
    !repository ||
    !detail.branch ||
    !detail.head ||
    !detail.actor.login ||
    detail.headRepositoryId === null ||
    detail.headRepositoryId !== detail.repositoryId
  )
    return null;
  const [owner, repo] = repository.split("/");
  if (!owner || !repo) return null;
  return {
    owner,
    repo,
    branch: detail.branch,
    head: detail.head,
    sender: detail.actor.login,
    bot: detail.actor.bot,
  };
}

export function outsidePushFollowUp(push: OutsidePush): string {
  return `${push.sender} pushed commits to ${push.branch} while you work. Before you commit again, run git pull --rebase origin ${push.branch} and keep their changes.`;
}

function* recheckMovedApprovalSteps(
  q: Q,
  item: WorkItemRecord,
  delivery: OutsidePushDelivery,
  now: number,
) {
  if (
    item.state !== "awaiting_input" ||
    item.cancelRequested ||
    !/^[a-f0-9]{40}$/i.test(delivery.head)
  )
    return false;
  const question = yield* openQuestionRowSteps(q, item.sessionId);
  if (!question || question.itemId !== item.id || question.kind !== "link") return false;
  const ask = yield* getLinkAskSteps(q, question.id);
  if (!ask || ask.kind !== "risk" || ask.headCommit === delivery.head) return false;
  if (!(yield* closeMovedLinkAskSteps(q, item, ask, delivery.head, now))) return false;
  yield* recordItemCandidateSteps(
    q,
    { itemId: item.id, sha: delivery.head, branch: delivery.branch, recordedAt: now },
    { start: false },
  );
  return (yield* reverifyRiskSteps(q, ask, item, now, delivery.head)).jobReady;
}

export function* outsidePushSteps(
  q: Q,
  delivery: OutsidePushDelivery,
  appLogin: string | null,
  now: number,
): Steps<OutsidePush | null> {
  if (delivery.bot && appLogin !== null && delivery.sender.toLowerCase() === appLogin.toLowerCase())
    return null;
  const match = yield* itemForBranchSteps(q, delivery.owner, delivery.repo, delivery.branch);
  const item = match && (yield* getWorkItemSteps(q, match.id, true));
  const sessionId = item && questionSession(item);
  if (!item || !sessionId) return null;
  if (yield* recheckMovedApprovalSteps(q, item, delivery, now))
    return {
      itemId: item.id,
      branch: delivery.branch,
      sender: delivery.sender,
      running: false,
      jobReady: true,
    };
  const candidate = yield* getItemCandidateSteps(q, item.id);
  if (!candidate || candidate.sha === delivery.head) return null;
  const key = `outside-push:${item.id}:${delivery.head}`;
  if (yield* linearOutboxRecordedSteps(q, key)) return null;
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "activity",
    orderingKey: sessionId,
    idempotencyKey: key,
    payload: {
      sessionId,
      itemId: item.id,
      kind: "thought",
      body: `${delivery.sender} pushed to ${delivery.branch}; Paws keeps these commits.`,
      id: crypto.randomUUID(),
    },
    now,
  });
  return {
    itemId: item.id,
    branch: delivery.branch,
    sender: delivery.sender,
    running: item.state === "running",
    jobReady: false,
  };
}
