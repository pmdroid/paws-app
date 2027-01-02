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
  if (change.state !== "open") return { outcome: "blocked", why: "closed" };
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
  const ci = judgeChecks(all, baseChecks.value, required, publishedAt, now);
  if (ci.outcome === "ci_failed")
    return ci.waitingChecks ? { ...ci, checksForWait: forWait() } : ci;
  const missing = missingRuns.value;
  if (missing.length > 0) {
    const waiting: Readiness = { outcome: "pending", checks: forWait() };
    const dueAt = Math.max(publishedAt ?? change.createdAt, change.createdAt) + PULL_RUN_WAIT_MS;
    if (now >= dueAt)
      return {
        ...waiting,
        pullRunMissing: { workflows: [...missing], head: change.head.commit },
      };
    const { noChecks, waitingFor = [...missing], beside } = ci;
    return {
      ...waiting,
      ...(noChecks ? { noChecks } : { waitingFor, ...(beside ? { beside } : {}) }),
      pullRunDueAt: dueAt,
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
      unresolvedThreads: open.length,
      threads: open.map((thread) => thread.url),
      checks: forWait(),
      passed,
      ...(main ? { main } : {}),
    };
  return {
    outcome: "ready",
    passed,
    ...(main ? { main } : {}),
  };
}

function judgeChecks(
  all: readonly HostCheck[],
  baseChecks: readonly HostCheck[],
  required: ReadonlySet<string>,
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
    if (dueAt !== null && now >= dueAt) return { outcome: "ready" };
    return {
      outcome: "pending",
      missingChecks: ["any CI check"],
      noChecks: true,
      ...(dueAt === null ? {} : { recheckAt: dueAt }),
    };
  }
  const waiting = new Set([...unreported, ...names(checks.filter((check) => !green(check)))]);
  if (waiting.size > 0)
    return {
      outcome: "pending",
      ...(unreported.length ? { missingChecks: unreported } : {}),
      waitingFor: [...waiting].sort(),
      beside: besideOf(all, required),
    };
  return { outcome: "ready" };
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

function besideOf(
  all: readonly HostCheck[],
  required: ReadonlySet<string>,
): NonNullable<Readiness["beside"]> {
  const notGreen = all.filter((check) => optional(check, required, all) && !green(check));
  return {
    skipped: all.filter((check) => check.state === "skipped").length,
    failed: names(notGreen.filter(failing)).sort(),
    running: names(notGreen.filter((check) => !failing(check))).sort(),
  };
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
