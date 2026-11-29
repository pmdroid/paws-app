const scheduler = require("scheduler") as {
  unstable_IdlePriority: number;
  unstable_scheduleCallback(priority: number, callback: () => void): unknown;
};

export async function settleReactWork(rounds = 10): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export function flushReactWork(): Promise<void> {
  return new Promise((resolve) =>
    scheduler.unstable_scheduleCallback(scheduler.unstable_IdlePriority, () => resolve()),
  );
}
