import {
  ACCOUNT_RESET_SLACK_MS,
  bindingAccountHealthSteps,
  commandAccountSteps,
  getItemCandidateSteps,
  getRunProfileSteps,
  lastRunnerWorkEventTimeSteps,
  openRunnerWorkCommandSteps,
  runnerEventsAfterSteps,
  type Db,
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
  const runId = item.currentRunId;
  const reviewPhase =
    checks.filter(open).every(review) ||
    checks.some((check) => review(check) && check.state === "running");
  const work = runId ? await store.run((q) => openRunnerWorkCommandSteps(q, runId)) : null;
  const lastEvent = work ? await store.run((q) => lastRunnerWorkEventTimeSteps(q, runId!)) : null;
  const slot = activity.slotWait?.runners.length ? { kind: "slot" as const } : null;
  const reviewer = work?.kind === "review" ? work : null;
  const pause = activity.usagePause;
  const reviewWait =
    pause && pause.resumeAt > now
      ? usageLimit(pause.agent, pause.resetsAt)
      : runId && (reviewer || reviewPhase)
        ? await reviewerWait(store, item.id, runId, reviewer?.commandId, now, readers)
        : null;
  const lastAction =
    reviewer && readers?.openEvent
      ? await lastTool(store, runId!, reviewer.generation, readers.openEvent)
      : null;
  const test = head && since !== null ? candidateWait(head, ciUrl(head), since) : null;
  const updated = checks.map((check): StatusCheck => {
    if (!open(check)) return check;
    const isReview = review(check);
    const ci = check.id === "test" ? test : null;
    const placed =
      !ci && (isReview ? check.state === "running" && reviewer : work?.kind === "check" && work);
    const progress = !ci && !isReview && check.state === "running" ? progressAt : null;
    const at = Math.max((placed ? lastEvent : null) ?? -1, progress ?? -1);
    const slotWait = isReview === reviewPhase && !placed ? slot : null;
    return {
      ...check,
      runner: placed ? activity.pinnedRunner : null,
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

function candidateWait(head: string, runUrl: string | null, since: number): StatusCheckWait {
  return { kind: "ci", check: "test", head, runUrl, since: new Date(since).toISOString() };
}

function usageLimit(agent: string, resetsAt: number | null): StatusCheckWait {
  return { kind: "usage_limit", agent, resetsAt: iso(resetsAt) };
}

async function reviewerWait(
  store: Db,
  itemId: string,
  runId: string,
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
        ? { kind: "sign_in", agent: health.agent }
        : usageLimit(health.agent, health.resetsAt);
    });
  if (!readers?.reviewerPlacement) return null;
  const snapshot = (await store.run((q) => getRunProfileSteps(q, runId))) as {
    profiles?: { reviewer?: { agent: string; model?: string | null } };
  } | null;
  const profile = snapshot?.profiles?.reviewer;
  const found = profile && (await readers.reviewerPlacement(itemId, profile, now));
  if (!found || found.runners.some((runner) => runner.rejection === null)) return null;
  const quota = found.runners.find((runner) => runner.code === "quota_cooldown");
  if (quota) return usageLimit(found.agent, quota.cooldown?.until ?? null);
  return found.runners.some(
    (runner) => runner.hostConfig === "sign-in" || runner.code === "auth_expired",
  )
    ? { kind: "sign_in", agent: found.agent }
    : null;
}

async function lastTool(
  store: Db,
  runId: string,
  generation: number,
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
