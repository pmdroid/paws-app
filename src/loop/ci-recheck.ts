import { ciPattern, type CiResult } from "../closeout-spec";
import type { FailedCiCheck } from "../merge";
import type { HostCheck, HostRun } from "../plugins";
import type { ChangeCi } from "./change-ci";

export const CI_RECHECK_BACKSTOP_MS = 15 * 60_000;
export const CI_RECHECK_WAIT_MS = 45 * 60_000;
const MOVED_REREAD_MS = 2_000;
const MOVED_REREADS = 5;

export type CiMapping = { id: string; ci: string };

export type CiRecheck =
  | { kind: "check"; fromCi: CiResult[] }
  | { kind: "ci-failed"; checks: FailedCiCheck[] }
  | { kind: "conflict" };

export async function ciForRecheck(input: {
  mappings: readonly CiMapping[];
  read: () => Promise<{ ci: ChangeCi; conflicts: boolean }>;
  runs?: () => Promise<readonly HostRun[]>;
  sleep: (ms: number) => Promise<void>;
  waitForDelivery?: (ms: number) => Promise<void>;
  now: () => number;
  pollMs?: number;
  maxWaitMs?: number;
  onWait?: (message: string) => void;
}): Promise<CiRecheck> {
  if (input.mappings.length === 0) return { kind: "check", fromCi: [] };
  const deadline = input.now() + (input.maxWaitMs ?? CI_RECHECK_WAIT_MS);
  let previous = "";
  let movedReads = 0;
  for (;;) {
    const { ci, conflicts } = await input.read();
    if (conflicts) return { kind: "conflict" };
    if (ci.state === "green")
      return {
        kind: "check",
        fromCi: fromGreenCi(input.mappings, ci.checks, (await input.runs?.()) ?? []),
      };
    if (ci.state === "failed") return { kind: "ci-failed", checks: ci.failedChecks };
    const now = input.now();
    if (ci.state === "unknown" && ci.retryAt !== undefined && now < deadline) {
      await input.sleep(Math.max(0, ci.retryAt - now));
      continue;
    }
    // Why: The host can show the pull request's old head for a moment after Paws pushed this one.
    if (ci.state === "unknown" && ci.moved && movedReads < MOVED_REREADS) {
      movedReads += 1;
      await input.sleep(MOVED_REREAD_MS);
      continue;
    }
    if (ci.state === "unknown" || now >= deadline) return { kind: "check", fromCi: [] };
    if (ci.message !== previous) input.onWait?.(ci.message);
    previous = ci.message;
    await (input.waitForDelivery ?? input.sleep)(
      Math.min(input.pollMs ?? CI_RECHECK_BACKSTOP_MS, deadline - now),
    );
  }
}

export function fromGreenCi(
  mappings: readonly CiMapping[],
  checks: readonly HostCheck[],
  runs: readonly HostRun[] = [],
): CiResult[] {
  return mappings.flatMap((mapping) => {
    const pattern = ciPattern(mapping.ci);
    const matched = checks.filter((check) => pattern.test(check.name));
    if (matched.length === 0 || matched.some(({ state }) => state !== "passed")) return [];
    const linked = matched.find(({ url }) => url !== null);
    const run = runs.find((one) => one.run.runId === linked?.run?.runId);
    return [
      {
        id: mapping.id,
        run: run?.url ?? linked?.url ?? null,
        checks: matched.map(({ name, url }) => ({ name, conclusion: "success", url })),
      },
    ];
  });
}
