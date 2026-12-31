import {
  EXECUTION_EVENT_QUEUE,
  runExecutionSteps,
  storedRunnerAnswerSteps,
  storedRunnerEventSteps,
  runnerWorkAssignmentSteps,
  workExecutionSteps,
  type Db,
  type ExecutionEvent,
  type JobLoop,
  type WorkExecution,
} from "../db";
import { HOST_TOOL_LIMITS, type RunnerEvent } from "../runner-protocol";
import type { RunnerResults } from "../runner-results";
import { RunnerWorkFencedError, type RunnerWork } from "../runner-work";

type ToolAnswer = { text: string; isError?: boolean };
export type EventSource = Pick<WorkExecution, "itemId" | "purpose"> & ExecutionEvent;

export type RunnerEventHandlers = {
  /* Invariant: Can come twice for one call when a control plane dies in the middle. */
  tool(
    from: EventSource,
    call: Extract<RunnerEvent, { type: "tool" }>,
    signal: AbortSignal,
  ): Promise<ToolAnswer>;
  progress(from: EventSource, text: string): Promise<void>;
};

const SERIALIZED_LIMIT = 65_000;

/* Why: A command waits for the answer to some of its events, and any control plane can give it. The end of the command
 * makes the job void.
 */
export function registerExecutionEvents(
  store: Db,
  jobs: Pick<JobLoop, "register">,
  services: () => Promise<{
    work: Pick<RunnerWork, "openEventSteps">;
    results: Pick<RunnerResults, "answer">;
    handlers: RunnerEventHandlers;
  }>,
): void {
  jobs.register(EXECUTION_EVENT_QUEUE, async (job, { signal }) => {
    const at = job.payload as ExecutionEvent;
    const { work, results, handlers } = await services();
    const asked = await store.run(function* (q) {
      const assigned = yield* runnerWorkAssignmentSteps(q, at.runId);
      const execution = yield* runExecutionSteps(q, at.runId);
      const row = yield* storedRunnerEventSteps(q, at, at.sequence);
      if (!row || !execution || !assigned || assigned.endedAt !== null) return null;
      if ((yield* storedRunnerAnswerSteps(q, at, at.sequence)) !== null) return null;
      const { itemId, purpose } = (yield* workExecutionSteps(q, execution))!;
      return { from: { ...at, itemId, purpose }, event: yield* work.openEventSteps(q, row) };
    });
    if (asked?.event.type === "progress") return handlers.progress(asked.from, asked.event.text);
    if (asked?.event.type !== "tool") return;
    const { text, isError } = await handlers.tool(asked.from, asked.event, signal);
    signal.throwIfAborted();
    const answer = JSON.stringify({
      text: toolAnswerText(text),
      ...(isError ? { isError: true } : {}),
    });
    await results.answer({ ...at, answer }).catch((error: unknown) => {
      if (!(error instanceof RunnerWorkFencedError)) throw error;
    });
  });
}

export function toolAnswerText(text: string): string {
  let bytes = 0;
  let serialized = 0;
  let end = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    serialized += JSON.stringify(character).length - 2;
    if (bytes > HOST_TOOL_LIMITS.answerBytes || serialized > SERIALIZED_LIMIT) break;
    end += character.length;
  }
  return end === text.length ? text : text.slice(0, end);
}
