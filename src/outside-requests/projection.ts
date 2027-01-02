import { readHostAddress } from "../core";
import { isShownAt } from "../dashboard";
import { dashboardIssuePath } from "../dashboard-links";
import type { MemberEvent, MemberEvidence, MemberQuestion, MemberWorkChecks } from "../plugins";
import { RUNTIME_LIMITS, STALE_AFTER_MS, type WorkDetail, type WorkSummary } from "./contract";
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
type CheckOutcome = MemberWorkChecks["attempts"][number]["checks"][number]["outcome"];

export const isFinished = (item: WorkFacts) =>
  isShownAt(item, "merged", "finished", "cancelled", "resume");
const isUnderWay = (item: WorkFacts) => isShownAt(item, "agent", "interrupted", "closeout");

export function clip(text: string, max: number = RUNTIME_LIMITS.maxTextChars): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export const REDACTED = "[redacted]";
const PAWS_TOKEN =
  /(?<![A-Za-z0-9_-])(?:paws(?:at|rt)_[A-Za-z0-9_-]{49}|[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g;

export function redactTokens(text: string): string {
  return text.replace(PAWS_TOKEN, REDACTED);
}

export function untrustedText(text: string): string {
  return clip(redactTokens(text));
}

export function questionOf(question: QuestionFacts): MemberQuestion {
  return {
    id: question.id,
    work_id: question.itemId,
    untrusted_title: untrustedText(question.title),
    untrusted_body: untrustedText(question.body),
    untrusted_options: question.options
      .slice(0, RUNTIME_LIMITS.maxQuestionOptions)
      .map(untrustedText),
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

export function repositoryOf(item: WorkFacts): string | null {
  if (item.mergeQueue?.repository) return item.mergeQueue.repository.toLowerCase();
  const found = item.pr && readHostAddress("change", item.pr.url);
  return found ? found.repository.toLowerCase() : null;
}

/* Why: What Paws can prove about execution. A live runner lease or a claimed job, as the dashboard's `doing` reports them, is the only proof of `executing`. An in-flight engine state without that proof is `unknown`, so a stale `running` row never reads as work in progress. */
export function executionOf(item: WorkFacts, now: number): Execution {
  const nowIso = new Date(now).toISOString();
  if (isFinished(item)) {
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
    if (waiting && !isUnderWay(item)) {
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
      state: isUnderWay(item) ? "unknown" : "not_executing",
      proof: null,
      runner: null,
      phase: null,
      since: null,
      evidence: isUnderWay(item)
        ? { state: "unknown", observedAt: null, missing: ["execution"] }
        : { state: "fresh", observedAt: nowIso },
    };
  }
  const since = doing.since;
  if (doing.kind === "running") {
    const lastSignal = item.currentPhase?.lastSignalAt ?? null;
    const stale = doing.stalled === true || olderThan(lastSignal, now, STALE_AFTER_MS);
    const evidence: MemberEvidence = stale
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
  const evidence: MemberEvidence =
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
  cap: "cap",
  slot: "slot",
  workspace: "other",
  overlap: "overlap",
  paused: "paused",
};

export function waitOf(item: WorkFacts): Wait | null {
  if (isFinished(item)) return null;
  const blockers = item.blockers.slice(0, 20);
  if (isShownAt(item, "answer") || item.doing?.kind === "person")
    return { kind: "person", blockers: [] };
  if (item.usageWait !== undefined || item.doing?.kind === "paused")
    return { kind: "quota", blockers: [] };
  if (item.doing?.kind === "vm") return { kind: "runner", blockers: [] };
  if (item.held !== undefined)
    return { kind: HELD_WAIT[item.held.reason], blockers: item.held.blockers.slice(0, 20) };
  const waitingFor = item.queue?.waitingFor?.kind;
  if (waitingFor !== undefined)
    return { kind: waitingFor === "slots" ? "slot" : waitingFor, blockers: [] };
  if (item.queue !== undefined || item.doing?.kind === "slot")
    return { kind: "slot", blockers: [] };
  if (isShownAt(item, "delivery"))
    return { kind: item.pr?.ci?.state === "pending" ? "ci" : "merge", blockers: [] };
  return blockers.length > 0 ? { kind: "blocked", blockers } : null;
}

/* Security: Field by field, so that the detail, the buttons and the numbers of the dashboard's status stay there. */
function statusOf({ status }: WorkFacts): WorkSummary["status"] {
  const { means, code, line, outcome, who, step, since, until, lastSignalAt } = status;
  return {
    ...{ means, code, line: clip(line), outcome },
    who: who && { kind: who.kind, name: who.name },
    step: step && { id: step.id, title: clip(step.title) },
    ...{ since, until, lastSignalAt },
  };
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
  if (item.session?.url) links.push({ label: "Session", href: item.session.url });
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
      ...{ state: item.state, reason: item.reason, step: item.step },
      since: lastEventAt(item) ?? item.stateTimes?.since ?? null,
      version: item.version ?? null,
    },
    status: statusOf(item),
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
    steps: detail.statusParts.steps
      .slice(0, 50)
      .map(({ id, title, means, line }) => ({ id, title: clip(title), means, line: clip(line) })),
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

export function eventsOf(
  item: WorkFacts,
  offset: number,
  limit: number,
): { events: MemberEvent[]; more: boolean } {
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
  return { events: page, more: offset + limit < newestFirst.length };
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

/* Invariant: Closeout's checks per attempt and GitHub's CI, kept apart. A check carried from an accepted earlier head reads `carried`; a check Paws has no record of is never reported as passed. */
export function checksOf(
  detail: IssueDetail,
  attempt: number | undefined,
): Pick<MemberWorkChecks, "head" | "ci" | "attempts"> & { found: boolean } {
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
