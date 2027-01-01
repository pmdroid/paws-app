import { RETRY_NEW_VM } from "../core";
import {
  getWorkItemSteps,
  hasLiveIssueVm,
  latestItemIssueVmSteps,
  parkLeasedJobSteps,
  type Job,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import {
  issueVmWaitLine,
  machineWaitLine,
  workMachineSteps,
  type WorkMachine,
} from "../executions";
import { cancelQuestionSteps, findOpenQuestionSteps } from "../questions";
import { questionSession } from "./item-reads";
import { verifyAgainSteps } from "./question-effects";
import { postNoteSteps } from "./visual-review";
import { vmRetryWarning } from "./vm-retry";

const KEEP_WAITING = "Keep waiting";
const QUESTION = "runner-wait";
const LOOK_AGAIN_MS = 5 * 60_000;

function nameOf(machine: WorkMachine | null) {
  if (machine?.issueVm) return "The issue VM's runner";
  return machine && !machine.revoked && machine.status !== "revoked"
    ? `Runner ${machine.name}`
    : "The removed runner";
}

export function* runnerWaitQuestionSteps(q: Q, itemId: string, minutes: number, now: number) {
  const item = yield* getWorkItemSteps(q, itemId);
  const machine = yield* workMachineSteps(q, itemId);
  const vm = yield* latestItemIssueVmSteps(q, itemId);
  const notReady = vm !== null && (!hasLiveIssueVm(vm) || issueVmWaitLine(vm) !== null);
  const why = notReady
    ? `The issue VM has not been ready for ${minutes} minutes`
    : machine && machineWaitLine(machine, now) === null
      ? `No runner had room for ${minutes} minutes`
      : `${nameOf(machine)} has been unavailable for ${minutes} minutes`;
  const body = `${why}, so Closeout for ${item?.key} has not started.`;
  // Why: A VM that is being made, replaced or deleted is no use to replace once more.
  const canRetry = machine?.issueVm && ["awake", "asleep", "unknown"].includes(vm?.state ?? "");
  return {
    version: item?.version,
    body: canRetry
      ? `${body} Retry in a new VM, or keep waiting? ${vmRetryWarning(item?.checkpoint?.wipCommit)}`
      : `${body} Keep waiting?`,
    options: canRetry ? [RETRY_NEW_VM, KEEP_WAITING] : [KEEP_WAITING],
  };
}

function* openQuestionSteps(q: Q, item: WorkItemRecord) {
  const question = yield* findOpenQuestionSteps(q, questionSession(item));
  return question?.itemId === item.id && question.reason === QUESTION ? question : null;
}

/* Why: The parked job of Closeout knows what it began with, so it stays until the question is answered. */
export function* keepForRunnerAnswerSteps(q: Q, job: Job, now: number): Steps<boolean> {
  const { itemId, waitsFor } = job.payload as { itemId: string; waitsFor?: string[] };
  const item = waitsFor ? yield* getWorkItemSteps(q, itemId, true) : null;
  if (item?.state !== "awaiting_input" || item.cancelRequested) return false;
  if (!(yield* openQuestionSteps(q, item))) return false;
  const { payload, attempts } = job;
  const runAt = now + LOOK_AGAIN_MS;
  return yield* parkLeasedJobSteps(q, job, { runAt, payload, attempts: attempts - 1, now });
}

/* Invariant: Tells the session once that the machine of the work can't take a command. As soon as a command is sent, the
 * question about it is over and Closeout goes on.
 */
export function* closeoutRunnerWaitSteps(
  q: Q,
  itemId: string,
  line: string | null,
  now: number,
): Steps<void> {
  const item = yield* getWorkItemSteps(q, itemId, true);
  if (!item || item.cancelRequested) return;
  if (line !== null) {
    if (item.state !== "verifying" && item.state !== "merge_queue") return;
    if (line !== machineWaitLine(yield* workMachineSteps(q, itemId), now)) return;
    const key = `${item.currentRunId}:closeout-runner-wait:${item.checkpoint?.wipCommit}:${line}`;
    yield* postNoteSteps(q, questionSession(item), item, line, key, now);
    return;
  }
  const question = yield* openQuestionSteps(q, item);
  if (!question) return;
  yield* cancelQuestionSteps(q, question.id, now);
  yield* verifyAgainSteps(q, question, { now, key: QUESTION });
}
