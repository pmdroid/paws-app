import type { Q, Steps } from "./db";
import { enqueueJobOnceSteps } from "./jobs";
import { runExecutionSteps } from "./runner-executions";

export const EXECUTION_EVENT_QUEUE = "execution.event";

export type ExecutionEvent = { runId: string; generation: number; sequence: number };

/* Why: No control plane reads along with the command of an execution. So an event that somebody has to do something
 * about gets a job, in the transaction that saves the event.
 */
export function* queueExecutionEventSteps(
  q: Q,
  event: ExecutionEvent,
  now: number,
): Steps<boolean> {
  if (!(yield* runExecutionSteps(q, event.runId))) return false;
  yield* enqueueJobOnceSteps(q, {
    queue: EXECUTION_EVENT_QUEUE,
    jobKey: `event:${event.runId}:${event.generation}:${event.sequence}`,
    payload: event,
    now,
  });
  return true;
}
