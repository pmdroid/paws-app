import type { Q, Steps } from "./db";
import type { Execution, ExecutionAnswer } from "./executions";
import { runnerExecutionDueSteps, runnerExecutionOverSteps } from "./runner-executions";

type ExecutionHooks = {
  /* Invariant: Runs in the transaction that ends it, before its job closes, whoever ends it. */
  over?(q: Q, row: Execution, now: number): Steps<void>;
  /* Invariant: Asked when a command that was sent reaches its deadline. Null means that it is really over. */
  due?(q: Q, row: Execution, now: number): Steps<{ later: number } | ExecutionAnswer | null>;
};

export const executionHooks: Readonly<Record<string, ExecutionHooks>> = {
  runner: { due: runnerExecutionDueSteps, over: runnerExecutionOverSteps },
};
