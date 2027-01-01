import { logTail } from "../core";
import { RepositoryUnavailableError } from "../git";
import type { FailedCiCheck } from "../merge";
import type { ChangeRef, ChangeState, CodeHost, HostCall, HostCheck } from "../plugins";

export type ChangeCi =
  | { state: "green"; checks: readonly HostCheck[] }
  | { state: "pending"; message: string }
  | { state: "failed"; failedChecks: FailedCiCheck[] }
  | { state: "unknown"; message: string; retryAt?: number; moved?: true };

type Judged =
  | Exclude<ChangeCi, { state: "failed" }>
  | { state: "failed"; checks: HostCheck[]; onBase: ReadonlySet<string> };

const NO_CHECKS_AFTER_MS = 5 * 60_000;
const MISSING_RUN_AFTER_MS = 10 * 60_000;

const unknown = (message: string, retryAt?: number) =>
  ({ state: "unknown", message, ...(retryAt === undefined ? {} : { retryAt }) }) as const;
const names = (checks: readonly HostCheck[]) => checks.map(({ name }) => name).sort();
const areNot = (count: number) => (count === 1 ? "isn't" : "aren't");

/* Invariant: Only a passed or skipped check counts as green. A queued, running or unknown one is waited for. */
const green = ({ state }: HostCheck) => state === "passed" || state === "skipped";

export async function readChangeCi(
  host: CodeHost,
  change: ChangeRef,
  head: string,
  now: number,
  call?: HostCall,
): Promise<{ ci: ChangeCi; conflicts: boolean }> {
  const read = await host.state(change, head, call);
  if (read.outcome === "head_moved") {
    const message = `the pull request moved from ${head.slice(0, 7)} to ${read.head.slice(0, 7)}`;
    return { ci: { ...unknown(message), moved: true }, conflicts: false };
  }
  const state = read.outcome === "ready" ? read.state : null;
  const conflicts = state?.merges.known === true && state.merges.value === "conflict";
  const judged =
    read.outcome === "ready" ? judgeChangeCi(read.state, now) : unknown(read.message, read.retryAt);
  if (judged.state === "unknown" && judged.retryAt === undefined) {
    // Why: An unknown answer doesn't say whether the host is down, and a job waits out an outage.
    const reached = await host.changes.read(change, call);
    if (reached.state === "unavailable" && reached.retryAt === undefined)
      throw new RepositoryUnavailableError(reached.message);
    if (reached.state === "unavailable")
      return { ci: unknown(judged.message, reached.retryAt), conflicts };
  }
  if (judged.state !== "failed") return { ci: judged, conflicts };
  const failedChecks: FailedCiCheck[] = [];
  for (const { name, url, run } of judged.checks) {
    const log = run && (await host.checkLogs?.(change.repository, run, call));
    failedChecks.push({
      name,
      url,
      failsOnBase: judged.onBase.has(name),
      logTail: log?.state === "ready" ? logTail(log.value) || null : null,
    });
  }
  return { ci: { state: "failed", failedChecks }, conflicts };
}

export function judgeChangeCi(state: ChangeState, now: number): Judged {
  const { checks, rules, baseChecks, missingRuns } = state;
  if (!checks.known) return unknown(checks.reason, checks.retryAt);
  if (!rules.known) return unknown(rules.reason, rules.retryAt);
  const all = checks.value.filter((check) => check.name !== "Paws");
  const required = new Set(rules.value.requiredChecks.filter((name) => name !== "Paws"));
  const ownCi = all.some(({ thirdParty }) => !thirdParty);
  const counts = (check: HostCheck) =>
    required.has(check.name) || (required.size === 0 && !(check.thirdParty && ownCi));
  const counted = all.filter(counts);
  const failed = counted.filter((check) => check.state === "failed");
  if (failed.length > 0) {
    const onBase = baseChecks.known ? baseChecks.value : [];
    return {
      state: "failed",
      checks: failed,
      onBase: new Set(names(onBase.filter((check) => check.state === "failed"))),
    };
  }
  if (all.length === 0 && required.size === 0) {
    const withoutCi = baseChecks.known && baseChecks.value.length === 0;
    const pushedAt = state.headPushedAt;
    if (withoutCi && pushedAt !== null && now - pushedAt >= NO_CHECKS_AFTER_MS)
      return { state: "green", checks: [] };
  }
  const missing = missingRuns.known ? missingRuns.value : [];
  const startedBy =
    Math.max(state.headPushedAt ?? 0, state.change.createdAt) + MISSING_RUN_AFTER_MS;
  if (missing.length > 0 && now >= startedBy)
    return {
      state: "pending",
      message: `CI didn't report: no pull request run of ${missing.join(", ")} started within 10 min. Push again or re-run CI.`,
    };
  if (counted.length === 0 && required.size === 0)
    return { state: "pending", message: "Waiting for CI on the candidate commit." };
  const reported = new Set(names(all));
  const waiting = new Set([
    ...[...required].filter((name) => !reported.has(name)),
    ...names(counted.filter((check) => !green(check))),
  ]);
  if (waiting.size === 0) return { state: "green", checks: all };
  const others = all.filter((check) => !counts(check) && !green(check));
  const notes = `${skippedNote(all)}${notRequiredNote(others)}`;
  return {
    state: "pending",
    message: `Waiting for checks: ${[...waiting].sort().join(", ")}.${notes}`,
  };
}

function skippedNote(checks: readonly HostCheck[]): string {
  const skipped = checks.filter(({ state }) => state === "skipped").length;
  if (skipped === 0) return "";
  return ` ${skipped} skipped ${skipped === 1 ? "check counts" : "checks count"} as passed.`;
}

function notRequiredNote(checks: readonly HostCheck[]): string {
  const failed = names(checks.filter(({ state }) => state === "failed"));
  const running = names(checks.filter(({ state }) => state !== "failed"));
  return [
    failed.length > 0 ? ` ${failed.join(", ")} failed and ${areNot(failed.length)} required.` : "",
    running.length > 0
      ? ` ${running.join(", ")} ${running.length === 1 ? "is" : "are"} still running and ${areNot(running.length)} required.`
      : "",
  ].join("");
}
