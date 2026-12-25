import { spyOn } from "bun:test";
import { openRunnerRuntime } from "../src/runner-runtime";

// Why: Drive the lease watchdog after each fake clock change, independently of heartbeat ticks.
export async function openWithWatchdog(options: Parameters<typeof openRunnerRuntime>[0]) {
  const intervals = spyOn(globalThis, "setInterval");
  try {
    const runtime = await openRunnerRuntime(options);
    const index = intervals.mock.calls.findIndex(([, delay]) => delay === 250);
    const callback = intervals.mock.calls[index]?.[0];
    const handle = intervals.mock.results[index];
    if (typeof callback !== "function" || handle?.type !== "return") {
      await runtime.stop();
      throw new Error("Runner did not register its lease watchdog");
    }
    clearInterval(handle.value);
    return { ...runtime, watchdog: () => callback() };
  } finally {
    intervals.mockRestore();
  }
}
