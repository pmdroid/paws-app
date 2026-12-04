import type { CiResult } from "../closeout-spec";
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

/** How often a merge-queue re-check reads CI again while it waits, and for how long at most. */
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

/** A Closeout command check and the CI check names that run the same command (`ci:`). */
export type CiMapping = { id: string; ci: string };

/**
 * What a merge-queue re-check of a head does about CI. `check` runs Closeout with `fromCi`
 * taken from green CI (empty when nothing maps or CI could not tell). `ci-failed` sends the
 * item to a CI fix round instead of running the checks. `conflict` means the pull request
 * conflicts with its base, so GitHub runs no CI on it and the item goes back for the conflict.
 */
export type CiRecheck =
  | { kind: "check"; fromCi: CiResult[] }
  | { kind: "ci-failed"; checks: FailedCiCheck[] }
  | { kind: "conflict" };

/**
 * Reads CI on the pull request's head for a merge-queue re-check. Green CI gives each mapped
 * check its result; pending CI is waited for, up to `maxWaitMs`; failed CI goes to the CI fix.
 * When GitHub cannot say, or the head is not the pull request's, the checks run as before.
 * Before each CI read, `conflicts` says whether the pull request conflicts with its base; GitHub
 * runs no `pull_request` workflow then, so waiting would only reach the deadline (PAS-990).
 */
export async function ciForRecheck(input: {
  mappings: readonly CiMapping[];
  read: () => Promise<PullCi>;
  /** True only when GitHub reports a conflict; unknown or unreadable keeps waiting for CI. */
  conflicts?: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  waitForDelivery?: (ms: number) => Promise<void>;
  now: () => number;
  pollMs?: number;
  maxWaitMs?: number;
  /** Called with each new reason the re-check is waiting. */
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

/** Whether GitHub reports the open pull request at `head` as conflicting with its base. */
export function conflictsAt(read: PullMergeable | null, head: string): boolean {
  return read !== null && read.open && read.head === head && read.merges === "conflict";
}

/**
 * The mapped checks green CI covers. A mapping takes CI's result when at least one check
 * matches its pattern and every match succeeded; a skipped or neutral match runs the check.
 */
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

/** A `ci:` value as a whole-name match, where `*` is any text. */
export function ciPattern(ci: string): RegExp {
  const escaped = ci
    .trim()
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`);
}

/** The Actions workflow run of a job's page, or the page itself. */
function runUrl(url: string | null): string | null {
  if (url === null) return null;
  const run = /^(https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+)(?:\/job\/\d+.*)?$/.exec(
    url,
  );
  return run?.[1] ?? url;
}
