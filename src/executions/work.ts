import type { Clock } from "../core";
import { errorSummary, untilAborted } from "../core";
import {
  awayExecutionSteps,
  beginExecutionSteps,
  emitJobReady,
  enqueueJobOnceSteps,
  EXECUTION_ENDED_QUEUE,
  EXECUTION_QUEUE,
  executionSteps,
  executionTimeLeft,
  holdExecutionSteps,
  looksOf,
  repairExecutionsSteps,
  saveExecutionSteps,
  TOOK_TOO_LONG,
  type Db,
  type Execution,
  type ExecutionFailure,
  type ExecutionOutcome,
  type Job,
  type JobLoop,
  type Q,
  type Steps,
} from "../db";
import { journalCaught } from "../journal";

/* Why: Nothing happened and another try is no use, such as a request that was refused. */
export class Refused extends Error {
  readonly code?: ExecutionFailure;
  constructor(
    message: string,
    { code, ...options }: ErrorOptions & { code?: ExecutionFailure } = {},
  ) {
    super(message, options);
    this.code = code;
  }
}

/* Why: The plugin that does it isn't there or isn't set up. It goes on once an admin changed that. */
export class NotSetUp extends Error {}

/* Why: As many others work as may at once. Nothing was called, so it only waits for its turn. */
export class NoRoom extends Error {}
const NO_ROOM_MS = 10_000;

/* Invariant: Marks the execution as sent, in the transaction that saves the command. It throws when another control plane
 * took the execution over or its time is up, so the command is rolled back with it.
 */
export type SendExecution = (q: Q, sent: { dispatchId: string; until: number }) => Steps<void>;

/* Invariant: Locks the execution for the rest of the transaction. It throws when this control plane may not act for it
 * any more, so nothing that belongs to the execution is saved after its end.
 */
export type HoldExecution = (q: Q) => Steps<void>;

/* Invariant: The code that does one kind of execution. */
export type ExecutionKind = {
  run(
    execution: Execution,
    signal: AbortSignal,
    send: SendExecution,
    hold: HoldExecution,
  ): Promise<ExecutionOutcome>;
  /* Invariant: Wakes the one who asked, at the end and when it gives its place back. It can come twice, so it reads the state
   * and never counts. */
  ended?(execution: Execution): Promise<void>;
};

export type ExecutionKinds = Readonly<Record<string, ExecutionKind>>;

const MAY_NOT = "This control plane may not act for the execution any more.";
const REPAIR_JOB = "execution.repair";
const REPAIR_EVERY_MS = 60_000;
/* Why: This control plane may still take jobs for a moment while it stops. */
const AFTER_STOP_MS = 10_000;

function executionId(job: Job): string {
  const { execution } = job.payload as { execution?: unknown };
  if (typeof execution !== "string") throw new Error("Execution job payload is invalid");
  return execution;
}

/* Invariant: Settles its own job in the transaction that saves the outcome, so the job loop never closes a job whose
 * execution is still open. Only a transaction that fails gets out of here, and the repair finds that one.
 */
export async function workOnExecution(
  store: Db,
  clock: Pick<Clock, "now">,
  kinds: ExecutionKinds,
  job: Job,
  signal: AbortSignal,
): Promise<void> {
  const id = executionId(job);
  const execution = await store.transaction((q) => beginExecutionSteps(q, job, id, clock.now()));
  if (!execution) return emitJobReady(store);
  const claim = { job, id, starts: execution.starts };
  const send: SendExecution = function* (q, sent) {
    if (!(yield* awayExecutionSteps(q, claim, sent, clock.now()))) throw new Error(MAY_NOT);
  };
  const hold: HoldExecution = function* (q) {
    if (!(yield* holdExecutionSteps(q, claim, clock.now()))) throw new Error(MAY_NOT);
  };
  const kind = kinds[execution.kind];
  const limit = AbortSignal.timeout(executionTimeLeft(execution, clock.now()));
  let came: Parameters<typeof saveExecutionSteps>[2];
  try {
    if (!kind) throw new Refused(`Nothing here can do ${execution.kind}.`);
    /* Why: One that doesn't listen to the signal would keep the lease for ever. What it still does is dropped. */
    came = await untilAborted(limit, () =>
      kind.run(execution, AbortSignal.any([signal, limit]), send, hold),
    );
  } catch (error) {
    const refused = error instanceof Refused;
    if (error instanceof NotSetUp) came = { setup: error.message };
    else if (error instanceof NoRoom) came = { noRoomUntil: clock.now() + NO_ROOM_MS };
    else if (signal.aborted && !refused && (!execution.changes || looksOf(execution)))
      came = { later: clock.now() + AFTER_STOP_MS, reason: "Paws was stopped meanwhile." };
    else {
      if (!refused) journalCaught(error, "executions.run", null, id);
      if (refused) came = { failed: errorSummary(error), code: error.code, again: false };
      else
        came = {
          ...(limit.aborted ? TOOK_TOO_LONG : { failed: errorSummary(error) }),
          again: true,
        };
    }
  }
  await store.transaction((q) => saveExecutionSteps(q, claim, came, clock.now()));
  emitJobReady(store);
  if (came === "away" || !("lookAt" in came || "setup" in came)) return;
  // Why: Something that waits for its place can go on. The sweep of its kind makes up for a lost one.
  await kind?.ended?.(execution).catch((error) => journalCaught(error, "executions.place", null));
}

export async function registerExecutions(
  store: Db,
  jobs: Pick<JobLoop, "register">,
  clock: Pick<Clock, "now">,
  kinds: ExecutionKinds,
  closing: AbortSignal,
): Promise<void> {
  jobs.register(EXECUTION_QUEUE, (job, context) =>
    workOnExecution(store, clock, kinds, job, AbortSignal.any([context.signal, closing])),
  );
  jobs.register(EXECUTION_ENDED_QUEUE, async (job) => {
    const execution = await store.run((q) => executionSteps(q, executionId(job)));
    if (execution) await kinds[execution.kind]?.ended?.(execution);
  });
  const repair = async () => {
    if ((await store.run((q) => repairExecutionsSteps(q, clock.now()))) > 0) emitJobReady(store);
  };
  jobs.register(REPAIR_JOB, repair);
  await store.transaction((q) =>
    enqueueJobOnceSteps(q, {
      queue: REPAIR_JOB,
      jobKey: REPAIR_JOB,
      recurringEveryMs: REPAIR_EVERY_MS,
      now: clock.now(),
    }),
  );
  await repair();
}
