import { RunnerCapacityWait } from "../core";
import type { PlacementRefusal } from "../runner-placement";

const BUSY_CODES = new Set<PlacementRefusal["code"]>([
  "no_free_capacity",
  "account_concurrency_limit",
]);

export function isBusyRefusal(refusal: Pick<PlacementRefusal, "code">): boolean {
  return BUSY_CODES.has(refusal.code);
}

export function busyRunners(rejected: readonly PlacementRefusal[]): string[] {
  return [...new Set(rejected.filter(isBusyRefusal).map((refusal) => refusal.runnerId))];
}

export function modelMissWait(
  rejected: readonly PlacementRefusal[],
  offered: readonly string[],
  detail: string,
): RunnerCapacityWait {
  const waitFor = [...new Set([...busyRunners(rejected), ...offered])];
  return waitFor.length
    ? new RunnerCapacityWait(waitFor)
    : new RunnerCapacityWait([], undefined, [detail], true);
}
