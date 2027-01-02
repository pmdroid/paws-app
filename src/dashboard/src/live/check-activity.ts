import {
  ACCOUNT_RESET_SLACK_MS,
  agentLabel,
  bindingAccountHealthSteps,
  commandAccountSteps,
  getItemCandidateSteps,
  getRunProfileSteps,
  lastRunnerWorkEventTimeSteps,
  runnerEventsAfterSteps,
  type Db,
  type ItemCommand,
  type ItemRunnerVerdicts,
  type ItemActivityFacts,
  type Steps,
  type WorkItemRecord,
} from "../../../db";
import type { StatusCheck, StatusCheckWait, StatusVerdict } from "../contract";
import { journalCaught } from "../journal";
import { redactCloseoutText } from "../../../runner-transcripts";

type EventRow =
  ReturnType<typeof runnerEventsAfterSteps> extends Steps<(infer Row)[]> ? Row : never;

export type CheckActivityReaders = {
  openEvent?: (
    row: EventRow,
  ) => Promise<{ type: string; name?: string; update?: unknown } | undefined>;
  reviewerPlacement?: (
    itemId: string,
    profile: { agent: string; model?: string | null },
    now: number,
  ) => Promise<ItemRunnerVerdicts | null>;
};

const open = (check: StatusCheck) => check.state === "running" || check.state === "pending";
const review = (check: StatusCheck) => check.kind === "review";
const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());

export async function withCheckActivity(
  store: Db,
  item: WorkItemRecord,
  verdict: StatusVerdict,
  commands: readonly ItemCommand[],
  progressAt: number | null,
  activity: ItemActivityFacts,
  ciUrl: (head: string) => string | null,
  now: number,
  readers?: CheckActivityReaders,
): Promise<StatusVerdict> {
  const since = activity.ciWaitSince;
  const head =
    since === null
      ? null
      : ((await store.run((q) => getItemCandidateSteps(q, item.id)))?.sha ?? verdict.headSha);
  const sameHead = !head || head === verdict.headSha;
  const checks = sameHead ? verdict.checks.filter((c) => !head || c.id !== "test" || open(c)) : [];
  if (head && !checks.some((check) => check.id === "test"))
    checks.push({ id: "test", kind: "command", state: "pending", command: "test", detail: null });
  if (!checks.some(open)) return verdict;
  const work = commands.find((command) => command.open);
  const reviewPhase =
    checks.filter(open).every(review) ||
    checks.some((check) => review(check) && check.state === "running");
  const lastEvent = work
    ? await store.run((q) => lastRunnerWorkEventTimeSteps(q, work.runId))
    : null;
  const slot = activity.slotWait?.runners.length ? says("waiting for a free runner slot") : null;
  const reviewer = work?.purpose === "review" ? work : null;
  const pause = activity.usagePause;
  const reviewWait =
    pause && pause.resumeAt > now
      ? usageLimit(store, pause.agent, pause.resetsAt)
      : reviewer || reviewPhase
        ? await reviewerWait(store, item, reviewer?.commandId, now, readers)
        : null;
  const lastAction =
    reviewer && readers?.openEvent ? await lastTool(store, reviewer, readers.openEvent) : null;
  const test = head && since !== null ? candidateWait(head, ciUrl(head), since) : null;
  const updated = checks.map((check): StatusCheck => {
    if (!open(check)) return check;
    const isReview = review(check);
    const ci = check.id === "test" ? test : null;
    const placed =
      !ci &&
      work !== undefined &&
      isReview === (work.purpose === "review") &&
      (work.check ?? check.id) === check.id;
    const progress = !ci && !isReview && check.state === "running" ? progressAt : null;
    const at = Math.max((placed ? lastEvent : null) ?? -1, progress ?? -1);
    const slotWait = isReview === reviewPhase && !placed ? slot : null;
    return {
      ...check,
      runner: placed ? work.runner : null,
      lastActivityAt: iso(at < 0 ? null : at),
      waiting: ci ?? (isReview ? reviewWait : null) ?? slotWait,
      ...(isReview ? { lastAction: placed ? lastAction : null } : {}),
    };
  });
  const attempts = verdict.attempts?.map((attempt) => ({ ...attempt }));
  const last = attempts?.at(-1);
  if (last && (!head || last.headSha === head)) last.checks = updated;
  return { ...verdict, checks: updated, ...(attempts && { attempts }) };
}

/* Why: A review runs apart from the agent's work, so its transcript is under its own run. */
export function withReviewRuns(
  verdict: StatusVerdict,
  commands: readonly ItemCommand[],
): StatusVerdict {
  const linked = (
    checks: readonly StatusCheck[],
    head: string | null,
    policy: string | null | undefined,
  ) =>
    checks.map((check) => {
      if (!review(check)) return check;
      const found = commands.findLast(
        (command) =>
          command.purpose === "review" &&
          command.check === check.id &&
          command.head === head &&
          (!policy || command.policyDigest === policy),
      );
      return found ? { ...check, runId: found.runId } : check;
    });
  return {
    ...verdict,
    checks: linked(verdict.checks, verdict.headSha, verdict.policyDigest),
    ...(verdict.attempts && {
      attempts: verdict.attempts.map((attempt) => ({
        ...attempt,
        checks: linked(attempt.checks, attempt.headSha, attempt.policyDigest),
      })),
    }),
  };
}

function candidateWait(head: string, runUrl: string | null, since: number): StatusCheckWait {
  return { kind: "ci", check: "test", head, runUrl, since: new Date(since).toISOString() };
}

const says = (line: string): StatusCheckWait => ({ kind: "line", line });
const WEEKDAY = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" });
function usageLimit(store: Db, agent: string, resetsAt: number | null): StatusCheckWait {
  const until =
    resetsAt === null
      ? ""
      : ` until ${WEEKDAY.format(resetsAt)} ${iso(resetsAt)!.slice(11, 16)} UTC`;
  return says(`waiting: ${agentLabel(store, agent)} usage limit${until}`);
}
const signIn = (store: Db, agent: string) =>
  says(`waiting: ${agentLabel(store, agent)} not signed in on its runner`);

async function reviewerWait(
  store: Db,
  item: WorkItemRecord,
  commandId: string | undefined,
  now: number,
  readers?: CheckActivityReaders,
): Promise<StatusCheckWait | null> {
  if (commandId)
    return store.run(function* (q): Steps<StatusCheckWait | null> {
      const account = yield* commandAccountSteps(q, commandId);
      const health =
        account &&
        (yield* bindingAccountHealthSteps(q, account.bindingId)).find(
          ({ state, resetsAt }) =>
            state === "auth_required" ||
            (state === "exhausted" && (resetsAt ?? Infinity) + ACCOUNT_RESET_SLACK_MS > now),
        );
      if (!health) return null;
      return health.state === "auth_required"
        ? signIn(store, health.agent)
        : usageLimit(store, health.agent, health.resetsAt);
    });
  const runId = item.currentRunId;
  if (!runId || !readers?.reviewerPlacement) return null;
  const snapshot = (await store.run((q) => getRunProfileSteps(q, runId))) as {
    profiles?: { reviewer?: { agent: string; model?: string | null } };
  } | null;
  const profile = snapshot?.profiles?.reviewer;
  const found = profile && (await readers.reviewerPlacement(item.id, profile, now));
  if (!found || found.runners.some((runner) => runner.rejection === null)) return null;
  const quota = found.runners.find((runner) => runner.code === "quota_cooldown");
  if (quota) return usageLimit(store, found.agent, quota.cooldown?.until ?? null);
  return found.runners.some(
    (runner) => runner.hostConfig === "sign-in" || runner.code === "auth_expired",
  )
    ? signIn(store, found.agent)
    : null;
}

async function lastTool(
  store: Db,
  { runId, generation }: ItemCommand,
  openEvent: NonNullable<CheckActivityReaders["openEvent"]>,
): Promise<string | null> {
  try {
    const rows = await store.run((q) =>
      runnerEventsAfterSteps(q, { runId, generation, after: 0, types: ["activity", "tool"] }),
    );
    for (const row of rows.reverse()) {
      const event = await openEvent(row);
      const update = event?.update as { sessionUpdate?: string; title?: unknown } | undefined;
      if (event?.type !== "tool" && update?.sessionUpdate !== "tool_call") continue;
      const name = event?.type === "tool" ? event.name : update?.title;
      return typeof name === "string" && /^[a-z][a-z0-9_:-]{0,127}$/i.test(name)
        ? redactCloseoutText(name, process.env)
        : null;
    }
  } catch (error) {
    journalCaught(error, "checkActivity.lastTool", null);
  }
  return null;
}
