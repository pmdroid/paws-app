import type { Q, Steps } from "./db";
import type { Execution, ExecutionAnswer } from "./executions";
import {
  runnerExecutionDueSteps,
  runnerExecutionOverSteps,
  runnerExecutionStopSteps,
} from "./runner-executions";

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
  /* Invariant: Its kind only looks at what came of the change and never makes it again, so one that got lost begins again. */
  looks?: true;
};

export const executionHooks: Readonly<Record<string, ExecutionHooks>> = {
  runner: {
    due: runnerExecutionDueSteps,
    stop: runnerExecutionStopSteps,
    over: runnerExecutionOverSteps,
  },
  merge: { looks: true },
  "pull-request": { looks: true },
};
