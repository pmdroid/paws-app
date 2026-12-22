import { dashboardIssuePath } from "../dashboard-links";
import {
  RUNTIME_LIMITS,
  STALE_AFTER_MS,
  type Evidence,
  type GetWorkChecksResult,
  type GetWorkEventsResult,
  MAX_QUESTION_OPTIONS,
  type QuestionSummary,
  type WorkDetail,
  type WorkSummary,
} from "./contract";
import type {
  IssueDetail,
  QuestionFacts,
  StatusCheckFacts,
  StatusEventFacts,
  StatusVerdictFacts,
  WorkFacts,
} from "./reader";

type Execution = WorkSummary["execution"];
type Wait = NonNullable<WorkSummary["wait"]>;
type CheckOutcome = GetWorkChecksResult["attempts"][number]["checks"][number]["outcome"];

const FINISHED = new Set(["merged", "completed", "stopped"]);
const IN_FLIGHT = new Set(["running", "verifying"]);

export function clip(text: string, max: number = RUNTIME_LIMITS.maxTextChars): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export const REDACTED = "[redacted]";
/** Paws access and refresh tokens, and the unprefixed 32-byte secrets such as sign-in codes. */
const PAWS_TOKEN =
  /(?<![A-Za-z0-9_-])(?:paws(?:at|rt)_[A-Za-z0-9_-]{49}|[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g;

export function redactTokens(text: string): string {
  return text.replace(PAWS_TOKEN, REDACTED);
}

export function untrustedText(text: string): string {
  return clip(redactTokens(text));
}

export function questionOf(question: QuestionFacts): QuestionSummary {
  return {
    id: question.id,
    work_id: question.itemId,
    untrusted_title: untrustedText(question.title),
    untrusted_body: untrustedText(question.body),
    untrusted_options: question.options.slice(0, MAX_QUESTION_OPTIONS).map(untrustedText),
    urgency: question.urgency,
    asked_at: iso(question.askedAt) ?? question.askedAt,
    url: dashboardIssuePath(question.itemId),
  };
}

function iso(value: number | string | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function olderThan(at: string | null, now: number, ms: number): boolean {
  if (at === null) return false;
  const time = Date.parse(at);
  return Number.isFinite(time) && now - time > ms;
}

/** `owner/name` of the pull request's or merge queue's repository. */
export function repositoryOf(item: WorkFacts): string | null {
  if (item.mergeQueue?.repository) return item.mergeQueue.repository.toLowerCase();
  const match = item.pr?.url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

/**
 * What Paws can prove about execution. A live runner lease or a claimed job, as the dashboard's
 * `doing` reports them, is the only proof of `executing`. An in-flight engine state without
 * that proof is `unknown`, so a stale `running` row never reads as work in progress.
 */
export function executionOf(item: WorkFacts, now: number): Execution {
  const nowIso = new Date(now).toISOString();
  if (FINISHED.has(item.state)) {
    const at =
      item.pr?.mergedAt ?? (item.stateTimes?.current === null ? item.stateTimes.until : null);
    return {
      state: "finished",
      proof: null,
      runner: null,
      phase: null,
      since: at ?? null,
      evidence: { state: "fresh", observedAt: nowIso },
    };
  }
  const doing = item.doing;
  if (doing === undefined) {
    const waiting = item.queue !== undefined || item.held !== undefined;
    if (waiting && !IN_FLIGHT.has(item.state)) {
      return {
        state: "waiting",
        proof: null,
        runner: null,
        phase: null,
        since: null,
        evidence: { state: "fresh", observedAt: nowIso },
      };
    }
    return {
      state: IN_FLIGHT.has(item.state) ? "unknown" : "not_executing",
      proof: null,
      runner: null,
      phase: null,
      since: null,
      evidence: IN_FLIGHT.has(item.state)
        ? { state: "unknown", observedAt: null, missing: ["execution"] }
        : { state: "fresh", observedAt: nowIso },
    };
  }
  const since = doing.since;
  if (doing.kind === "running") {
    const lastSignal = item.currentPhase?.lastSignalAt ?? null;
    const stale = doing.stalled === true || olderThan(lastSignal, now, STALE_AFTER_MS);
    const evidence: Evidence = stale
      ? { state: "stale", observedAt: lastSignal ?? since }
      : { state: "fresh", observedAt: lastSignal ?? nowIso };
    const runner = doing.runners[0] ?? null;
    return {
      state: "executing",
      proof: runner === null ? "job_claim" : "runner_lease",
      runner,
      phase: doing.phase ?? null,
      since,
      evidence,
    };
  }
  const evidence: Evidence =
    doing.stalled === true
      ? { state: "stale", observedAt: since }
      : { state: "fresh", observedAt: nowIso };
  return {
    state: doing.kind === "idle" ? "not_executing" : "waiting",
    proof: null,
    runner: null,
    phase: null,
    since,
    evidence,
  };
}

const HELD_WAIT: Record<NonNullable<WorkFacts["held"]>["reason"], Wait["kind"]> = {
  blocked: "blocked",
  project: "project",
  reconciling: "other",
  snapshot: "other",
  cap: "cap",
  slot: "slot",
  workspace: "other",
  overlap: "overlap",
  paused: "paused",
};

const HELD_TEXT: Record<NonNullable<WorkFacts["held"]>["reason"], string> = {
  blocked: "Waits for its blocking work to finish.",
  project: "Waits for its project's earlier work.",
  reconciling: "Waits while Paws reconciles it with the tracker.",
  snapshot: "Waits for its repository snapshot.",
  cap: "Waits for the owner's cap of running work.",
  slot: "Waits for a free runner slot.",
  workspace: "Waits for the workspace to be ready.",
  overlap: "Waits for overlapping work to merge first.",
  paused: "Paused by a person.",
};

/** Why the work is not moving, from the facts the dashboard already shows. */
export function waitOf(item: WorkFacts): Wait | null {
  if (FINISHED.has(item.state)) return null;
  const blockers = item.blockers.slice(0, 20);
  if (item.state === "awaiting_input" || item.doing?.kind === "person") {
    return {
      kind: "person",
      text: clip(item.doing?.question ?? "Waits for a person's answer."),
      until: null,
      blockers: [],
    };
  }
  if (item.usageWait !== undefined || item.doing?.kind === "paused") {
    return {
      kind: "quota",
      text: clip(
        `Waits for ${item.usageWait?.agent ?? item.doing?.agent ?? "the agent"}'s usage limit to reset.`,
      ),
      until: iso(item.usageWait?.until ?? item.doing?.until),
      blockers: [],
    };
  }
  if (item.held !== undefined) {
    return {
      kind: HELD_WAIT[item.held.reason],
      text: HELD_TEXT[item.held.reason],
      until: null,
      blockers: item.held.blockers.slice(0, 20),
    };
  }
  const waitingFor = item.queue?.waitingFor;
  if (waitingFor !== undefined) {
    const kind = waitingFor.kind === "slots" ? "slot" : waitingFor.kind;
    return { kind, text: clip(waitingFor.text), until: iso(waitingFor.until), blockers: [] };
  }
  if (item.queue !== undefined || item.doing?.kind === "slot") {
    return {
      kind: "slot",
      text: item.queue
        ? `Number ${item.queue.position} in line; ${item.queue.busySlots} of ${item.queue.totalSlots} slots busy.`
        : "Waits for a free runner slot.",
      until: null,
      blockers: [],
    };
  }
  if (item.state === "merge_queue") {
    if (item.pr?.ci?.state === "pending") {
      return { kind: "ci", text: "Waits for required CI.", until: null, blockers: [] };
    }
    return { kind: "merge", text: "Waits in the merge lane.", until: null, blockers: [] };
  }
  if (blockers.length > 0) {
    return { kind: "blocked", text: "Waits for its blocking work.", until: null, blockers };
  }
  return null;
}

function lastEventAt(item: WorkFacts): string | null {
  const timeline = item.timeline;
  if (!timeline || timeline.length === 0) return null;
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const entry = timeline[index];
    if (entry !== undefined && entry.kind !== "ci_rerun") return entry.at;
  }
  return null;
}

export function summaryOf(item: WorkFacts, now: number): WorkSummary {
  const repository = repositoryOf(item);
  const links: WorkSummary["links"] = [{ label: "Dashboard", href: dashboardIssuePath(item.id) }];
  if (item.pr) links.push({ label: "Pull request", href: item.pr.url });
  if (item.session) links.push({ label: "Session", href: item.session.url });
  return {
    id: item.id,
    title: clip(item.title),
    repository,
    intake: {
      source: item.session ? "linear" : "paws",
      key: item.id,
      receivedAt: item.stateTimes?.since ?? null,
    },
    engine: {
      state: item.state,
      since: lastEventAt(item) ?? item.stateTimes?.since ?? null,
      version: item.version ?? null,
    },
    execution: executionOf(item, now),
    wait: waitOf(item),
    attempt: {
      attempt: item.attempts ?? 0,
      runId: item.runId ?? null,
      branch: item.branch ?? null,
      head: item.pr?.head ?? null,
    },
    pullRequest: item.pr
      ? {
          number: item.pr.number,
          url: item.pr.url,
          state: item.pr.state ?? null,
          ci: item.pr.ci?.state ?? null,
          mergedAt: item.pr.mergedAt ?? null,
        }
      : null,
    links,
  };
}

export function detailOf(detail: IssueDetail, now: number): WorkDetail {
  const item = detail.issue;
  const verdict = latestVerdict(detail.verdicts, item.runId ?? null);
  return {
    ...summaryOf(item, now),
    phase: item.currentPhase
      ? {
          code: item.currentPhase.code,
          text: clip(item.currentPhase.text),
          since: item.currentPhase.since,
          lastSignalAt: item.currentPhase.lastSignalAt,
        }
      : null,
    blocks: detail.blocks.slice(0, 50),
    followUps: detail.followUps.slice(0, 50).map((followUp) => ({
      id: followUp.identifier,
      title: followUp.title === undefined ? null : clip(followUp.title),
      state: followUp.state ?? null,
    })),
    closeout: verdict
      ? {
          decision: verdict.decision,
          attempt: verdict.attempt,
          maxAttempts: verdict.maxAttempts,
          head: verdict.headSha,
          failingCheck: verdict.failingCheck,
        }
      : null,
  };
}

function latestVerdict(
  verdicts: readonly StatusVerdictFacts[],
  runId: string | null,
): StatusVerdictFacts | undefined {
  const own = verdicts.filter((verdict) => verdict.runId === undefined || verdict.runId === runId);
  return (own.length > 0 ? own : verdicts).at(-1);
}

/** Envelope evidence of a page of summaries: the weakest item's, with what is missing. */
export function combinedEvidence(
  items: readonly { execution: Execution }[],
  now: number,
): Evidence {
  const observedAt = new Date(now).toISOString();
  const missing = items.filter((item) => item.execution.evidence.state === "unknown").length;
  const stale = items.some((item) => item.execution.evidence.state === "stale");
  if (missing > 0) {
    return { state: "partial", observedAt, missing: [`execution of ${missing} item(s)`] };
  }
  return stale ? { state: "stale", observedAt } : { state: "fresh", observedAt };
}

export function eventsOf(
  item: WorkFacts,
  offset: number,
  limit: number,
): Pick<GetWorkEventsResult, "events" | "truncated"> & { next: number | null } {
  const newestFirst = [...(item.timeline ?? [])].reverse();
  const page = newestFirst.slice(offset, offset + limit).map((event: StatusEventFacts) => ({
    at: event.at,
    kind: event.kind,
    from: event.from,
    to: event.to,
    event: event.event,
    reason: event.reason === null ? null : clip(event.reason),
    actor: event.actor,
  }));
  const next = offset + limit < newestFirst.length ? offset + limit : null;
  return { events: page, truncated: false, next };
}

function outcomeOf(check: StatusCheckFacts): CheckOutcome {
  if (check.approval?.state === "waiting") return "awaiting_person";
  if (check.approval?.state === "bypassed") return "bypassed";
  if (check.approval?.state === "approved") return "passed";
  switch (check.state) {
    case "exhausted":
      return "failed";
    default:
      return check.state;
  }
}

/**
 * Closeout's checks per attempt and GitHub's CI, kept apart. A check carried from an accepted
 * earlier head reads `carried`; a check Paws has no record of is never reported as passed.
 */
export function checksOf(
  detail: IssueDetail,
  attempt: number | undefined,
): Pick<GetWorkChecksResult, "head" | "ci" | "attempts"> & { found: boolean } {
  const item = detail.issue;
  const verdict = latestVerdict(detail.verdicts, item.runId ?? null);
  const ci = item.pr?.ci
    ? {
        state: item.pr.ci.state,
        failed: item.pr.ci.failed.slice(0, 20).map((name) => clip(name, 200)),
      }
    : null;
  const head = item.pr?.head ?? verdict?.headSha ?? null;
  if (verdict === undefined) return { head, ci, attempts: [], found: attempt === undefined };
  const all =
    verdict.attempts && verdict.attempts.length > 0
      ? verdict.attempts.map((entry) => ({
          number: entry.number,
          decision: entry.decision,
          base: entry.baseSha,
          head: entry.headSha,
          startedAt: entry.startedAt,
          checks: entry.checks,
        }))
      : [
          {
            number: verdict.attempt,
            decision: verdict.decision,
            base: verdict.baseSha,
            head: verdict.headSha,
            startedAt: null,
            checks: verdict.checks,
          },
        ];
  const chosen =
    attempt === undefined
      ? all.slice(-RUNTIME_LIMITS.maxAttempts)
      : all.filter((entry) => entry.number === attempt);
  const newest = all.at(-1);
  const carried =
    verdict.decision === "accepted" &&
    head !== null &&
    verdict.headSha !== null &&
    head !== verdict.headSha;
  return {
    head,
    ci,
    found: chosen.length > 0 || attempt === undefined,
    attempts: chosen.map((entry) => ({
      number: entry.number,
      decision: entry.decision,
      base: entry.base,
      head: entry.head,
      startedAt: entry.startedAt,
      checksTruncated: entry.checks.length > RUNTIME_LIMITS.maxChecksPerAttempt,
      checks: entry.checks.slice(0, RUNTIME_LIMITS.maxChecksPerAttempt).map((check) => ({
        id: check.id,
        kind: check.kind,
        outcome:
          carried && entry === newest && check.state === "passed" ? "carried" : outcomeOf(check),
        detail: check.detail === null ? null : clip(check.detail),
        exitCode: check.exitCode ?? null,
        failedTests: check.failedTests?.total ?? null,
        testSelection: check.testSelection?.mode ?? null,
      })),
    })),
  };
}
