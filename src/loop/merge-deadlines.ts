import { isAt, repositoryIdOf, WAIT_QUESTION, WAIT_REASONS } from "../core";
import {
  type Q,
  type WorkItemRecord,
  type WaitRecord,
  getItemPullRequestSteps,
  getWorkItemRepositorySteps,
  leaveMergeQueueSteps,
  wakeMergesBehindSteps,
  openQuestionRowSteps,
  sharedWaitQuestionSteps,
  updateWaitSteps,
} from "../db";
import { askMergeHelpSteps, MERGE_REVIEW_REASON, reviewWords } from "../merge";
import { mergeBlockersSteps } from "../intake";
import { askSteps } from "./operations";

export const mergeWaitActions = { blockers: mergeBlockersSteps, deadline: askMergeDeadlineSteps };

export function* askMergeDeadlineSteps(q: Q, item: WorkItemRecord, wait: WaitRecord, now: number) {
  if (
    wait.questionId ||
    wait.atDeadline !== "ask" ||
    wait.deadlineAt === null ||
    wait.deadlineAt > now ||
    !isAt(item, "delivery")
  )
    return;
  const rule = WAIT_REASONS[wait.reason];
  if (rule.shared) {
    const shared = yield* sharedWaitQuestionSteps(q, wait);
    if (shared) {
      yield* updateWaitSteps(q, wait, { questionId: shared });
      return;
    }
  }
  if (yield* openQuestionRowSteps(q, item.sessionId)) return;
  const pull = yield* getItemPullRequestSteps(q, item.id);
  const bound = yield* getWorkItemRepositorySteps(q, item.id);
  const link = pull?.pullUrl ?? (pull ? "Pull request #" + pull.pullNumber : item.key);
  const native = wait.reason === "github_review";
  const message =
    wait.reason === "merge_outcome"
      ? "The merge may have gone through. Paws will keep checking GitHub before trying again."
      : reviewWords(
          wait,
          pull && bound ? { number: pull.pullNumber, repository: repositoryIdOf(bound) } : null,
        );
  const scope = rule.shared
    ? " Your answer applies to your work waiting for this reason in this repository."
    : "";
  const body = native
    ? (wait.detail.link ?? link) +
      " has waited 24 hours for a review before it can join the GitHub merge queue. " +
      (wait.detail.said ?? message) +
      " Paws keeps checking. Reply with guidance to send the task back to its agent, or stop the task."
    : (message.includes(link) ? "" : link + "\n\n") + message + scope + " What should Paws do?";
  const asked = yield* askMergeHelpSteps(q, {
    itemId: item.id,
    session: (current) => current.sessionId,
    keepState: true,
    body,
    now,
    reason: native ? MERGE_REVIEW_REASON : WAIT_QUESTION + wait.reason,
    options: native
      ? undefined
      : wait.reason === "stopped_dependency"
        ? ["Keep waiting", "Merge without it", "Stop"]
        : rule.answers,
    ask: function* (tx, owner, ...args) {
      const result = yield* askSteps(tx, owner, ...args);
      yield* updateWaitSteps(tx, wait, { questionId: result.question.id });
      return result;
    },
  });
  if (asked && (wait.reason === "review_unreadable" || wait.reason === "merge_outcome")) {
    yield* leaveMergeQueueSteps(q, item.id);
    yield* wakeMergesBehindSteps(q, now);
  }
}
