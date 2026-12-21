import {
  enqueueOutboxOnceSteps,
  getOutboxSteps,
  recordSessionActivitySteps,
  getWorkItemSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { journalCaught } from "../journal";
import type { ProgressUpdate, TrackerAdapter } from "../linear";
import { findOpenQuestionSteps } from "../questions";
import { KEEPALIVE_MS } from "./activity";
import { AFTER_PULL_REQUEST_RESPONSE, CLOSEOUT_KEEPALIVE_PREFIX } from "./activity-policy";
import { activitySession, hasPublishedPullRequestSteps } from "./item-reads";
import { sessionProgressSteps, type Deferred } from "./session-activity";
import {
  CLOSEOUT_KEEPALIVE_MS,
  closeoutKeepaliveLine,
  runningCloseoutSteps,
  type LinearSessionProgress,
} from "./session-progress";
import { statusLineSteps, type StatusWait } from "./status-lines";

export type ProgressPostState = {
  readonly store: Db;
  readonly options: { readonly journal?: (line: string) => void };
  readonly posts: (() => Promise<void>)[];
  readonly posting: {
    get(): Promise<void> | null;
    set(posting: Promise<void> | null): void;
  };
  readonly now: () => number;
  readonly flush: () => Promise<void>;
  readonly jobCurrentSteps: (q: Q, itemId: string) => Steps<boolean>;
  readonly tracker: () => TrackerAdapter | null;
};

export type ActivityKind = "thought" | "action" | "response" | "error";

export type ActivityDetails = Pick<ProgressUpdate, "id" | "ephemeral" | "action"> & {
  deduplicateThought?: boolean;
  proof?: readonly string[];
  /** Runs whose Connections reads this body may carry; delivery rechecks them before each post. */
  readRunIds?: readonly string[];
};

export type KeepaliveOperation = {
  sessionId: string | null;
  controller: AbortController;
  progress: string | null;
  refreshCloseout?: () => Promise<void>;
};

export function* deferredSteps<T>(q: Q, value: Deferred<T>): Steps<T> {
  return typeof value === "function" ? yield* (value as (q: Q) => Steps<T>)(q) : value;
}

export function post(
  state: ProgressPostState,
  item: WorkItemRecord,
  kind: ActivityKind,
  body: string,
  key: Deferred<string>,
  details: Deferred<ActivityDetails> = {},
  delivery?: "critical" | "ordered",
): Promise<number | undefined> {
  const jobCurrentSteps = (q: Q) => state.jobCurrentSteps(q, item.id);
  const posted = (q: Q, resolved: ActivityDetails) =>
    postSteps(state, q, item, kind, body, key, resolved, delivery);
  return queuePost(state, item.id, function* (q) {
    if (!(yield* jobCurrentSteps(q))) return undefined;
    return yield* posted(q, yield* deferredSteps(q, details));
  });
}

export async function postWhileReporting(
  state: ProgressPostState,
  item: WorkItemRecord,
  kind: ActivityKind,
  body: Deferred<string>,
  key: Deferred<string>,
  details: Pick<ProgressUpdate, "id" | "ephemeral" | "action"> = {},
  allowed?: () => void,
): Promise<boolean> {
  return (
    (await queuePost(state, item.id, (q) =>
      postWhileReportingSteps(state, q, item, kind, body, key, details, allowed),
    )) === true
  );
}

function* postWhileReportingSteps(
  state: ProgressPostState,
  q: Q,
  item: WorkItemRecord,
  kind: ActivityKind,
  body: Deferred<string>,
  key: Deferred<string>,
  details: Pick<ProgressUpdate, "id" | "ephemeral" | "action">,
  allowed?: () => void,
): Steps<boolean> {
  const idempotencyKey = yield* deferredSteps(q, key);
  if (!(yield* canReportProgressSteps(state, q, item.id))) return false;
  allowed?.();
  yield* postSteps(state, q, item, kind, yield* deferredSteps(q, body), idempotencyKey, details);
  return true;
}

export function queuePost<T>(
  state: ProgressPostState,
  itemId: string,
  body: (q: Q) => Steps<T>,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    state.posts.push(async () => {
      try {
        resolve(await state.store.transaction(body));
      } catch (error) {
        journalCaught(error, "orchestrator.post", itemId, undefined, state.options.journal);
        resolve(undefined);
      }
    });
    if (state.posting.get() === null) state.posting.set(drainPosts(state));
  });
}

async function drainPosts(state: ProgressPostState): Promise<void> {
  await Promise.resolve();
  for (let next = state.posts.shift(); next; next = state.posts.shift()) await next();
  state.posting.set(null);
}

export function flushPosts(state: ProgressPostState): Promise<void> {
  return state.posting.get() ?? Promise.resolve();
}

export function startKeepalive(
  state: ProgressPostState,
  item: WorkItemRecord,
  live: KeepaliveOperation,
  sessionProgress: LinearSessionProgress | null,
  key: string,
): () => void {
  let timer: ReturnType<typeof setInterval>;
  let active = "";
  const checkKey = (check: { id: string; attempt: number; startedAt: number } | null) =>
    check ? JSON.stringify([check.id, check.attempt, check.startedAt]) : "";
  const schedule = () => {
    clearInterval(timer);
    timer = setInterval(
      () => {
        if (live.controller.signal.aborted) return;
        const expected = active;
        const now = state.now();
        const progress = live.progress;
        const postKey = expected
          ? `${CLOSEOUT_KEEPALIVE_PREFIX}${key}:${now}`
          : `${key}:keep:${now}`;
        void postKeepalive(state, item, postKey, function* (q) {
          if (expected) {
            const check = yield* runningCloseoutSteps(q, item.id);
            return check &&
              checkKey(check) === expected &&
              now - check.startedAt >= CLOSEOUT_KEEPALIVE_MS
              ? [closeoutKeepaliveLine(check, now)]
              : [];
          }
          return [
            sessionProgress ? yield* sessionProgress.steps.keepalive(q, progress) : progress,
            sessionProgress ? yield* sessionProgress.steps.keepalive(q, null) : undefined,
            `Working on ${item.linearIdentifier}.`,
          ];
        })
          .then((allowed) => (allowed ? state.flush() : undefined))
          .catch((error: unknown) => journalCaught(error, "orchestrator.keepalive", item.id));
      },
      active ? CLOSEOUT_KEEPALIVE_MS : KEEPALIVE_MS,
    );
    timer.unref?.();
  };
  live.refreshCloseout = async () => {
    if (!live.sessionId) return;
    const session = (q: Q) => sessionProgressSteps(state, q, item);
    await queuePost(state, item.id, function* (q) {
      const next = checkKey(yield* runningCloseoutSteps(q, item.id));
      if (!live.refreshCloseout || live.controller.signal.aborted || next === active) return;
      active = next;
      schedule();
      const progress = yield* session(q);
      if (progress) yield* progress.refreshCloseout(q);
    });
  };
  schedule();
  return () => {
    clearInterval(timer);
    delete live.refreshCloseout;
  };
}

/**
 * The ephemeral keepalive. The outbox does not store a line that repeats the session's last
 * thought, so the next line is tried, and the session still hears from Paws in time.
 */
export async function postKeepalive(
  state: ProgressPostState,
  item: WorkItemRecord,
  key: string,
  lines: Deferred<readonly (string | null | undefined)[]>,
): Promise<boolean> {
  return (
    (await queuePost(state, item.id, (q) => postKeepaliveSteps(state, q, item, key, lines))) ===
    true
  );
}

function* postKeepaliveSteps(
  state: ProgressPostState,
  q: Q,
  item: WorkItemRecord,
  key: string,
  deferredLines: Deferred<readonly (string | null | undefined)[]>,
): Steps<boolean> {
  const closeout = key.startsWith(CLOSEOUT_KEEPALIVE_PREFIX);
  if (!(yield* canReportProgressSteps(state, q, item.id, false, closeout))) return false;
  const lines = yield* deferredSteps(q, deferredLines);
  const tried = new Set<string>();
  for (const line of lines) {
    if (!line?.trim() || tried.has(line)) continue;
    const idempotencyKey = tried.size === 0 ? key : `${key}:${tried.size}`;
    tried.add(line);
    const id = yield* postSteps(
      state,
      q,
      item,
      "thought",
      line,
      idempotencyKey,
      { ephemeral: true },
      "critical",
    );
    if (id === undefined || (yield* getOutboxSteps(q, id))?.idempotencyKey === idempotencyKey)
      break;
  }
  return true;
}

export function postStatusLine(
  state: ProgressPostState,
  itemId: string,
  wait: StatusWait,
  since: number,
): Promise<boolean> {
  const now = state.now();
  const posted = (q: Q, item: WorkItemRecord, body: string, key: string) =>
    postSteps(state, q, item, "response", body, key, {}, "ordered");
  return queuePost(state, itemId, function* (q) {
    const line = yield* statusLineSteps(q, itemId, wait, since, now);
    const item = yield* getWorkItemSteps(q, itemId);
    if (typeof line !== "object" || !item) return line;
    return (yield* posted(q, item, line.body, line.key)) === undefined ? "skip" : "posted";
  })
    .then(async (line) => {
      if (line === "posted") await state.flush();
      return line !== "end";
    })
    .catch((error: unknown) => {
      journalCaught(error, "orchestrator.statusLine", itemId, undefined, state.options.journal);
      return true;
    });
}

export function* postSteps(
  state: Pick<ProgressPostState, "jobCurrentSteps" | "now">,
  q: Q,
  item: WorkItemRecord,
  kind: ActivityKind,
  body: string,
  postKey: Deferred<string>,
  details: ActivityDetails = {},
  delivery?: "critical" | "ordered",
): Steps<number | undefined> {
  const key = yield* deferredSteps(q, postKey);
  if (!(yield* state.jobCurrentSteps(q, item.id))) return;
  const current = yield* getWorkItemSteps(q, item.id);
  if (current === null || current.state === "cancelled") return;
  const linearSession = activitySession(current);
  // Work with no Linear issue has no Linear session: its Paws session keeps the timeline alone.
  const sessionId = linearSession ?? (current.linearIssueId === null ? current.sessionId : null);
  if (sessionId === null || body.trim() === "") return;
  const closeout =
    kind === "thought" && details.ephemeral === true && key.startsWith(CLOSEOUT_KEEPALIVE_PREFIX);
  if (
    !(yield* canReportProgressSteps(
      state,
      q,
      item.id,
      key === `${item.id}:repository` ||
        key.startsWith("paused-runner:") ||
        key.startsWith(`${item.id}:policy-read:`),
      closeout,
    )) &&
    (kind === "thought" ||
      kind === "action" ||
      (yield* hasPublishedPullRequestSteps(q, sessionId))) &&
    !(kind === "response" && AFTER_PULL_REQUEST_RESPONSE.test(key)) &&
    !(kind === "thought" && key.startsWith("pull-request-opened:"))
  )
    return;
  const { deduplicateThought, ...activity } = details;
  if (linearSession === null) {
    if (details.ephemeral !== true)
      yield* recordSessionActivitySteps(q, {
        sessionId,
        itemId: item.id,
        kind,
        body,
        sourceKey: `post:${key}`,
        now: state.now(),
      });
    return;
  }
  return yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "activity",
    orderingKey: sessionId,
    idempotencyKey: key,
    delivery,
    deduplicateThought,
    payload: { ...activity, sessionId, itemId: item.id, issueId: item.linearIssueId, kind, body },
    now: state.now(),
  });
}

export function* canReportProgressSteps(
  state: Pick<ProgressPostState, "jobCurrentSteps">,
  q: Q,
  itemId: string,
  whileQueued = false,
  closeoutKeepalive = false,
): Steps<boolean> {
  if (!(yield* state.jobCurrentSteps(q, itemId))) return false;
  const item = yield* getWorkItemSteps(q, itemId);
  if (item === null || item.cancelRequested) return false;
  if (
    !["running", "verifying", "merge_queue"].includes(item.state) &&
    !(whileQueued && item.state === "queued")
  )
    return false;
  const sessionId = activitySession(item) ?? (item.linearIssueId === null ? item.sessionId : null);
  return (
    sessionId === null ||
    ((yield* findOpenQuestionSteps(q, sessionId)) === null &&
      (closeoutKeepalive || !(yield* hasPublishedPullRequestSteps(q, sessionId))))
  );
}

export function* postPreparingSteps(
  state: ProgressPostState,
  q: Q,
  itemId: string,
  runId: string,
  runnerName: string,
): Steps<void> {
  const item = yield* getWorkItemSteps(q, itemId);
  if (item?.currentRunId !== runId) return;
  yield* postSteps(
    state,
    q,
    item,
    "thought",
    `Preparing the checkout and runtimes on ${runnerName}.`,
    `preparing:${itemId}:${runId}`,
    { deduplicateThought: false },
    "ordered",
  );
}
