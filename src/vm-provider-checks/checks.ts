import { readVmProviderToken, vmProviderTokenStatus } from "../config";
import { refreshStoredSecrets } from "../credentials";
import {
  deleteVmProviderCheckSteps,
  putVmProviderCheckSteps,
  vmProviderCheckSteps,
  type Db,
  type VmProviderCheckRow,
  type VmProviderCheckState,
  type VmProviderFact,
  type VmProviderKeyName,
} from "../db";
import { journal } from "../journal";

export const VM_PROVIDER_CHECK_JOB = "vm-provider.check";
export const VM_PROVIDER_CHECK_EVERY_MS = 21_600_000;
export const VM_PROVIDER_CHECK_TIMEOUT_MS = 10_000;
const VM_PROVIDER_CHECK_REUSE_MS = 30_000;

export type VmProviderCheckResult = {
  state: VmProviderCheckState;
  message: string;
  facts: VmProviderFact[];
};

export type VmProviderKeyCheck = (signal: AbortSignal) => Promise<VmProviderCheckResult>;

/* Why: Null means this key has nothing to check now, such as a network credential that only a VM
 * join can test, so no result is saved.
 */
export type VmProviderOptionalKeyCheck = (
  signal: AbortSignal,
) => Promise<VmProviderCheckResult | null>;

export type VmProviderChecksOptions = {
  db: Db;
  home: string;
  checks: Partial<Record<VmProviderKeyName, VmProviderKeyCheck | VmProviderOptionalKeyCheck>>;
  now?: () => number;
  timeoutMs?: number;
  networkRevision?: (id: string) => Promise<string | null>;
};

export type VmProviderChecks = {
  names: readonly VmProviderKeyName[];
  // Why: People who press "Check now" together ask the provider once, and a result from just now is reused.
  checkNow(name: VmProviderKeyName, signal?: AbortSignal): Promise<VmProviderCheckRow | null>;
  checkVmProviderKey(
    name: VmProviderKeyName,
    signal: AbortSignal,
  ): Promise<VmProviderCheckResult | null>;
  runVmProviderCheck(
    name: VmProviderKeyName,
    signal?: AbortSignal,
  ): Promise<VmProviderCheckRow | null>;
  runVmProviderChecks(signal?: AbortSignal): Promise<void>;
};

export function createVmProviderChecks(options: VmProviderChecksOptions): VmProviderChecks {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? VM_PROVIDER_CHECK_TIMEOUT_MS;
  const canCheck = (name: string) => Object.hasOwn(options.checks, name);

  async function checkVmProviderKey(name: VmProviderKeyName, signal: AbortSignal) {
    const check = canCheck(name) ? options.checks[name] : undefined;
    if (check === undefined) return null;
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const late = Promise.withResolvers<VmProviderCheckResult | null>();
    const onAbort = () => {
      const message = `The ${name} check did not finish within ${timeoutMs / 1000} s.`;
      late.resolve({
        state: "unreachable",
        message,
        facts: [{ name: "key", text: message, level: "error" }],
      });
    };
    if (bounded.aborted) onAbort();
    bounded.addEventListener("abort", onAbort, { once: true });
    try {
      return await Promise.race([check(bounded), late.promise]);
    } finally {
      bounded.removeEventListener("abort", onAbort);
    }
  }

  async function runVmProviderCheck(
    name: VmProviderKeyName,
    signal = new AbortController().signal,
  ) {
    const key = () => {
      if (name.startsWith("network:"))
        return options.networkRevision?.(name.slice("network:".length)) ?? name;
      return vmProviderTokenStatus(options.home, name) === "readable"
        ? readVmProviderToken(options.home, name, false)
        : null;
    };
    await refreshStoredSecrets();
    const checked = await key();
    if (checked === null) {
      await options.db.run((q) => deleteVmProviderCheckSteps(q, name));
      return null;
    }
    const result = await checkVmProviderKey(name, signal);
    if (result === null) return null;
    const previous = await options.db.run((q) => vmProviderCheckSteps(q, name));
    // Invariant: A late check must not replace the result for a different or deleted key.
    await refreshStoredSecrets();
    if (!canCheck(name) || (await key()) !== checked) return null;
    return saveVmProviderCheck(options.db, name, result, now(), previous);
  }

  async function runVmProviderChecks(signal?: AbortSignal) {
    for (const name of Object.keys(options.checks)) {
      if (signal?.aborted) return;
      await runVmProviderCheck(name, signal);
    }
  }

  const running = new Map<VmProviderKeyName, Promise<VmProviderCheckRow | null>>();
  function checkNow(name: VmProviderKeyName, signal?: AbortSignal) {
    const same = running.get(name);
    if (same) return same;
    const check = (async () => {
      const stored = await options.db.run((q) => vmProviderCheckSteps(q, name));
      if (stored !== null && now() - stored.checkedAt < VM_PROVIDER_CHECK_REUSE_MS) return stored;
      return runVmProviderCheck(name, signal);
    })().finally(() => running.delete(name));
    running.set(name, check);
    return check;
  }

  return {
    names: Object.keys(options.checks),
    checkNow,
    checkVmProviderKey,
    runVmProviderCheck,
    runVmProviderChecks,
  };
}

export async function saveVmProviderCheck(
  db: Db,
  name: VmProviderKeyName,
  result: VmProviderCheckResult,
  at: number,
  prior?: VmProviderCheckRow | null,
): Promise<VmProviderCheckRow> {
  const previous = prior === undefined ? await db.run((q) => vmProviderCheckSteps(q, name)) : prior;
  const works = result.state === "working" || result.state === "limited";
  const row: VmProviderCheckRow = {
    name,
    ...result,
    checkedAt: at,
    lastWorkingAt: works ? at : (previous?.lastWorkingAt ?? null),
  };
  await db.run((q) => putVmProviderCheckSteps(q, row));
  if (previous?.state !== row.state)
    journal(`vm provider key ${name}: ${previous?.state ?? "unchecked"} -> ${row.state}`);
  return row;
}
