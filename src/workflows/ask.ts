import {
  cancelExecutionSteps,
  retryExecutionSteps,
  startExecutionSteps,
  type NewExecution,
  type Q,
  type Steps,
} from "../db";
import type { Run } from "./runner";

/* Invariant: The only way from a step of a run to an execution. A step that has one already gets the next number. One that
 * still runs began with what the step took before, such as an older commit, so its answer doesn't count any more.
 */
export function* askStepSteps(
  q: Q,
  run: Run,
  id: string,
  ask: Pick<NewExecution, "kind" | "input" | "changes" | "allowedBy" | "limitMs">,
  now: number,
): Steps<string> {
  const { execution } = run.steps[id]!;
  if (execution) {
    if (!ask.changes)
      yield* cancelExecutionSteps(
        q,
        execution,
        "The step started again with something newer.",
        now,
      );
    return yield* retryExecutionSteps(q, execution, ask.allowedBy, now, ask.input);
  }
  const { workspaceId, team } = run;
  const key = `workflow:${run.id}:${id}`;
  return yield* startExecutionSteps(q, { ...ask, workspaceId, team, key }, now);
}
