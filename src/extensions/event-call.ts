import {
  OutboxFinalDisposition,
  OutboxWait,
  renewOutboxLeaseSteps,
  type Db,
  type OutboxRow,
} from "../db";
import type { InstalledExtension } from "../plugin-packages";
import type { Handled, Paws } from "../plugins";
import { redactAgentText } from "../runner-protocol";
import { bounded } from "./bounded";
import type { OwnExtensions, Place, Values } from "./own";

const ATTEMPT_MS = 60_000;
const LEASE_MS = ATTEMPT_MS + 15_000;
const BUSY_MS = 15_000;
/* Why: One slow plugin must not take every delivery of this Paws. */
const AT_ONCE = 4;

export type EventProblem = { reason: string; again: boolean };
export const ended = (reason: string) => new OutboxFinalDisposition("dropped", reason);

/* Invariant: The one way in which Paws brings an event to a plugin, with the same limits for every event. */
export function createEventCall(store: Db, own: OwnExtensions, stop: AbortSignal) {
  const working = new Map<string, number>();
  return {
    /* Invariant: One of the plugin's places, until the answer is called. */
    take(name: string): () => void {
      const busy = working.get(name) ?? 0;
      if (busy >= AT_ONCE) throw new OutboxWait("The plugin is busy.", BUSY_MS);
      working.set(name, busy + 1);
      return () => {
        working.set(name, working.get(name)! - 1);
      };
    },
    /* Invariant: Null when the plugin is done with the event. */
    async call(
      row: OutboxRow,
      signal: AbortSignal,
      to: { installed: InstalledExtension; workspaceId: string; values: Values; place: Place },
      listener: (paws: Paws) => Promise<Handled>,
    ): Promise<EventProblem | null> {
      await store.run((q) => renewOutboxLeaseSteps(q, row, Date.now() + LEASE_MS));
      const { installed, ...rest } = to;
      const secrets: string[] = [];
      const limit = AbortSignal.any([signal, stop, AbortSignal.timeout(ATTEMPT_MS)]);
      const problem = (reason: string, again: boolean) => ({
        ...{ reason: redactAgentText(reason, secrets), again },
      });
      try {
        const answer = await bounded(limit, async () =>
          listener(own.pawsOf(installed, { ...rest, signal: limit }, secrets)),
        );
        return answer?.again === false ? problem(String(answer.reason), false) : null;
      } catch (error) {
        // Invariant: The stop of Paws is no failure of the plugin. The event waits without losing a try, and comes again after the start.
        if (stop.aborted) throw new OutboxWait("Paws stopped during the delivery.", 0);
        if (limit.aborted)
          return problem(`It took longer than ${ATTEMPT_MS / 1000} seconds.`, true);
        return problem(error instanceof Error ? error.message : "The plugin failed.", true);
      }
    },
  };
}
export type EventCall = ReturnType<typeof createEventCall>;
