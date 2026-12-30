import { onTestFinished, spyOn } from "bun:test";
import { FakeClock } from "../src/core";

export function deadlineClock(...limits: number[]) {
  const clock = new FakeClock(1_000);
  const active = new Map<AbortController, number>();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const timers = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    if (!limits.includes(ms)) return timeout(ms);
    const controller = new AbortController();
    active.set(controller, clock.now() + ms);
    return controller.signal;
  });
  onTestFinished(() => timers.mockRestore());
  return {
    clock,
    advance(ms: number) {
      clock.advance(ms);
      for (const [controller, due] of active) {
        if (due > clock.now()) continue;
        active.delete(controller);
        controller.abort(new DOMException("Timed out", "TimeoutError"));
      }
    },
    pending: () => active.size,
  };
}
