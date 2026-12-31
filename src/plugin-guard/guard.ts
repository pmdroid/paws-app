import { journal, journalCaught } from "../journal";
import {
  CELL,
  guardThread,
  MAX_PLUGINS,
  type GuardMessage,
  type GuardPlugin,
  type GuardStart,
} from "./thread";
import { watchCalls } from "./watch";

/* Why: Paws gives a sign of life with each tick, so all limits are counted in seconds. A test makes the ticks shorter. */
const TICK_MS = 1_000;
const INSIDE = 30;
const OTHERWISE = 60;
const ENDING = 30;
const MAX_PATIENCE = 60 * 60;
const STUCK_VARIABLE = "PAWS_STUCK";

/* Why: When no plugin could be turned off, a restart may not help, so Paws waits longer each time. Long work that can't be split then also gets its time. */
export const patience = (seconds: number, stops: number) =>
  Math.min(seconds * 2 ** Math.max(0, stops - 2), MAX_PATIENCE);

/* Why: A person who stops the program in a debugger keeps it still on purpose. */
export const debugged = ({
  execArgv,
  env,
}: Pick<NodeJS.Process, "execArgv" | "env"> = process): boolean =>
  !!env.BUN_INSPECT ||
  [...execArgv, ...(env.BUN_OPTIONS ?? "").split(/\s+/)].some((option) =>
    option.startsWith("--inspect"),
  );

const libcName = () => (process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6");

export type PluginGuard = Readonly<{
  /* Why: What the guard saw before it started Paws again. Null after any other start. */
  report: string | null;
  /* Why: Begins to watch. `stops` is how often Paws got stuck in the last day although no plugin was turned off for it. */
  start(stops: number): void;
  /* Invariant: From here on a stuck Paws ends and doesn't start again. */
  ending(): void;
  /* Why: Tells the guard which plugin loads until the returned function is called. */
  starting(plugin: GuardPlugin): () => void;
  /* Invariant: Returns the same plugin with functions that tell the guard when they run. */
  watch<T extends object>(plugin: T, about: GuardPlugin): T;
}>;

export function createPluginGuard(options: {
  command: readonly string[] | null;
  tickMs?: number;
}): PluginGuard {
  const { tickMs = TICK_MS } = options;
  const buffer = new SharedArrayBuffer(4 * (CELL.firstPlugin + MAX_PLUGINS));
  const cells = new Int32Array(buffer);
  const waiting: GuardMessage[] = [];
  const known = new Map<string, number>();
  /* Invariant: The place of a call in this list is its number. No call has the number 0. */
  const ownerOf: number[] = [-1];
  let worker: Worker | null = null;
  const tell = (message: GuardMessage) => {
    if (worker) worker.postMessage(message);
    else waiting.push(message);
  };
  const indexOf = (about: GuardPlugin): number | null => {
    const key = `${about.package}\n${about.sha256}`;
    const found = known.get(key);
    if (found !== undefined) return found;
    if (known.size >= MAX_PLUGINS) return null;
    const plugin = known.size;
    known.set(key, plugin);
    tell({ plugin, about: { package: about.package, sha256: about.sha256 } });
    return plugin;
  };
  // Invariant: Taken out of the environment, so no program that Paws starts inherits it.
  const report = process.env[STUCK_VARIABLE] ?? null;
  delete process.env[STUCK_VARIABLE];
  return {
    report,
    start(stops) {
      if (worker || debugged()) return;
      const start: GuardStart = {
        cells: buffer,
        tickMs,
        ticks: {
          inside: patience(INSIDE, stops),
          otherwise: patience(OTHERWISE, stops),
          ending: ENDING,
        },
        command: options.command,
        env: Object.entries(process.env).flatMap(([name, value]) =>
          value === undefined ? [] : [`${name}=${value}`],
        ),
        variable: STUCK_VARIABLE,
        libc: libcName(),
        cell: CELL,
      };
      try {
        const url = URL.createObjectURL(
          new Blob([`(${guardThread.toString()})()`], { type: "text/javascript" }),
        );
        worker = new Worker(url);
        worker.addEventListener("error", (event) =>
          journal(`plugin guard stopped: ${event.message}`),
        );
        // Why: The types here are the browser's, where a worker has no `unref`.
        (worker as Worker & { unref(): void }).unref();
        setInterval(() => Atomics.add(cells, CELL.beat, 1), tickMs).unref();
        worker.postMessage({ start } satisfies GuardMessage);
        for (const message of waiting.splice(0)) worker.postMessage(message);
      } catch (error) {
        // Invariant: Paws runs without its guard rather than not at all.
        journalCaught(error, "pluginGuard.start", null);
      }
    },
    ending() {
      Atomics.store(cells, CELL.ending, 1);
    },
    starting(about) {
      const plugin = indexOf(about);
      if (plugin === null) return () => undefined;
      Atomics.store(cells, CELL.starting, plugin + 1);
      return () => {
        Atomics.compareExchange(cells, CELL.starting, plugin + 1, 0);
      };
    },
    watch(value, about) {
      const plugin = indexOf(about);
      if (plugin === null) return value;
      const cell = CELL.firstPlugin + plugin;
      return watchCalls(value, {
        register(name) {
          const call = ownerOf.push(plugin) - 1;
          tell({ call, of: plugin, name });
          return call;
        },
        enter(call) {
          const before = Atomics.load(cells, CELL.inside);
          // Why: A plugin that calls its own functions in a loop is still in the same call.
          if (ownerOf[before] === plugin) return null;
          Atomics.store(cells, CELL.inside, call);
          Atomics.add(cells, CELL.turn, 1);
          return before;
        },
        leave(before) {
          if (before === null) return;
          Atomics.store(cells, CELL.inside, before);
          Atomics.add(cells, CELL.turn, 1);
        },
        began() {
          Atomics.add(cells, cell, 1);
        },
        ended() {
          Atomics.sub(cells, cell, 1);
        },
      });
    },
  };
}
