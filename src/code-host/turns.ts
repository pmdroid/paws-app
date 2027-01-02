import type { CodeHostRuntime } from "../plugins";

/* Invariant: Well below the time after which another process takes over an abandoned turn. Otherwise
 * both would work at once, and a request that was just given up could still arrive.
 */
const TURN_MS = 20_000;

type TakenTurn = Readonly<{
  /* Invariant: From `performance.now()`, read before the turn was asked for, so it is never too late. */
  since: number;
  isHeld(): Promise<boolean>;
  release(): Promise<void>;
}>;

/* Invariant: Waits until no other process has the turn for `key`. */
type TakeTurn = (key: string, signal?: AbortSignal) => Promise<TakenTurn>;

const aloneHere: TakeTurn = async () => ({
  since: performance.now(),
  isHeld: async () => true,
  release: async () => {},
});

/* Why: Without `take` there is only this process, so waiting in line is enough. */
export function createCodeHostTurns(take: TakeTurn = aloneHere): CodeHostRuntime["inTurn"] {
  const line = new Map<string, Promise<void>>();
  return async (key, signal, act) => {
    const before = line.get(key) ?? Promise.resolve();
    const done = Promise.withResolvers<void>();
    // Invariant: A call that stops waiting leaves its place, but nobody behind it overtakes `before`.
    const last = before.then(() => done.promise);
    line.set(key, last);
    void last.then(() => {
      if (line.get(key) === last) line.delete(key);
    });
    try {
      await unlessStopped(before, signal);
      return await inTakenTurn(await take(key, signal), signal, act);
    } finally {
      done.resolve();
    }
  };
}

const turnOver = () => new Error("This turn at the code host is over.");

async function inTakenTurn<T>(
  turn: TakenTurn,
  signal: AbortSignal | undefined,
  act: Parameters<CodeHostRuntime["inTurn"]>[2],
): Promise<T> {
  const left = () => TURN_MS - (performance.now() - turn.since);
  const limit = AbortSignal.timeout(Math.max(0, Math.ceil(left())));
  const within = signal ? AbortSignal.any([signal, limit]) : limit;
  let unclear = false;
  try {
    within.throwIfAborted();
    if (left() <= 0) throw turnOver();
    return (await act({
      signal: within,
      async change(send) {
        const held = await turn.isHeld();
        within.throwIfAborted();
        // Why: After a pause of the whole process, the timer of `limit` may not have run yet.
        if (!held || left() <= 0) throw turnOver();
        unclear = true;
        const answer = await send();
        unclear = false;
        return answer;
      },
    })) as T;
  } finally {
    // Why: A request without an answer can still arrive. The next turn starts only once this one counts as abandoned.
    if (!unclear) await turn.release();
  }
}

async function unlessStopped(wait: Promise<void>, signal: AbortSignal | undefined) {
  if (!signal) return wait;
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    await Promise.race([wait, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
