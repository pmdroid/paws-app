import { emitJobReady, type Db, type Execution, type Q, type Steps } from "../db";
import { Refused, type ExecutionKind, type HoldExecution } from "./work";

/* Invariant: `later` is a limit or a machine that isn't ready yet, and no error. */
export type LookStep =
  | { later: number; reason: string }
  | { failed: string }
  | { unclear: string }
  | { dispatchId: string; until: number };

/* Invariant: An agent looks into something on a machine of its own. Each run takes one step under the lock of the
 * execution and never waits for the machine, so a crash or a second control plane finds the same machine again.
 */
export function lookKind<Job>(options: {
  store: Db;
  /* Invariant: What to do, read outside of the transaction. It throws `Refused` when nobody wants it any more. */
  jobOf(execution: Execution, signal: AbortSignal, hold: HoldExecution): Promise<Job>;
  stepSteps(q: Q, execution: Execution, job: Job): Steps<LookStep>;
  ended(execution: Execution): Promise<void>;
}): ExecutionKind {
  const { store, jobOf, stepSteps, ended } = options;
  return {
    ended,
    async run(execution, signal, send, hold) {
      const job = await jobOf(execution, signal, hold);
      const came = await store.transaction(function* (q) {
        yield* hold(q);
        const next = yield* stepSteps(q, execution, job);
        if ("dispatchId" in next) yield* send(q, next);
        return next;
      });
      emitJobReady(store);
      if ("dispatchId" in came) return "away";
      if ("failed" in came) throw new Refused(came.failed);
      return came;
    },
  };
}
