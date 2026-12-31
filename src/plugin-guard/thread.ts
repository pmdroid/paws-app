export const CELL = {
  beat: 0,
  inside: 1,
  turn: 2,
  starting: 3,
  ending: 4,
  firstPlugin: 8,
} as const;
export const MAX_PLUGINS = 1_000;

export type GuardStart = Readonly<{
  cells: SharedArrayBuffer;
  tickMs: number;
  /* Why: How many ticks Paws may stand still while one call of a plugin runs or a plugin starts, otherwise, and while Paws stops. */
  ticks: Readonly<{ inside: number; otherwise: number; ending: number }>;
  /* Invariant: Null when this program can't be started again in place. */
  command: readonly string[] | null;
  env: readonly string[];
  variable: string;
  libc: string;
  cell: typeof CELL;
}>;
export type GuardPlugin = Readonly<{ package: string; sha256: string }>;
export type GuardMessage =
  | Readonly<{ start: GuardStart }>
  | Readonly<{ plugin: number; about: GuardPlugin }>
  | Readonly<{ call: number; of: number; name: string }>;

/* Why: What the guard saw when Paws stood still. The next Paws reads it from a variable, because the stuck one can't store anything. */
export type StuckReport = Readonly<{
  at: number;
  seconds: number;
  plugin: GuardPlugin | null;
  call: string | null;
  /* Why: These had calls that had not ended yet. */
  working: readonly GuardPlugin[];
}>;

/* Why: Runs in a thread of its own, because nothing on the main thread can run while a loop there doesn't end.
 * Invariant: Its text is sent to the thread, so it uses nothing from outside of itself. That way it also works in the program without a file beside it. */
export async function guardThread(): Promise<void> {
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const { writeSync } = await import("node:fs");
  const plugins = new Map<number, GuardPlugin>();
  const calls = new Map<number, { of: number; name: string }>();
  const text = new TextEncoder();
  /* Invariant: Says 0 for a closed output instead of throwing, so it can't keep Paws stuck. */
  const say = (line: string) => {
    try {
      return writeSync(2, `${line}\n`);
    } catch {
      return 0;
    }
  };

  /* Invariant: Comes back only when the program could not be started again. */
  const startAgain = ({ command, env, variable, libc }: GuardStart, report: StuckReport) => {
    if (!command) return;
    try {
      const kept: Uint8Array[] = [];
      const list = (values: readonly string[]) => {
        const pointers = new BigUint64Array(values.length + 1);
        values.forEach((value, index) => {
          const bytes = text.encode(`${value}\0`);
          kept.push(bytes);
          pointers[index] = BigInt(ptr(bytes));
        });
        return pointers;
      };
      const { symbols } = dlopen(libc, {
        execve: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      });
      const file = text.encode(`${command[0]}\0`);
      symbols.execve(file, list(command), list([...env, `${variable}=${JSON.stringify(report)}`]));
    } catch (error) {
      say(`plugin guard: ${String(error)}`);
    }
  };

  const watch = (start: GuardStart) => {
    const { cell, ticks, tickMs } = start;
    const cells = new Int32Array(start.cells);
    let seen = { beat: -1, turn: -1, at: performance.now() };
    let still = 0;
    let stillInside = 0;
    setInterval(() => {
      const now = performance.now();
      const inside = Atomics.load(cells, cell.inside);
      const next = {
        beat: Atomics.load(cells, cell.beat),
        turn: Atomics.load(cells, cell.turn),
        at: now,
      };
      // Why: After a pause of the computer or of the whole process, the main thread had no time to run either.
      const paused = now - seen.at > tickMs * 5;
      still = paused || next.beat !== seen.beat ? 0 : still + 1;
      stillInside = still && inside && next.turn === seen.turn ? stillInside + 1 : 0;
      seen = next;
      if (still < Math.min(ticks.inside, ticks.otherwise, ticks.ending)) return;
      if (Atomics.load(cells, cell.ending)) {
        if (still < ticks.ending) return;
        say("Paws got stuck while it stopped, so it ends now.");
        process.kill(process.pid, "SIGKILL");
        return;
      }
      const working = [...plugins].filter(
        ([index]) => Atomics.load(cells, cell.firstPlugin + index) > 0,
      );
      const call = stillInside >= ticks.inside ? calls.get(inside) : undefined;
      // Invariant: A plugin that starts is blamed only while no other one has work that could go on in between.
      const starting =
        still >= ticks.inside && !inside && working.length === 0
          ? plugins.get(Atomics.load(cells, cell.starting) - 1)
          : undefined;
      const plugin = call ? plugins.get(call.of) : starting;
      if (!plugin && still < ticks.otherwise) return;
      const seconds = Math.round((still * tickMs) / 1000);
      const report: StuckReport = {
        at: Date.now(),
        seconds,
        plugin: plugin ?? null,
        call: call?.name ?? null,
        working: working.slice(0, 20).map(([, about]) => about),
      };
      const names = report.working.map((about) => about.package).join(", ");
      say(
        `Paws stood still for ${seconds} seconds ${plugin ? `in the plugin ${plugin.package}${call ? ` (${call.name})` : ""}` : `and the guard can't tell why. Plugins with unfinished work: ${names || "none"}`}. It starts again now.`,
      );
      startAgain(start, report);
      say("Paws could not start itself again, so it ends now. Start it yourself.");
      // Invariant: The main thread can't end the process, and this end makes systemd or the container start Paws again.
      process.kill(process.pid, "SIGKILL");
    }, tickMs);
  };

  addEventListener("message", ({ data }: MessageEvent<GuardMessage>) => {
    if ("start" in data) watch(data.start);
    else if ("plugin" in data) plugins.set(data.plugin, data.about);
    else calls.set(data.call, { of: data.of, name: data.name });
  });
}
