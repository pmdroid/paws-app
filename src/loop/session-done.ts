import {
  enqueueOutboxOnceSteps,
  carriedAcceptForSteps,
  getItemPullRequestSteps,
  getLinearSessionGenerationSteps,
  getWorkItemSteps,
  itemHasOpenQuestionSteps,
  lastPullActivityAtSteps,
  mirroredSessionFinishedSteps,
  openedMirroredSessionsSteps,
  openedSessionsSteps,
  readSessionDone,
  recordSessionActivitySteps,
  sessionHasFinalResponseSteps,
  type Db,
  type OpenedSession,
  type Q,
  type SessionDoneSettings,
  type Steps,
  type WorkItemRecord,
} from "../db";

type PullCi =
  | { state: "green"; checks: readonly { conclusion: string }[] }
  | { state: "pending" | "failed" | "unknown" };

export const SESSION_DONE_CAP_MS = 4 * 60 * 60_000;

const GREEN_CHECKS = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);
const FAILED_CHECKS = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE"]);

function reportedCi(read: PullCi | null): PullCi["state"] {
  if (read === null || read.state === "unknown") return "pending";
  if (read.state !== "green") return read.state;
  const conclusions = read.checks.map((check) => check.conclusion.toUpperCase());
  if (conclusions.some((conclusion) => FAILED_CHECKS.has(conclusion))) return "failed";
  return conclusions.every((conclusion) => GREEN_CHECKS.has(conclusion)) ? "green" : "pending";
}

const FIX_ROUND_STATES = new Set(["queued", "running", "verifying", "recovering"]);

export type SessionDoneFacts = {
  ci: PullCi["state"];
  fixRound: boolean;
  lastCommentAt: number | null;
  openedAt: number;
  now: number;
};

export function sessionDoneLine(
  settings: SessionDoneSettings,
  facts: SessionDoneFacts,
): string | null {
  if (settings.sessionDone === "pull_request") return "";
  const green = facts.ci === "green";
  const quiet =
    !facts.fixRound &&
    (facts.lastCommentAt === null ||
      facts.now - facts.lastCommentAt >= settings.sessionQuietMinutes * 60_000);
  if (green && settings.sessionDone === "ci_green") return "CI is green.";
  if (green && quiet) return "CI is green and review rounds are done.";
  if (facts.now - facts.openedAt < SESSION_DONE_CAP_MS) return null;
  const waiting = green
    ? "recent review activity"
    : facts.ci === "failed"
      ? "CI failing"
      : "CI pending";
  return `Still waiting: ${waiting}.`;
}

export type SessionDoneDeps = {
  now(): number;
  readPullCi(item: WorkItemRecord, pull: { number: number; head: string }): Promise<PullCi>;
  readPull(
    item: WorkItemRecord,
    pullNumber: number,
  ): Promise<{ head: string; open: boolean } | null>;
};

export async function finishOpenedSessions(
  store: Db,
  deps: SessionDoneDeps,
  itemId?: string,
): Promise<void> {
  const all = await store.run(function* (q): Steps<OpenedSession[]> {
    return [...(yield* openedSessionsSteps(q)), ...(yield* openedMirroredSessionsSteps(q))];
  });
  const opened = all.filter((session) => itemId === undefined || session.itemId === itemId);
  if (opened.length === 0) return;
  const settings = await readSessionDone(store);
  for (const session of opened) await finishOpenedSession(store, deps, settings, session);
}

const finishedSteps = (q: Q, session: OpenedSession): Steps<boolean> =>
  session.mirrored
    ? mirroredSessionFinishedSteps(q, session.itemId)
    : sessionHasFinalResponseSteps(q, session.sessionId, session.generation);

async function finishOpenedSession(
  store: Db,
  deps: SessionDoneDeps,
  settings: SessionDoneSettings,
  session: OpenedSession,
): Promise<void> {
  const facts = await store.run(function* (q) {
    const generation = yield* getLinearSessionGenerationSteps(q, session.sessionId);
    if (
      generation !== session.generation ||
      (yield* itemHasOpenQuestionSteps(q, session.itemId)) ||
      (yield* finishedSteps(q, session))
    )
      return null;
    return {
      item: yield* getWorkItemSteps(q, session.itemId),
      pull: yield* getItemPullRequestSteps(q, session.itemId),
    };
  });
  if (!facts?.item) return;
  const { item, pull } = facts;
  const now = deps.now();
  const deferred = settings.sessionDone !== "pull_request" && pull !== null;
  const remote = deferred ? await deps.readPull(item, pull.pullNumber) : null;
  if (remote?.open === false) return;
  const carried =
    remote && item.acceptedHead && remote.head !== item.acceptedHead
      ? await store.run((q) => carriedAcceptForSteps(q, item.id, remote.head))
      : null;
  const head =
    remote && item.acceptedHead && carried === item.acceptedHead ? remote.head : item.acceptedHead;
  const read: PullCi | null =
    deferred && head ? await deps.readPullCi(item, { number: pull.pullNumber, head }) : null;
  const lastCommentAt = pull
    ? await store.run((q) =>
        lastPullActivityAtSteps(
          q,
          item.id,
          pull.pullNumber,
          now - settings.sessionQuietMinutes * 60_000,
        ),
      )
    : null;
  const line = sessionDoneLine(settings, {
    ci: reportedCi(read),
    fixRound: FIX_ROUND_STATES.has(item.state),
    lastCommentAt,
    openedAt: pull?.openedAt ?? session.openedAt,
    now,
  });
  if (line === null) return;
  await store.transaction(function* (q) {
    const current = yield* getWorkItemSteps(q, item.id);
    if (
      !current ||
      current.version !== item.version ||
      current.acceptedHead !== item.acceptedHead ||
      ["merged", "cancelled", "completed"].includes(current.state) ||
      (yield* itemHasOpenQuestionSteps(q, session.itemId)) ||
      (yield* finishedSteps(q, session))
    )
      return;
    const key = `pull-request-ready:${item.id}:${session.generation}`;
    const body = line ? `${session.body}\n\n${line}` : session.body;
    if (session.mirrored) {
      yield* recordSessionActivitySteps(q, {
        sessionId: session.sessionId,
        itemId: item.id,
        kind: "response",
        body,
        sourceKey: `post:${key}`,
        now: deps.now(),
      });
      return;
    }
    yield* enqueueOutboxOnceSteps(q, {
      target: "linear",
      op: "activity",
      orderingKey: session.sessionId,
      delivery: "ordered",
      generation: session.generation,
      idempotencyKey: key,
      payload: {
        sessionId: session.sessionId,
        itemId: item.id,
        issueId: item.linearIssueId,
        kind: "response",
        body,
        ...(session.readRunIds ? { readRunIds: session.readRunIds } : {}),
      },
      now: deps.now(),
    });
  });
}
