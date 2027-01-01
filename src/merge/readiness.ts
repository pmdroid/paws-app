import type {
  ChangeState,
  HostCheck,
  OpenThread,
  CiCheckState,
  CiCheck,
  WaitingCiCheck,
  MainCi,
  OwnComment,
  Readiness,
} from "../plugins";
export type {
  CiCheckState,
  CiCheck,
  WaitingCiCheck,
  FailedCheck,
  MainCi,
  PullReview,
  PullMergeable,
  OwnComment,
  Readiness,
  PullCi,
} from "../plugins";
/* Why: `publishedAt` is when Paws published this head. */
export type CiQuestion = Readonly<{ state: ChangeState; publishedAt: number | null; now: number }>;

export const UNREADABLE: Readiness = {
  outcome: "blocked",
  why: "unreadable",
  message: "could not read GitHub CI and review threads",
};

const PULL_RUN_WAIT_MS = 10 * 60_000;
const NO_CI_WAIT_MS = 5 * 60_000;

const green = (check: HostCheck) => check.state === "passed" || check.state === "skipped";
const failing = (check: HostCheck) => check.state === "failed";
const names = (checks: readonly { name: string }[]) => checks.map((check) => check.name);
const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());

export function withoutOwnThreads(state: ChangeState, own: OwnComment | undefined): ChangeState {
  const { openThreads } = state;
  if (!own || !openThreads.known) return state;
  const isOwn = ({ comments }: OpenThread) =>
    comments.known &&
    comments.value.length > 0 &&
    comments.value.every(({ author, body }) => own({ author: author?.login ?? null, body }));
  return {
    ...state,
    openThreads: { known: true, value: openThreads.value.filter((thread) => !isOwn(thread)) },
  };
}

/* Invariant: This says only whether CI and the threads allow a merge. `decideMerge` asks for everything else too. */
export function readinessOf({ state, publishedAt, now }: CiQuestion): Readiness {
  const { change, checks, missingRuns, baseChecks, openThreads, rules } = state;
  if (change.state !== "open")
    return { outcome: "blocked", why: "closed", message: "pull request is no longer open" };
  if (
    !checks.known ||
    !missingRuns.known ||
    !baseChecks.known ||
    !openThreads.known ||
    !rules.known
  )
    return UNREADABLE;
  const all = checks.value;
  const required = new Set(rules.value.requiredChecks);
  const forWait = () => all.map((check) => waitingCheck(check, required));
  const ci = judgeChecks(all, baseChecks.value, required, change.base.branch, publishedAt, now);
  if (ci.outcome === "ci_failed")
    return ci.waitingChecks ? { ...ci, checksForWait: forWait() } : ci;
  const missing = missingRuns.value;
  if (missing.length > 0) {
    const waiting: Readiness = {
      outcome: "pending",
      message: ci.outcome === "pending" ? ci.message : `Waiting for checks: ${missing.join(", ")}.`,
      checks: forWait(),
    };
    const dueAt = Math.max(publishedAt ?? change.createdAt, change.createdAt) + PULL_RUN_WAIT_MS;
    if (now < dueAt)
      return { ...waiting, ...(ci.noChecks ? { noChecks: true } : {}), pullRunDueAt: dueAt };
    return {
      ...waiting,
      message: `CI didn't report: GitHub started no pull_request run of ${missing.join(", ")} for ${change.head.commit.slice(0, 7)} within 10 min. Push again or re-run CI.`,
      pullRunMissing: true,
    };
  }
  if (ci.outcome !== "ready") return { ...ci, outcome: "pending", checks: forWait() };
  const passed = all.map(({ name, state: result, url }) => ({
    name,
    conclusion: conclusion(result),
    url,
  }));
  const main = mainCi(baseChecks.value);
  const open = openThreads.value;
  if (open.length > 0)
    return {
      outcome: "pending",
      message: `Waiting for ${open.length} unresolved review thread${open.length === 1 ? "" : "s"}: ${open.map((thread) => thread.url).join(" ")}`,
      unresolvedThreads: open.length,
      checks: forWait(),
      passed,
      ...(main ? { main } : {}),
    };
  return {
    outcome: "ready",
    message:
      all.length === 0
        ? ci.message
        : `CI passed and all review threads are resolved.${notes(all, required)}`,
    passed,
    ...(main ? { main } : {}),
  };
}

function judgeChecks(
  all: readonly HostCheck[],
  baseChecks: readonly HostCheck[],
  required: ReadonlySet<string>,
  baseBranch: string,
  publishedAt: number | null,
  now: number,
): Readiness {
  const checks = all.filter((check) => !optional(check, required, all));
  const reported = new Set(names(all));
  const unreported = [...required].filter((name) => !reported.has(name));
  const failed = checks.filter(failing);
  if (failed.length > 0) {
    const waitingChecks = [
      ...checks
        .filter((check) => !green(check) && !failing(check))
        .map(({ name, url }) => ({ name, url })),
      ...unreported.map((name) => ({ name, url: null })),
    ];
    const failedOnBase = new Set(names(baseChecks.filter(failing)));
    return {
      outcome: "ci_failed",
      message: waitingChecks.length
        ? `CI failed: ${names(failed).join(", ")}; waiting for ${names(waitingChecks).join(", ")} to finish (up to 20 min)`
        : "CI failed on the candidate commit",
      ...(waitingChecks.length ? { waitingChecks } : {}),
      failedChecks: failed.map(({ name, url }) => ({
        name,
        url,
        failsOnBase: failedOnBase.has(name),
      })),
      failedRuns: new Map(
        all.flatMap((check) =>
          failing(check) && check.run ? [[check.name, check.run] as const] : [],
        ),
      ),
      ...(onlyCancelled(failed) ? { onlyCancelled: true as const } : {}),
    };
  }
  if (checks.length === 0 && required.size === 0) {
    const dueAt =
      all.length === 0 && baseChecks.length === 0 && publishedAt !== null && publishedAt <= now
        ? publishedAt + NO_CI_WAIT_MS
        : null;
    if (dueAt !== null && now >= dueAt)
      return {
        outcome: "ready",
        message: `No CI on this repository: no checks on the candidate or on ${baseBranch}, and none required.`,
      };
    return {
      outcome: "pending",
      missingChecks: ["any CI check"],
      noChecks: true,
      message: "Waiting for CI on the candidate commit.",
      ...(dueAt === null ? {} : { recheckAt: dueAt }),
    };
  }
  const waiting = new Set([...unreported, ...names(checks.filter((check) => !green(check)))]);
  if (waiting.size > 0)
    return {
      outcome: "pending",
      ...(unreported.length ? { missingChecks: unreported } : {}),
      message: `Waiting for checks: ${[...waiting].sort().join(", ")}.${notes(all, required)}`,
    };
  return { outcome: "ready", message: `CI passed.${notes(all, required)}` };
}

function optional(
  check: HostCheck,
  required: ReadonlySet<string>,
  all: readonly HostCheck[],
): boolean {
  if (required.has(check.name)) return false;
  if (required.size > 0) return true;
  return check.thirdParty && all.some((other) => !other.thirdParty);
}

function notes(all: readonly HostCheck[], required: ReadonlySet<string>): string {
  const skipped = all.filter((check) => check.state === "skipped").length;
  const notGreen = all.filter((check) => optional(check, required, all) && !green(check));
  const failed = names(notGreen.filter(failing)).sort();
  const running = names(notGreen.filter((check) => !failing(check))).sort();
  return [
    skipped > 0
      ? ` ${skipped} skipped ${skipped === 1 ? "check counts" : "checks count"} as passed.`
      : "",
    failed.length > 0
      ? ` ${failed.join(", ")} failed and ${failed.length === 1 ? "isn't" : "aren't"} required.`
      : "",
    running.length > 0
      ? ` ${running.join(", ")} ${running.length === 1 ? "is" : "are"} still running and ${running.length === 1 ? "isn't" : "aren't"} required.`
      : "",
  ].join("");
}

function onlyCancelled(failed: readonly HostCheck[]): boolean {
  const cancelled = failed.filter((check) => check.cancelled);
  return (
    cancelled.length > 0 &&
    failed.every(
      (check) => check.cancelled || cancelled.some((cause) => ranAfterInSameRun(check, cause)),
    )
  );
}

function ranAfterInSameRun(check: HostCheck, cause: HostCheck): boolean {
  return (
    cause.run !== null &&
    cause.run.runId === check.run?.runId &&
    check.startedAt !== null &&
    cause.completedAt !== null &&
    check.startedAt >= cause.completedAt
  );
}

function mainCi(checks: readonly HostCheck[]): MainCi | undefined {
  if (checks.length === 0) return undefined;
  if (checks.some(failing)) return "failed";
  return checks.every(green) ? "green" : "pending";
}

function conclusion(state: HostCheck["state"]): string {
  if (state === "passed") return "SUCCESS";
  if (state === "failed") return "FAILURE";
  return state === "skipped" ? "SKIPPED" : "";
}

function shownState({ state }: HostCheck): CiCheckState {
  return state === "queued" || state === "unknown" ? "running" : state;
}

export function shownCheck(check: HostCheck, logTail: string | null = null): CiCheck {
  return {
    name: check.name,
    state: shownState(check),
    url: check.url,
    startedAt: iso(check.startedAt),
    completedAt: iso(check.completedAt),
    logTail,
    logSource: logTail === null ? null : "actions",
  };
}

function waitingCheck(check: HostCheck, required: ReadonlySet<string>): WaitingCiCheck {
  const queued =
    check.state === "queued" || (check.state === "unknown" && check.startedAt === null);
  return {
    ...shownCheck(check),
    ...(queued ? { state: "queued" } : {}),
    required: required.has(check.name),
  };
}
