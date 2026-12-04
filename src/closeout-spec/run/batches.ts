import type { ResolvedRequirement, ResolvedSetup } from "../types";

const MAX_PARALLEL_COMMANDS = 3;

export function allowsParallel(item: ResolvedRequirement | ResolvedSetup): boolean {
  return (
    item.kind === "command" &&
    !("supported" in item) &&
    item.parallel === true &&
    item.resources === undefined
  );
}

export async function runCommandBatches<T, R>(
  items: readonly T[],
  parallel: (item: T) => boolean,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let index = 0; index < items.length;) {
    let end = index + 1;
    if (parallel(items[index]!)) {
      while (end < items.length && end - index < MAX_PARALLEL_COMMANDS && parallel(items[end]!))
        end++;
    }
    const settled = await Promise.allSettled(items.slice(index, end).map(run));
    for (const result of settled) {
      if (result.status === "rejected") throw result.reason;
      results.push(result.value);
    }
    index = end;
  }
  return results;
}
