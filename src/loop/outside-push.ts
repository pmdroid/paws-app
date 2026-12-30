import {
  enqueueOutboxOnceSteps,
  getItemCandidateSteps,
  getLinkAskSteps,
  getWorkItemSteps,
  openQuestionRowSteps,
  recordItemCandidateSteps,
  type WorkItemRecord,
  linearOutboxKeyedSteps,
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

export function outsidePushDelivery(event: string, body: unknown): OutsidePushDelivery | null {
  const payload = record(body);
  if (event !== "pull_request" || payload.action !== "synchronize") return null;
  const repository = record(payload.repository);
  const owner = record(repository.owner).login;
  const repo = repository.name;
  const head = record(record(payload.pull_request).head);
  const headRepository = record(head.repo);
  const sender = record(payload.sender);
  if (
    typeof owner !== "string" ||
    typeof repo !== "string" ||
    typeof head.ref !== "string" ||
    typeof head.sha !== "string" ||
    typeof sender.login !== "string" ||
    typeof headRepository.id !== "number" ||
    headRepository.id !== repository.id
  )
    return null;
  return {
    owner,
    repo,
    branch: head.ref,
    head: head.sha,
    sender: sender.login,
    bot: sender.type === "Bot",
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
  if (yield* linearOutboxKeyedSteps(q, key)) return null;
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

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
