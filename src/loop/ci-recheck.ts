import { ciPattern, type CiResult } from "../closeout-spec";
import { isTransient } from "../core";
import { RepositoryUnavailableError } from "../git";
import type { FailedCiCheck } from "../merge";
import type { HostCheck, HostRun } from "../plugins";
import { CI_TEST_SHARDS, type CandidateCiResult } from "./candidate-ci";
import type { ChangeCi } from "./change-ci";

export const CI_RECHECK_BACKSTOP_MS = 15 * 60_000;
export const CI_RECHECK_WAIT_MS = 45 * 60_000;
export const CANDIDATE_CI_POLL_MS = 30_000;
const MOVED_REREAD_MS = 2_000;
const MOVED_REREADS = 5;

type CandidateTest =
  | { kind: "ci"; ci: CiResult }
  | { kind: "local"; reason: string; unread?: true }
  | { kind: "unreported"; reason: string };

export async function testFromCandidateCi(input: {
  id: string;
  head: string;
  read: (after?: HostRun) => Promise<CandidateCiResult>;
  rerun?: ((run: HostRun, reason: string) => Promise<boolean>) | undefined;
  assertCurrent?: () => Promise<void>;
  deferred?: boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  pollMs?: number;
  maxWaitMs?: number;
}): Promise<CandidateTest> {
  const wait = input.maxWaitMs ?? CI_RECHECK_WAIT_MS;
  let deadline = input.now() + wait;
  let after: HostRun | undefined;
  for (;;) {
    await input.assertCurrent?.();
    let unread: string | undefined;
    let retryAt: number | undefined;
    const result = await input.read(after).catch((error: unknown): CandidateCiResult => {
      if (error instanceof RepositoryUnavailableError && error.retryAt === undefined) throw error;
      if (error instanceof RepositoryUnavailableError) retryAt = error.retryAt;
      const reason = error instanceof Error ? error.message : String(error);
      if (retryAt === undefined && !isTransient(error)) return { state: "unusable", reason };
      unread = reason;
      return { state: "pending" };
    });
    if (result.state === "passed" || result.state === "failed") {
      const { url } = result.run;
      const checks =
        result.state === "passed"
          ? CI_TEST_SHARDS.map((name) => ({ name, conclusion: "success", url }))
          : result.jobs.map((name) => ({ name, conclusion: "failure", url }));
      return { kind: "ci", ci: { id: input.id, run: url, checks } };
    }
    if (result.state === "interrupted" && input.rerun) {
      if (after || !(await input.rerun(result.run, result.reason)))
        return { kind: "local", reason: result.reason };
      after = result.run;
      deadline = input.now() + wait;
      continue;
    }
    if (result.state === "unusable" || result.state === "interrupted")
      return { kind: input.deferred && !after ? "unreported" : "local", reason: result.reason };
    if (input.now() >= deadline && input.deferred && !after) {
      const limit = `${Math.max(1, Math.round(wait / 60_000))} min`;
      const reason = `CI didn't report ${input.id} for ${input.head.slice(0, 7)} within ${limit}; push again or retry`;
      return { kind: "unreported", reason };
    }
    if (input.now() >= deadline && unread !== undefined)
      return { kind: "local", reason: `CI could not be read: ${unread}`, unread: true };
    if (input.now() >= deadline) return { kind: "local", reason: "CI did not finish in time" };
    const now = input.now();
    const pollMs = input.pollMs ?? CANDIDATE_CI_POLL_MS;
    const waitMs =
      retryAt !== undefined
        ? Math.min(Math.max(pollMs, retryAt - now), Math.max(0, deadline - now))
        : pollMs;
    await input.sleep(waitMs);
  }
}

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
