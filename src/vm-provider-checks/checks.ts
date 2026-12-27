import {
  readTailscaleAuthKey,
  readVmProviderToken,
  tailscaleAuthKeyStatus,
  vmProviderTokenStatus,
} from "../config";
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

export type VmProviderCheckResult = {
  state: VmProviderCheckState;
  message: string;
  facts: VmProviderFact[];
};

export type VmProviderKeyCheck = (signal: AbortSignal) => Promise<VmProviderCheckResult>;

/* Why: Null means this key has nothing to check now, such as a pasted Tailscale auth key that only
 * a VM join can test, so no result is saved.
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
};

export type VmProviderChecks = {
  canCheck(name: string): boolean;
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
      const tailscale = name === "tailscale";
      const status = tailscale
        ? tailscaleAuthKeyStatus(options.home)
        : vmProviderTokenStatus(options.home, name);
      if (status !== "readable") return null;
      return tailscale
        ? readTailscaleAuthKey(options.home, false)
        : readVmProviderToken(options.home, name, false);
    };
    await refreshStoredSecrets();
    const checked = key();
    if (checked === null) {
      await options.db.run((q) => deleteVmProviderCheckSteps(q, name));
      return null;
    }
    const result = await checkVmProviderKey(name, signal);
    if (result === null) return null;
    const previous = await options.db.run((q) => vmProviderCheckSteps(q, name));
    // Invariant: A late check must not replace the result for a different or deleted key.
    await refreshStoredSecrets();
    if (!canCheck(name) || key() !== checked) return null;
    return saveVmProviderCheck(options.db, name, result, now(), previous);
  }

  async function runVmProviderChecks(signal?: AbortSignal) {
    for (const name of Object.keys(options.checks)) {
      if (signal?.aborted) return;
      await runVmProviderCheck(name, signal);
    }
  }

  return { canCheck, checkVmProviderKey, runVmProviderCheck, runVmProviderChecks };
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
