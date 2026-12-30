import { dashboardIssuePath } from "../dashboard-links";
import {
  activeQuestionsWithPrefixSteps,
  applyWorkCommandSteps,
  getWorkItemSteps,
  recordSessionActivitySteps,
  releaseDependencySteps,
  type Db,
  type Q,
  type WorkItemRecord,
} from "../db";
import { blockerIdentity, stoppedBlockersSteps } from "../intake";
import { cancelItemQuestionsSteps, type StoredQuestion } from "../questions";
import { askSteps, restartSteps } from "./operations";

const PREFIX = "stopped-blockers:";
const START = "Start anyway";
const CANCEL = "Cancel this work";

function* stillStopped(q: Q, itemId: string, reason: string) {
  const shown = new Set<string>(JSON.parse(reason.slice(PREFIX.length)));
  return yield* shownBlockersSteps(q, itemId, shown);
}
export function* shownBlockersSteps(q: Q, itemId: string, shown: Set<string>) {
  return (yield* stoppedBlockersSteps(q, itemId)).filter((b) => shown.has(blockerIdentity(b)));
}

export function* askStoppedBlockersSteps(
  q: Q,
  item: WorkItemRecord,
  now: number,
  origin?: string | null,
) {
  const blockers = yield* stoppedBlockersSteps(q, item.id);
  if (!blockers.length) return;
  const lines = blockers.map(
    ({ key, state }) =>
      `[${key}](${origin?.replace(/\/+$/, "") ?? ""}${dashboardIssuePath(key)}) (${state})`,
  );
  yield* askSteps(
    q,
    { itemId: item.id, runId: item.currentRunId, sessionId: item.sessionId, version: item.version },
    "clarification",
    `${item.key} is waiting for ${lines.join(", ")}. Start anyway releases only these blockers. What should Paws do?`,
    {
      reason: PREFIX + JSON.stringify(blockers.map(blockerIdentity)),
      options: [START, CANCEL],
      now,
    },
  );
}

export async function reconcileStoppedBlockers(store: Db, now: number) {
  const questions = await store.run((q) => activeQuestionsWithPrefixSteps(q, PREFIX));
  for (const { id } of questions)
    await store.transaction(function* (q) {
      const [question] = yield* activeQuestionsWithPrefixSteps(q, PREFIX, id);
      if (!question?.reason) return;
      const item = yield* getWorkItemSteps(q, question.itemId, true);
      if (!item || item.state !== "awaiting_input" || item.cancelRequested) return;
      if ((yield* stillStopped(q, item.id, question.reason)).length) return;
      yield* cancelItemQuestionsSteps(q, item.id, now, { questionId: id });
      const body =
        "The previous blocker question no longer applies. Paws will check the remaining dependencies.";
      yield* recordSessionActivitySteps(q, {
        itemId: item.id,
        sessionId: item.sessionId,
        kind: "response",
        body,
        sourceKey: "blockers-resolved:" + id,
        now,
      });
      yield* restartSteps(q, item, {
        now,
        reason: "answer",
        body,
        jobKey: "blockers-resolved:" + id,
      });
    });
}

export function* answerStoppedBlockersSteps(
  q: Q,
  question: StoredQuestion,
  now: number,
  self: string | undefined,
) {
  if (!question.reason.startsWith(PREFIX)) return false;
  const item = yield* getWorkItemSteps(q, question.itemId, true);
  if (!item || item.state !== "awaiting_input" || item.cancelRequested) return true;
  const answer = question.answer?.trim().toLowerCase();
  if (answer === CANCEL.toLowerCase()) {
    yield* applyWorkCommandSteps(
      q,
      {
        type: "cancel",
        itemId: item.id,
        source: item.issue?.provider ?? "dashboard",
        requestedAt: now,
      },
      now,
      undefined,
      {},
      self,
    );
    return true;
  }
  const blockers = yield* stillStopped(q, item.id, question.reason);
  if (answer !== START.toLowerCase() && blockers.length) {
    yield* askSteps(
      q,
      {
        itemId: item.id,
        runId: item.currentRunId,
        sessionId: item.sessionId,
        version: item.version,
        workspace: true,
      },
      "clarification",
      question.body,
      { reason: question.reason, options: [START, CANCEL], now },
    );
    return true;
  }
  for (const { node } of blockers) yield* releaseDependencySteps(q, item.id, node, now);
  yield* restartSteps(q, item, {
    reason: "answer",
    now,
    body: "Check the remaining dependencies.",
    jobKey: "blockers:" + question.id,
  });
  return true;
}
