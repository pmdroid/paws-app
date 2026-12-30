import {
  OUT_OF_MEMORY_REASON,
  OUT_OF_MEMORY_RETRY,
  OUT_OF_MEMORY_STOP,
  RETRY_NEW_VM,
  RUNNER_OVERLOADED_REASON,
} from "../core";
import { getWorkItemSteps, latestItemIssueVmSteps, type Q, type WorkItemRecord } from "../db";
import { requestIssueVmReplacementSteps } from "../issue-vm";
import type { StoredQuestion } from "../questions";

export function vmRetryWarning(saved: string | null | undefined) {
  return saved
    ? `Paws will resume from checkpoint ${saved.slice(0, 8)}. Later changes may be lost.`
    : "Paws has no checkpoint from this VM. Replacing it may lose unsaved changes.";
}

export function* vmRetryQuestionSteps(q: Q, itemId: string) {
  const vm = yield* latestItemIssueVmSteps(q, itemId);
  if (!vm || vm.deletedAt !== null)
    return { body: "Retry here, or stop?", options: [OUT_OF_MEMORY_RETRY, OUT_OF_MEMORY_STOP] };
  const size = vm.provisionedSize ?? vm.spec;
  const used = size ? ` This VM used ${size.vcpus} vCPU and ${size.memoryGb} GB of memory.` : "";
  const warning = vmRetryWarning((yield* getWorkItemSteps(q, itemId))?.checkpoint?.wipCommit);
  return {
    body: `Retry here, retry in a new VM, or stop?${used} A new VM uses the current repository or host settings. You can set a larger size first. ${warning}`,
    options: [OUT_OF_MEMORY_RETRY, RETRY_NEW_VM, OUT_OF_MEMORY_STOP],
  };
}

export function* applyVmRetrySteps(
  q: Q,
  question: StoredQuestion,
  item: WorkItemRecord,
  now: number,
) {
  const answer = question.answer?.trim();
  if (
    question.kind !== "runner-wait" ||
    ![OUT_OF_MEMORY_REASON, RUNNER_OVERLOADED_REASON, "runner-wait"].includes(question.reason) ||
    !question.runId ||
    question.runId !== item.currentRunId ||
    (answer !== RETRY_NEW_VM && answer !== "Retry on another runner") ||
    !question.options.includes(answer)
  )
    return;
  yield* requestIssueVmReplacementSteps(q, item.id, question.runId, question.createdAt, now);
}
