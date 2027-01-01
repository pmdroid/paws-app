import { logTail } from "../core";
import { journalCaught } from "../journal";
import type { ChangeState, ChangeStateResult, ReadyToMerge } from "../plugins";
import { decideMerge, type MergeDecision } from "./decide";
import {
  readinessOf,
  shownCheck,
  UNREADABLE,
  withoutOwnThreads,
  type PullReview,
  type Readiness,
} from "./readiness";
import {
  HostReadError,
  MergeCallError,
  type MergeLane,
  type PullFacts,
  type PullFactsRead,
  type StateLane,
  type SerialMergeResult,
} from "./result";

const STATE_READS = 3;
const PART_READS = 2;
const STATE_RETRY_MS = 10_000;
const LOG_READ_MS = 30_000;
export const MERGES_UNKNOWN_RECHECK_MS = 60_000;
const UNKNOWN_RETRY_MS = [30_000, 120_000];
const LANDS_MS = 30_000;
const BASE_MODIFIED_RETRIES = 3;
const BASE_MODIFIED_RETRY_MS = 30_000;
const PAWS_BASE_BRANCH = "main";
const HEAD_MOVED: Readiness = {
  outcome: "sha_moved",
  message: "pull request head changed before merge",
};
const LINEAR_WAIT = /Linear GraphQL: RATELIMITED|Linear publication freshness is pending/;

const publishedAt = async (lane: StateLane, head: string) =>
  (await lane.publishedAt?.(head)) ?? null;

type NoAnswer = { message: string; retryAt?: number };

export type LaneRead = {
  state: ChangeState | null;
  readiness: Readiness;
  noAnswer?: NoAnswer;
};

export function reviewOf({ review }: Pick<ChangeState, "review">): PullReview {
  return review.known ? review.value : "unreadable";
}

type HostCall = Pick<StateLane, "host" | "change" | "signal">;

/* Why: One failed read of another part must not hide the part that the caller needs. */
export async function readPart<T>(
  { host, change, signal }: HostCall,
  head: string,
  part: (state: ChangeState) => T | null,
): Promise<T | "head_moved" | null> {
  let at = head;
  let moved = false;
  for (let read = 0; read < PART_READS; read++) {
    const answer = await host.state(change, at, { signal });
    moved = answer.outcome === "head_moved";
    if (answer.outcome === "head_moved") at = answer.head;
    const found = answer.outcome === "ready" ? part(answer.state) : null;
    if (found !== null) return found;
  }
  return moved ? "head_moved" : null;
}

export async function readReview(call: HostCall, head: string): Promise<PullReview> {
  const { host, change, signal } = call;
  if (host.review) return reviewOf({ review: await host.review(change, { signal }) });
  const review = await readPart(call, head, (state) => {
    if (state.change.state !== "open") return "none";
    return state.review.known ? state.review.value : null;
  });
  // Why: The merge reads a moving head and its review again, so this one doesn't wait for a review.
  return review === "head_moved" ? "none" : (review ?? "unreadable");
}

function noAnswerOf(read: ChangeStateResult): NoAnswer {
  if (read.outcome === "unknown") return read;
  if (read.outcome !== "ready") return { message: "" };
  const { checks, missingRuns, baseChecks, openThreads, rules } = read.state;
  const unread = [checks, missingRuns, baseChecks, openThreads, rules].filter(
    (part) => !part.known,
  );
  const retryAt = unread.flatMap((part) => part.retryAt ?? []);
  return {
    message: unread.map((part) => part.reason).join("\n"),
    ...(retryAt.length > 0 ? { retryAt: Math.max(...retryAt) } : {}),
  };
}

async function readOnce(lane: StateLane, head: string): Promise<LaneRead> {
  const { host, change, signal, countRead = (_, run) => run() } = lane;
  const read = await countRead(head, () => host.state(change, head, { signal }));
  if (read.outcome === "head_moved") return { state: null, readiness: HEAD_MOVED };
  const state = read.outcome === "ready" ? withoutOwnThreads(read.state, lane.ownComment) : null;
  const readiness = state
    ? readinessOf({ state, publishedAt: await publishedAt(lane, head), now: lane.now() })
    : UNREADABLE;
  if (readiness !== UNREADABLE) return { state, readiness };
  const noAnswer = noAnswerOf(read);
  if (LINEAR_WAIT.test(noAnswer.message))
    return {
      state: null,
      readiness: {
        outcome: "pending",
        message: "Waiting for Linear's rate limit to reset before reading GitHub.",
      },
    };
  return { state, readiness, noAnswer };
}

const behindUnread = ({ state, readiness }: LaneRead) =>
  readiness.outcome === "ready" && state?.behindBase.known === false;

/* Invariant: Every call reads the host again. A state is never kept for a later decision. */
export async function readState(lane: StateLane, head: string): Promise<LaneRead> {
  for (let read = 1; ; read++) {
    if (await lane.isCancelled())
      return {
        state: null,
        readiness: { outcome: "blocked", why: "cancelled", message: "merge cancelled" },
      };
    const now = await readOnce(lane, head);
    const unread = now.readiness === UNREADABLE || behindUnread(now);
    if (!unread || now.noAnswer?.retryAt !== undefined || read === STATE_READS) return now;
    await lane.sleep(STATE_RETRY_MS);
  }
}

/* Why: Without an answer from the host, the merge waits for it. It isn't a failure that a person can fix. */
async function readAnswered(lane: StateLane, head: string): Promise<LaneRead> {
  const read = await readState(lane, head);
  if (!read.noAnswer) return read;
  const { state, noAnswer } = read;
  if (state?.missingRuns.known && !state.rules.known && noAnswer.retryAt === undefined)
    return {
      state,
      readiness: askAgain("Waiting for GitHub to show the merge rules.", lane.now()),
    };
  const unanswered = state ? retryLater(noAnswer, lane.now()) : await hostOutage(lane, noAnswer);
  if (unanswered) throw unanswered;
  return read;
}

function retryLater({ message, retryAt }: NoAnswer, now: number): HostReadError | null {
  return retryAt === undefined ? null : new HostReadError(message, Math.max(0, retryAt - now));
}

export async function hostOutage(
  lane: HostCall & Pick<StateLane, "now">,
  { message, retryAt }: NoAnswer,
): Promise<HostReadError | null> {
  const known = retryLater({ message, retryAt }, lane.now());
  if (known) return known;
  const change = await lane.host.changes.read(lane.change, { signal: lane.signal });
  if (change.state !== "unavailable") return null;
  return retryLater({ message, retryAt: change.retryAt }, lane.now()) ?? new HostReadError(message);
}

const askAgain = (message: string, now: number): Readiness => ({
  outcome: "pending",
  message,
  recheckAt: now + MERGES_UNKNOWN_RECHECK_MS,
});

export async function withLogs(
  lane: StateLane,
  { state, readiness }: LaneRead,
): Promise<Readiness> {
  if (readiness.outcome !== "ci_failed" || !state?.checks.known) return readiness;
  const tails = new Map<string, string>();
  for (const check of state.checks.value) {
    if (check.state !== "failed" || !check.run?.jobId || !lane.host.checkLogs) continue;
    const signal = AbortSignal.any([lane.signal, AbortSignal.timeout(LOG_READ_MS)]);
    const log = await lane.host
      .checkLogs(lane.change.repository, check.run, { signal })
      .catch((error: unknown) => {
        lane.signal.throwIfAborted();
        journalCaught(error, "merge.host.checkLogs", null);
        return null;
      });
    const tail = log?.state === "ready" ? logTail(log.value) : "";
    if (tail !== "") tails.set(check.name, tail);
  }
  return {
    ...readiness,
    failedChecks: readiness.failedChecks?.map((check) => ({
      ...check,
      logTail: tails.get(check.name) ?? null,
    })),
    checks: state.checks.value.map((check) => shownCheck(check, tails.get(check.name))),
  };
}

export async function readLaneFacts(lane: MergeLane): Promise<PullFactsRead> {
  const { branch, git } = lane;
  const stopped = (outcome: "dirty" | "blocked", message: string): PullFactsRead => ({
    kind: "stopped",
    result: { merged: false, outcome, branch, message },
  });
  if (await git.dirty()) return stopped("dirty", "worktree has uncommitted changes");
  if (await lane.isCancelled()) return stopped("blocked", "merge cancelled");
  const { base, head, containsMain } = await git.heads();
  const read = await readAnswered(lane, head);
  const overlap =
    lane.overlap && !containsMain ? await readOverlap(lane, read.state, { main: base, head }) : {};
  return {
    kind: "facts",
    branch,
    head,
    base,
    containsMain,
    ...overlap,
    readiness: await withLogs(lane, read),
    review: read.state ? reviewOf(read.state) : "unreadable",
  };
}

async function readOverlap(
  lane: MergeLane,
  state: ChangeState | null,
  heads: { main: string; head: string },
): Promise<Pick<PullFacts, "apart" | "shared" | "upToDateRule">> {
  const { anyFiles = false, packages = [] } = lane.overlap ?? {};
  const shared = anyFiles ? [] : await lane.git.shared(heads, packages);
  if (shared.length > 0) return { apart: false, shared };
  const rules = state?.rules;
  if (!rules?.known) return { apart: false, shared };
  return rules.value.upToDate
    ? { apart: false, shared, upToDateRule: true }
    : { apart: true, shared };
}

const unreadWhy = (readiness: Readiness): Pick<SerialMergeResult, "why"> =>
  readiness.outcome === "blocked" && readiness.why === "unreadable" ? { why: "unreadable" } : {};

type Expected = { head: string; base: string };
type Checked = { stopped: SerialMergeResult } | { ready: ReadyToMerge<"merge">; onMain: boolean };

/* Why: Main or CI can change while Paws reads, and an approval counts only for the commits that Paws checked. */
async function checkAgain(lane: MergeLane, expected: Expected): Promise<Checked> {
  const { branch } = lane;
  const { head } = expected;
  const stop = (result: Omit<SerialMergeResult, "merged" | "branch">) => ({
    stopped: { merged: false, branch, head, ...result },
  });
  const read = await readAnswered(lane, head);
  const { state, readiness } = read;
  if (state?.change.state === "open") {
    const target = state.change.base;
    const base = target.branch === PAWS_BASE_BRANCH ? target.commit : (await lane.git.heads()).base;
    if (base !== expected.base) return stop(mainMoved(base));
  }
  if (readiness.outcome !== "ready" || !state)
    return stop({
      outcome: readiness.outcome === "sha_moved" ? "sha_moved" : "blocked",
      message: readiness.message,
      ...unreadWhy(readiness),
      readiness: await withLogs(lane, read),
    });
  if (await lane.isCancelled()) return { stopped: cancelled(branch) };
  const decision = decideMerge({
    way: "merge",
    state,
    publishedAt: await publishedAt(lane, head),
    now: lane.now(),
  });
  return decision.outcome === "ready"
    ? { ready: decision.ready, onMain: state.change.base.branch === PAWS_BASE_BRANCH }
    : stop(refusal(decision, state, lane.now()));
}

const mainMoved = (base: string) =>
  ({ outcome: "sha_moved", base, message: "main moved before merge" }) as const;

function refusal(
  decision: Exclude<MergeDecision<"merge">, { outcome: "ready" }>,
  state: ChangeState,
  now: number,
): Omit<SerialMergeResult, "merged" | "branch"> {
  const { message } = decision;
  const base = state.change.base.commit;
  if (decision.outcome !== "blocked")
    return {
      outcome: "blocked",
      message,
      readiness: askAgain(message, now),
    };
  switch (decision.why) {
    case "conflict":
      return { outcome: "conflict", base, message };
    case "queue_required":
      return { outcome: "merge_denied", why: "queue_required", reason: message, message };
    case "behind":
      return behind(state);
    case "review":
      return { outcome: "blocked", message, review: reviewOf(state) };
    case "unreadable":
      return {
        outcome: "blocked",
        why: "unreadable",
        message,
        ...(state.review.known
          ? { readiness: askAgain("Waiting for GitHub to show whether the branch is behind.", now) }
          : { review: "unreadable" as const }),
      };
    case "draft":
    case "closed":
      return { outcome: "blocked", message };
  }
}

/* Why: Paws brings a branch onto main only, so a branch behind another base needs a person. */
function behind({ change }: ChangeState): Omit<SerialMergeResult, "merged" | "branch"> {
  const message = `GitHub refused the merge: the branch is behind ${change.base.branch}`;
  return change.base.branch === PAWS_BASE_BRANCH
    ? { outcome: "sha_moved", base: change.base.commit, message }
    : { outcome: "merge_denied", why: "behind", reason: message, message };
}

export function cancelled(branch: string): SerialMergeResult {
  return { merged: false, outcome: "blocked", branch, message: "merge cancelled" };
}

type Sent = Awaited<ReturnType<MergeLane["host"]["merge"]>>;
type Unconfirmed = { stopped: SerialMergeResult };

async function sendMerge(
  lane: MergeLane,
  first: ReadyToMerge<"merge">,
  commit: { title: string; message: string },
  check: () => Promise<Checked>,
  begin: () => Promise<AbortSignal>,
): Promise<Sent | Unconfirmed> {
  const { head } = first;
  const unconfirmed: Unconfirmed = {
    stopped: {
      merged: false,
      outcome: "unknown",
      branch: lane.branch,
      head,
      message: "Waiting for GitHub to confirm the squash outcome.",
    },
  };
  let ready = first;
  for (const [attempt, delay] of [...UNKNOWN_RETRY_MS, null].entries()) {
    const signal = await begin();
    // Why: A person can stop the work up to that moment. From then on a stop waits for the outcome.
    if (await lane.isCancelled())
      return attempt === 0 ? { stopped: cancelled(lane.branch) } : unconfirmed;
    const sent = await lane.host
      .merge({ ready, ...commit }, { signal })
      .catch((error: unknown): Extract<Sent, { outcome: "unknown" }> => {
        if (!signal.aborted) throw error;
        return { outcome: "unknown", message: "GitHub didn't answer in time." };
      });
    if (sent.outcome !== "unknown")
      return attempt === 0 || sent.outcome === "merged" ? sent : unconfirmed;
    if (sent.retryAt !== undefined) {
      /* Why: A host that names a time to ask again didn't take this merge. That says nothing about one sent before it. */
      const NoMerge = attempt === 0 ? MergeCallError : HostReadError;
      throw new NoMerge(sent.message, Math.max(0, sent.retryAt - lane.now()));
    }
    if (await lane.isCancelled()) return unconfirmed;
    if (delay === null) {
      /* Why: GitHub can still merge for a moment after its answer got lost. */
      await lane.sleep(LANDS_MS);
      if (await notMerged(lane)) throw new MergeCallError(sent.message);
      return unconfirmed;
    }
    await lane.sleep(delay);
    const again = await check();
    if ("stopped" in again) return (await notMerged(lane)) ? again : unconfirmed;
    ready = again.ready;
  }
  return unconfirmed;
}

async function notMerged(lane: MergeLane): Promise<boolean> {
  const read = await lane.host.changes.read(lane.change);
  return read.state === "ready" && read.value !== null && read.value.state !== "merged";
}

export type MergeCalls = {
  /* Invariant: It runs right before each merge call and stores that one may be in flight. The call ends with its signal. */
  beforeMergeCall(head: string): Promise<AbortSignal>;
  beforeSquash?(): Promise<boolean>;
};

export async function mergeOnHost(
  lane: MergeLane,
  expected: Expected,
  commit: { title: string; message: string; summary: string },
  calls: MergeCalls,
): Promise<SerialMergeResult> {
  const { branch } = lane;
  const { head } = expected;
  const result = (rest: Omit<SerialMergeResult, "merged" | "branch">): SerialMergeResult => ({
    merged: false,
    branch,
    head,
    ...rest,
  });
  if (await lane.isCancelled()) return cancelled(branch);
  await lane.authorize?.();
  const check = () => checkAgain(lane, expected);
  let checked = await check();
  if ("stopped" in checked) return checked.stopped;
  if (calls.beforeSquash && ((await calls.beforeSquash()) || (await lane.isCancelled())))
    return cancelled(branch);
  const { title, message } = commit;
  for (let retry = 0; ; retry++) {
    const begin = () => calls.beforeMergeCall(head);
    const sent = await sendMerge(lane, checked.ready, { title, message }, check, begin);
    if ("stopped" in sent) return sent.stopped;
    switch (sent.outcome) {
      case "merged":
        return {
          merged: true,
          outcome: "merged",
          branch,
          head,
          sha: sent.commit,
          summary: commit.summary,
        };
      case "head_moved":
        return result({ outcome: "sha_moved", message: "pull request head changed before merge" });
      case "conflict":
        return result({
          outcome: "conflict",
          base: expected.base,
          message: "GitHub reports the pull request conflicts",
        });
      case "refused":
        return result(await refused(lane, head, sent, commit.summary));
      case "unknown":
        throw new MergeCallError(sent.message);
      case "base_moved":
        break;
    }
    if (retry === BASE_MODIFIED_RETRIES)
      return result({
        outcome: "conflict",
        base: expected.base,
        message: "GitHub kept refusing: main moved",
      });
    /* Why: One GitHub API can still show the old main when the other shows the new one. */
    if (checked.onMain && sent.base !== checked.ready.base) return result(mainMoved(sent.base));
    await lane.sleep(BASE_MODIFIED_RETRY_MS);
    checked = await check().catch((error: unknown) => {
      if (!(error instanceof HostReadError)) throw error;
      /* Why: The host refused the merge call, so no merge can be in flight. */
      throw new MergeCallError(error.message, error.retryAfterMs);
    });
    if ("stopped" in checked) return checked.stopped;
  }
}

async function refused(
  lane: MergeLane,
  head: string,
  { why, message: reason }: Extract<Sent, { outcome: "refused" }>,
  summary: string,
): Promise<Omit<SerialMergeResult, "merged" | "branch">> {
  if (why === "checks" || why === "behind") {
    const read = await readState(lane, head);
    const { state, readiness } = read;
    if (readiness.outcome === "ci_failed" || readiness.outcome === "pending")
      return {
        outcome: "blocked",
        message: readiness.message,
        readiness: await withLogs(lane, read),
      };
    if (why === "behind" && state?.behindBase.known && state.behindBase.value) return behind(state);
  }
  return { outcome: "merge_denied", why, summary, reason, message: `merge failed: ${reason}` };
}
