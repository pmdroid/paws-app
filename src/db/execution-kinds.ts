import { and, isNull, like, type SQL } from "drizzle-orm";
import type { Q, Steps } from "./db";
import type { Execution, ExecutionAnswer } from "./executions";
import {
  runnerExecutionDueSteps,
  runnerExecutionOverSteps,
  runnerExecutionStopSteps,
} from "./runner-executions";
import type { execution } from "./schema-pg";
import { TURN } from "./turn-executions";
import { forgetSaidSteps } from "./workflow-said";

type ExecutionHooks = {
  /* Invariant: Runs in the transaction that ends it, before its job closes, whoever ends it. */
  over?(q: Q, row: Execution, now: number): Steps<void>;
  /* Invariant: Asked when a command that was sent reaches its deadline. Null means that it is really over. */
  due?(
    q: Q,
    row: Execution,
    now: number,
  ): Steps<{ later: number } | { stop: string } | ExecutionAnswer | null>;
  /* Invariant: Asks the command that is out to save its work. Gives how long Paws waits for that, or null when there is
   * nothing to wait for.
   */
  stop?(q: Q, row: Execution, now: number): Steps<number | null>;
  /* Invariant: Runs in the transaction that gives it another try, after an error or a lost process. */
  again?(q: Q, row: Execution): Steps<void>;
  /* Invariant: Its kind only looks at what came of the change and never makes it again, so one that got lost begins again. */
  looks?: true;
};

/* Invariant: A turn without its command. Nobody waits for the end of one, so it wakes nobody. */
export const neverSent = ({ key, dispatchId }: typeof execution): SQL =>
  and(isNull(dispatchId), like(key, `${TURN}%`))!;

export const wasNeverSent = ({ key, dispatchId }: Execution): boolean =>
  dispatchId === null && key.startsWith(TURN);

/* Invariant: A turn that waits for its slot or its command has no job, because the scheduler drives it. */
export const heldForSending = (e: typeof execution): SQL => and(isNull(e.endedAt), neverSent(e))!;

export const executionHooks: Readonly<Record<string, ExecutionHooks>> = {
  runner: {
    due: runnerExecutionDueSteps,
    stop: runnerExecutionStopSteps,
    over: runnerExecutionOverSteps,
  },
  step: { again: (q, { id }) => forgetSaidSteps(q, id) },
  merge: { looks: true },
  "pull-request": { looks: true },
};
