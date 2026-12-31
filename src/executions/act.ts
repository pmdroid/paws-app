import { DEFAULT_LEASE_MS, type Clock } from "../core";
import {
  beginExecutionSteps,
  claimExecutionJobSteps,
  emitJobReady,
  extendJobLease,
  lockExecutionSteps,
  saveExecutionSteps,
  type Db,
  type Execution,
  type ExecutionClaim,
  type ExecutionOutcome,
  type Job,
  type Q,
  type Steps,
} from "../db";
import { journalCaught } from "../journal";
import { workOnExecution, type ExecutionKind } from "./work";

const RENEW_MS = 10_000;

/* Why: Another control plane still has it, or an older one isn't looked at yet. */
export class ExecutionTaken extends Error {
  override readonly name = "ExecutionTaken";
  constructor() {
    super("Another control plane is still working on this.");
  }
}

/* Why: The job loop doesn't know this lease, so whoever took the job by hand keeps it alive. */
function keepLease(store: Db, clock: Pick<Clock, "now">, job: Job): () => void {
  const timer = setInterval(() => {
    extendJobLease(store, job, clock.now(), DEFAULT_LEASE_MS).catch((error: unknown) =>
      journalCaught(error, "executions.keepLease", null, job.jobKey ?? undefined),
    );
  }, RENEW_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export type ActHere = {
  /* Invariant: Right before the change outside. `along` is saved with it. It throws when Paws may not act. */
  begin(along?: (q: Q) => Steps<void>): Promise<void>;
  end(came: ExecutionOutcome): Promise<void>;
};

/* Invariant: Changes something outside in the job of the one who asked. `ask` gives a new execution, and only its first
 * start acts. When this process dies, its kind looks at what came of it.
 */
export function actHere(
  store: Db,
  clock: Pick<Clock, "now">,
  ask: (q: Q) => Steps<string>,
): ActHere {
  let mine: { claim: ExecutionClaim; stop(): void } | null = null;
  return {
    async begin(along) {
      const held = mine?.claim;
      if (held && !(await extendJobLease(store, held.job, clock.now(), DEFAULT_LEASE_MS)))
        throw new ExecutionTaken();
      const claim = await store.transaction(function* (q): Steps<ExecutionClaim | null> {
        if (along) yield* along(q);
        if (held) return null;
        const id = yield* ask(q);
        const row = yield* lockExecutionSteps(q, id);
        const job = row?.starts === 0 ? yield* claimExecutionJobSteps(q, id, clock.now()) : null;
        const begun = job && (yield* beginExecutionSteps(q, job, id, clock.now()));
        if (!begun) throw new ExecutionTaken();
        return { job, id, starts: begun.starts };
      });
      if (claim) mine = { claim, stop: keepLease(store, clock, claim.job) };
    },
    async end(came) {
      if (!mine) return;
      const { claim, stop } = mine;
      mine = null;
      stop();
      await store.transaction((q) => saveExecutionSteps(q, claim, came, clock.now()));
      emitJobReady(store);
    },
  };
}

/* Invariant: Looks now instead of when its job is due. False while another control plane has it. */
export async function lookHere(
  store: Db,
  clock: Pick<Clock, "now">,
  kind: ExecutionKind,
  execution: Pick<Execution, "id" | "kind">,
  signal: AbortSignal,
): Promise<boolean> {
  const job = await store.transaction(function* (q) {
    yield* lockExecutionSteps(q, execution.id);
    return yield* claimExecutionJobSteps(q, execution.id, clock.now());
  });
  if (!job) return false;
  const stop = keepLease(store, clock, job);
  try {
    await workOnExecution(store, clock, { [execution.kind]: kind }, job, signal);
  } finally {
    stop();
  }
  return true;
}
