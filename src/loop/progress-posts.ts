import {
  recordSessionActivitySteps,
  getWorkItemSteps,
  type SessionMessageFacts,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
  pullRequestOpenPostedSteps,
} from "../db";
import { journalCaught } from "../journal";
import type { ProgressUpdate } from "../core";
import { findOpenQuestionSteps } from "../questions";
import { KEEPALIVE_MS } from "./activity";
import { sessionProgressSteps, type Deferred, type PostKey } from "./session-activity";
import {
  CLOSEOUT_KEEPALIVE_MS,
  closeoutKeepaliveLine,
  runningCloseoutSteps,
  type LinearSessionProgress,
} from "./session-progress";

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
};

export type ActivityKind = "thought" | "action" | "response" | "error";

/* Why: What the caller knows about a post that decides whether it may still be shown. */
type PostRules = {
  /* Why: The post is meant for a session whose pull request is open, where other posts are kept back. */
  afterPullRequest?: true;
  whileQueued?: true;
  closeoutKeepalive?: boolean;
};

export type ActivityDetails = Pick<ProgressUpdate, "id" | "ephemeral" | "action"> &
  Pick<SessionMessageFacts, "about" | "author" | "detail"> &
  PostRules;

export type KeepaliveOperation = {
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
  key: Deferred<PostKey>,
  details: Deferred<ActivityDetails> = {},
): Promise<void> {
  const jobCurrentSteps = (q: Q) => state.jobCurrentSteps(q, item.id);
  const posted = (q: Q, resolved: ActivityDetails) =>
    postSteps(state, q, item, kind, body, key, resolved);
  return queuePost(state, item.id, function* (q) {
    if (yield* jobCurrentSteps(q)) yield* posted(q, yield* deferredSteps(q, details));
  });
}

export async function postWhileReporting(
  state: ProgressPostState,
  item: WorkItemRecord,
  kind: ActivityKind,
  body: Deferred<string>,
  key: Deferred<PostKey>,
  details: ActivityDetails = {},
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
  key: Deferred<PostKey>,
  details: ActivityDetails,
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

type SessionProgress = LinearSessionProgress | null;

type Keepalive = { key: string; closeout: boolean };

const keepaliveKey = (key: string, now: number, closeout: boolean) =>
  closeout ? `closeout-keepalive:${key}:${now}` : `${key}:keep:${now}`;

/* Invariant: The sign of life for a turn that no control plane sits beside. True when one was due. */
export async function postDueKeepalive(
  state: ProgressPostState,
  item: WorkItemRecord,
  live: KeepaliveOperation,
  sessionProgress: SessionProgress,
  key: string,
  keptAt: number,
): Promise<boolean> {
  const now = state.now();
  const check = await state.store.run((q) => runningCloseoutSteps(q, item.id));
  const since = Math.max(keptAt, check?.startedAt ?? 0);
  if (now - since < (check ? CLOSEOUT_KEEPALIVE_MS : KEEPALIVE_MS)) return false;
  const line = { key: keepaliveKey(key, now, check !== null), closeout: check !== null };
  const allowed = await postKeepalive(state, item, line, function* (q) {
    if (check) return [closeoutKeepaliveLine(check, now)];
    return [
      sessionProgress ? yield* sessionProgress.steps.keepalive(q, live.progress) : live.progress,
      sessionProgress ? yield* sessionProgress.steps.keepalive(q, null) : undefined,
      `Working on ${item.key}.`,
    ];
  });
  if (allowed) await state.flush();
  return true;
}

export function startKeepalive(
  state: ProgressPostState,
  item: WorkItemRecord,
  live: KeepaliveOperation,
  sessionProgress: SessionProgress,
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
        const closeout = expected !== "";
        const line = { key: keepaliveKey(key, now, closeout), closeout };
        void postKeepalive(state, item, line, function* (q) {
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
            `Working on ${item.key}.`,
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

async function postKeepalive(
  state: ProgressPostState,
  item: WorkItemRecord,
  keepalive: Keepalive,
  lines: Deferred<readonly (string | null | undefined)[]>,
): Promise<boolean> {
  return (
    (await queuePost(state, item.id, (q) =>
      postKeepaliveSteps(state, q, item, keepalive, lines),
    )) === true
  );
}

function* postKeepaliveSteps(
  state: ProgressPostState,
  q: Q,
  item: WorkItemRecord,
  { key, closeout }: Keepalive,
  deferredLines: Deferred<readonly (string | null | undefined)[]>,
): Steps<boolean> {
  if (!(yield* canReportProgressSteps(state, q, item.id, false, closeout))) return false;
  const lines = yield* deferredSteps(q, deferredLines);
  const line = lines.find((entry) => entry?.trim());
  if (line)
    yield* postSteps(state, q, item, "thought", line, key, {
      ephemeral: true,
      closeoutKeepalive: closeout,
    });
  return true;
}

export function* postSteps(
  state: Pick<ProgressPostState, "jobCurrentSteps" | "now">,
  q: Q,
  item: WorkItemRecord,
  kind: ActivityKind,
  body: string,
  postKey: Deferred<PostKey>,
  details: ActivityDetails = {},
): Steps<void> {
  const resolved = yield* deferredSteps(q, postKey);
  const { key, series } =
    typeof resolved === "string" ? { key: resolved, series: undefined } : resolved;
  if (!(yield* state.jobCurrentSteps(q, item.id))) return;
  const current = yield* getWorkItemSteps(q, item.id);
  if (current === null || current.state === "cancelled") return;
  const sessionId = current.sessionId;
  if (sessionId === null || body.trim() === "") return;
  const { about, author, detail } = details;
  if (
    !(yield* canReportProgressSteps(
      state,
      q,
      item.id,
      details.whileQueued === true,
      details.closeoutKeepalive === true,
    )) &&
    (kind === "thought" || kind === "action" || (yield* pullRequestOpenPostedSteps(q, item.id))) &&
    details.afterPullRequest !== true
  )
    return;
  if (details.ephemeral !== true)
    yield* recordSessionActivitySteps(q, {
      sessionId,
      itemId: item.id,
      kind,
      body,
      sourceKey: `post:${key}`,
      ...(about ? { about } : {}),
      ...(author ? { author } : {}),
      ...(detail ? { detail } : {}),
      ...(series ? { series } : {}),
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
  const sessionId = item.sessionId;
  return (
    sessionId === null ||
    ((yield* findOpenQuestionSteps(q, sessionId)) === null &&
      (closeoutKeepalive || !(yield* pullRequestOpenPostedSteps(q, item.id))))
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
  );
}
