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

export const EXCLUDED_AFTER_FAILURE = "excluded after failed attempt";

const TEMPORARY_CODES = new Set<PlacementRefusal["code"]>([
  ...BUSY_CODES,
  "upgrading",
  "model_not_offered",
]);

export function waitsOutRefusals(rejected: readonly PlacementRefusal[]): boolean {
  const waitable = rejected.filter(({ detail }) => detail !== EXCLUDED_AFTER_FAILURE);
  return waitable.length > 0 && waitable.every(({ code }) => TEMPORARY_CODES.has(code));
}

export function accountLimits(
  rejected: readonly PlacementRefusal[],
  slotWaits: readonly string[] = [],
) {
  const limits = new Map(
    rejected.flatMap(({ accountLimit }) =>
      accountLimit ? [[accountLimit.runnerId, accountLimit] as const] : [],
    ),
  );
  for (const { runnerId, code } of rejected)
    if (code === "no_free_capacity") limits.delete(runnerId);
  for (const runnerId of slotWaits) limits.delete(runnerId);
  return [...limits.values()];
}

export function modelMissWait(
  rejected: readonly PlacementRefusal[],
  offered: readonly string[],
  detail: string,
): RunnerCapacityWait {
  const waitFor = [...new Set([...busyRunners(rejected), ...offered])];
  if (!waitFor.length && rejected.some(({ code }) => code === "upgrading"))
    return new RunnerCapacityWait([], undefined, [detail]);
  return waitFor.length
    ? new RunnerCapacityWait(waitFor, undefined, [], false, accountLimits(rejected, offered))
    : new RunnerCapacityWait([], undefined, [detail], true);
}
