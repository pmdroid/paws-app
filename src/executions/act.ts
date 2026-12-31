import { DEFAULT_LEASE_MS, type Clock } from "../core";
import {
  beginExecutionSteps,
  claimExecutionJobSteps,
  emitJobReady,
  extendJobLease,
  lockExecutionSteps,
  renewExecutionSteps,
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

/* Why: The code host can still finish a request that Paws gave up. */
const FINISHES_MS = 30_000;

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

type Acting = { claim: ExecutionClaim; callMs: number };

export type ActHere = {
  /* Invariant: Right before each change outside. `along` is saved with it. It throws when Paws may not act. The signal
   * has to end the request, so that it is over before the deadline of the execution.
   */
  begin(along?: (q: Q) => Steps<void>): Promise<AbortSignal>;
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
  let mine: (Acting & { stop(): void }) | null = null;
  return {
    async begin(along) {
      const held = mine;
      const begun = await store.transaction(function* (q): Steps<Acting> {
        if (along) yield* along(q);
        if (held) {
          if (!(yield* renewExecutionSteps(q, held.claim, clock.now()))) throw new ExecutionTaken();
          return held;
        }
        const id = yield* ask(q);
        const row = yield* lockExecutionSteps(q, id);
        const job = row?.starts === 0 ? yield* claimExecutionJobSteps(q, id, clock.now()) : null;
        const working = job && (yield* beginExecutionSteps(q, job, id, clock.now()));
        if (!working) throw new ExecutionTaken();
        const { starts, limitMs } = working;
        return { claim: { job, id, starts }, callMs: Math.max(0, limitMs - FINISHES_MS) };
      });
      mine = held ?? { ...begun, stop: keepLease(store, clock, begun.claim.job) };
      return AbortSignal.timeout(begun.callMs);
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

/* Invariant: What a look says instead of "it didn't happen" while the lost request can still change something. */
export const canLand = (deadlineAt: number | null, now: number) =>
  deadlineAt !== null && deadlineAt > now
    ? { later: deadlineAt, reason: "Waiting until the last request is surely over." }
    : null;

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
