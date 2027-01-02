import { ulid } from "../core";
import {
  closeLostModelCallsSteps,
  endModelCallSteps,
  openModelCallSteps,
  seeModelCallsSteps,
  type Db,
  type EndedModelCall,
  type Q,
  type Steps,
} from "../db";
import { journal, journalCaught } from "../journal";
import type { HeldCall, ModelAccess, ModelTarget } from "./access";

const CHECK_MS = 1_000;
/* Security: A server that can't ask whether the work still runs may have missed a Stop, so it ends its calls. */
const BLIND_MS = 5_000;
const SEEN_MS = 15_000;
const LOST_MS = 60_000;

export type ModelCall = Readonly<{
  id: string;
  /* Security: Aborts when the work is stopped, whichever server took the stop. */
  signal: AbortSignal;
  end(state: EndedModelCall): void;
}>;

export type ModelCallsOptions = {
  store: Db;
  running(q: Q, held: ReadonlyMap<string, HeldCall>): Steps<Set<string>>;
  now?: () => number;
  seenMs?: number;
};

/* Invariant: The rows of the calls that this server holds. It says every 15 seconds that it is alive, and any server
 * closes the rows of one that stopped saying so.
 */
export function createModelCalls({ store, ...options }: ModelCallsOptions) {
  const now = options.now ?? Date.now;
  const held = new Map<string, HeldCall & { controller: AbortController }>();
  const writes = new Set<Promise<unknown>>();
  let checking = false;
  let checkedAt = performance.now();
  const save = (work: Promise<unknown>, reader: string) => {
    const saved = work
      .catch((error: unknown) => journalCaught(error, `model-proxy.${reader}`, null))
      .finally(() => writes.delete(saved));
    writes.add(saved);
  };

  async function check() {
    const at = performance.now();
    if (held.size === 0) checkedAt = at;
    if (at - checkedAt > BLIND_MS) {
      journal(`model calls ended because their work could not be checked count=${held.size}`);
      for (const { controller } of held.values()) controller.abort();
      // Why: A check that hangs may never return, and the next calls need one.
      checking = false;
      checkedAt = at;
    }
    if (checking || held.size === 0) return;
    checking = true;
    const asked = new Map(held);
    try {
      const running = await store.run((q) => options.running(q, asked));
      for (const [id, { controller }] of asked) if (!running.has(id)) controller.abort();
      checkedAt = Math.max(checkedAt, at);
    } finally {
      checking = false;
    }
  }
  async function seen() {
    await store.run((q) => seeModelCallsSteps(q, [...held.keys()], now()));
    const lost = await store.run((q) => closeLostModelCallsSteps(q, now() - LOST_MS, now()));
    if (lost.length > 0) journal(`model calls closed without their server count=${lost.length}`);
  }
  const timers = [
    setInterval(() => save(check(), "check"), CHECK_MS),
    setInterval(() => save(seen(), "seen"), options.seenMs ?? SEEN_MS),
  ];
  for (const timer of timers) timer.unref();

  return {
    /* Invariant: Nothing is sent for a call without its row. `access` runs in the transaction that writes it. */
    async begin(
      runnerId: string,
      target: ModelTarget,
      access: (q: Q) => Steps<ModelAccess>,
    ): Promise<{ access: ModelAccess; call: ModelCall }> {
      const startedAt = now();
      const id = ulid(startedAt);
      const allowed = await store.transaction(function* (q) {
        const found = yield* access(q);
        const { workspaceId, commandId, accountId, provider } = found;
        yield* openModelCallSteps(q, {
          ...{ id, workspaceId, runnerId, commandId, accountId, provider, startedAt },
        });
        return found;
      });
      const controller = new AbortController();
      held.set(id, { runnerId, target, controller });
      return {
        access: allowed,
        call: {
          id,
          signal: controller.signal,
          end(state) {
            if (!held.delete(id)) return;
            const ended = { id, state, now: now() };
            save(
              store.run((q) => endModelCallSteps(q, ended)),
              "end",
            );
          },
        },
      };
    },
    /* Invariant: The caller ended the requests first, so their last writes are all that is left. */
    async stop() {
      for (const timer of timers) clearInterval(timer);
      await Promise.all(writes);
    },
  };
}
export type ModelCalls = ReturnType<typeof createModelCalls>;
