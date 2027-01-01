import { type FollowedTurn, type PausedTurn } from "../core";
import {
  behindStoppedTurnSteps,
  parkLeasedJobSteps,
  turnFollowedElsewhereSteps,
  type Db,
  type Job,
} from "../db";

const BEHIND_MS = 2_000;

/* Invariant: What the loop saves between two looks at the turn of an agent. */
export type KeptLoop = {
  asked: boolean;
  toolCalled: boolean;
  turnStart: number;
  workBefore?: string[];
  progress?: string;
  keptAt: number;
  liveAt: number;
  /* Invariant: The turn waited before it was asked for anything, so the next look prepares it again. */
  preparing?: boolean;
};

export function followedTurn(payload: unknown): FollowedTurn | PausedTurn | undefined {
  return (payload as { follows?: FollowedTurn | PausedTurn } | null)?.follows;
}

/* Invariant: A new turn waits until the job that follows the last one is done with its answer. */
export async function behindTurn(store: Db, job: Job, now: number): Promise<boolean> {
  const { itemId } = job.payload as { itemId?: string };
  if (itemId === undefined || followedTurn(job.payload)) return false;
  return await store.transaction(function* (q) {
    if (!(yield* turnFollowedElsewhereSteps(q, itemId, job.id)))
      return yield* behindStoppedTurnSteps(q, job, now);
    yield* parkLeasedJobSteps(q, job, {
      ...{ runAt: now + BEHIND_MS, now, attempts: job.attempts - 1 },
      payload: job.payload,
    });
    return true;
  });
}
