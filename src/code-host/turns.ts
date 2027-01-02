import type { CodeHostRuntime } from "../plugins";

/* Invariant: Well below the time after which another process takes over an abandoned turn. Otherwise
 * both would work at once, and a request that was just given up could still arrive.
 */
const TURN_MS = 20_000;

/* Invariant: Waits until no other process has the turn for `key`, and answers how to give it back. */
export type TakeTurn = (key: string, signal?: AbortSignal) => Promise<() => Promise<void>>;

/* Why: Without `take` there is only this process, so waiting in line is enough. */
export function createCodeHostTurns(take?: TakeTurn): CodeHostRuntime["inTurn"] {
  const line = new Map<string, Promise<void>>();
  return async (key, signal, act) => {
    const mine = (line.get(key) ?? Promise.resolve()).then(async () => {
      const release = await take?.(key, signal);
      try {
        const limit = AbortSignal.timeout(TURN_MS);
        const within = signal ? AbortSignal.any([signal, limit]) : limit;
        within.throwIfAborted();
        return await act(within);
      } finally {
        await release?.();
      }
    });
    const ended = mine.then(
      () => undefined,
      () => undefined,
    );
    line.set(key, ended);
    try {
      return await mine;
    } finally {
      if (line.get(key) === ended) line.delete(key);
    }
  };
}
