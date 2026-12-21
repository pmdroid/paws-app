import { ciPattern, type CiResult } from "../closeout-spec";
import { isTransient } from "../core";
import {
  CI_TEST_SHARDS,
  GitHubWorkspaceFault,
  isGitHubWorkspaceFault,
  githubRateLimitResetAt,
  type CandidateCiResult,
  type PassedCheck,
  type PullCi,
  type PullMergeable,
} from "../github";
import type { FailedCiCheck } from "../merge";

export const CI_RECHECK_BACKSTOP_MS = 15 * 60_000;
export const CI_RECHECK_WAIT_MS = 45 * 60_000;
export const CANDIDATE_CI_POLL_MS = 30_000;

type CandidateTest =
  | { kind: "ci"; ci: CiResult }
  | { kind: "local"; reason: string; unread?: true }
  | { kind: "unreported"; reason: string };

export async function testFromCandidateCi(input: {
  id: string;
  head: string;
  read: (after?: { run: number; attempt: number }) => Promise<CandidateCiResult>;
  rerun?: (run: number, reason: string) => Promise<boolean>;
  assertCurrent?: () => Promise<void>;
  deferred?: boolean;
  runUrl: (run: number) => string;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  pollMs?: number;
  maxWaitMs?: number;
}): Promise<CandidateTest> {
  const wait = input.maxWaitMs ?? CI_RECHECK_WAIT_MS;
  let deadline = input.now() + wait;
  let after: { run: number; attempt: number } | undefined;
  for (;;) {
    await input.assertCurrent?.();
    let unread: string | undefined;
    let rateLimitResetAt: number | null = null;
    const result = await input.read(after).catch((error: unknown): CandidateCiResult => {
      if (isGitHubWorkspaceFault(error, true)) throw new GitHubWorkspaceFault(error);
      rateLimitResetAt = githubRateLimitResetAt(error, input.now());
      const reason = error instanceof Error ? error.message : String(error);
      if (rateLimitResetAt === null && !isTransient(error)) return { state: "unusable", reason };
      unread = reason;
      return { state: "pending" };
    });
    if (result.state === "passed" || result.state === "failed") {
      const run = input.runUrl(result.run);
      const url = result.state === "failed" ? `${run}/attempts/${result.attempt}` : run;
      const checks =
        result.state === "passed"
          ? CI_TEST_SHARDS.map((name) => ({ name, conclusion: "success", url }))
          : result.jobs.map((name) => ({ name, conclusion: "failure", url }));
      return { kind: "ci", ci: { id: input.id, run: url, checks } };
    }
    if (result.state === "interrupted" && input.rerun) {
      if (after || !(await input.rerun(result.run, result.reason)))
        return { kind: "local", reason: result.reason };
      after = result;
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
      rateLimitResetAt !== null
        ? Math.min(Math.max(pollMs, rateLimitResetAt - now), Math.max(0, deadline - now))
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
  read: () => Promise<PullCi>;
  conflicts?: () => Promise<boolean>;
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
  for (;;) {
    if (await input.conflicts?.()) return { kind: "conflict" };
    const ci = await input.read();
    if (ci.state === "green")
      return { kind: "check", fromCi: fromGreenCi(input.mappings, ci.checks) };
    if (ci.state === "failed") return { kind: "ci-failed", checks: ci.failedChecks };
    const now = input.now();
    if (ci.state === "unknown" && ci.rateLimitResetAt !== undefined && now < deadline) {
      await input.sleep(Math.max(0, ci.rateLimitResetAt - now));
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

export function conflictsAt(read: PullMergeable | null, head: string): boolean {
  return read !== null && read.open && read.head === head && read.merges === "conflict";
}

export function fromGreenCi(
  mappings: readonly CiMapping[],
  checks: readonly PassedCheck[],
): CiResult[] {
  return mappings.flatMap((mapping) => {
    const pattern = ciPattern(mapping.ci);
    const matched = checks.filter((check) => pattern.test(check.name));
    if (matched.length === 0 || matched.some((check) => check.conclusion !== "SUCCESS")) return [];
    return [
      {
        id: mapping.id,
        run: runUrl(matched.find((check) => check.url !== null)?.url ?? null),
        checks: matched.map((check) => ({
          name: check.name,
          conclusion: check.conclusion.toLowerCase(),
          url: check.url,
        })),
      },
    ];
  });
}

function runUrl(url: string | null): string | null {
  if (url === null) return null;
  const run = /^(https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+)(?:\/job\/\d+.*)?$/.exec(
    url,
  );
  return run?.[1] ?? url;
}
