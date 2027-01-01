import { AsyncLocalStorage } from "node:async_hooks";
import { setJournalItemSource } from "../journal";

type Operation = { name: string; now: () => number; owner?: string };
const state = {
  context: new AsyncLocalStorage<Operation>(),
  active: new Map<string, number>(),
  stalled: "idle",
  longest: 5000,
  slowest: null as { name: string; ms: number } | null,
};
const { context, active } = state;

setJournalItemSource(hostOperationOwner);

function leave(name: string): void {
  const count = (active.get(name) ?? 1) - 1;
  if (count > 0) active.set(name, count);
  else active.delete(name);
}

export function measureHostOperation<T>(run: () => T): T {
  const operation = context.getStore();
  if (!operation) return run();
  const at = operation.now();
  try {
    return run();
  } finally {
    const elapsed = operation.now() - at;
    if (elapsed > (state.slowest?.ms ?? 0)) state.slowest = { name: operation.name, ms: elapsed };
    if (elapsed > state.longest) {
      state.longest = elapsed;
      state.stalled = operation.name;
    }
  }
}

export function trackHostOperation<T>(
  name: string,
  run: () => T,
  now: () => number = () => performance.now(),
  owner = context.getStore()?.owner,
): T {
  active.set(name, (active.get(name) ?? 0) + 1);
  let result: T;
  try {
    result = context.run({ name, now, ...(owner === undefined ? {} : { owner }) }, () =>
      measureHostOperation(run),
    );
  } catch (error) {
    leave(name);
    throw error;
  }
  if (!(result instanceof Promise)) {
    leave(name);
    return result;
  }
  return result.finally(() => leave(name)) as T;
}

export function activeHostOperations(): string {
  return active.size === 0 ? "idle" : [...active.keys()].sort().join(",");
}

export function sampleHostOperations(): string {
  const name = state.stalled;
  state.stalled = "idle";
  state.longest = 5000;
  return name;
}

export function hostOperationOwner(): string | undefined {
  return context.getStore()?.owner;
}

export function sampleSlowestHostOperation(): { name: string; ms: number } | null {
  const found = state.slowest;
  state.slowest = null;
  return found;
}
