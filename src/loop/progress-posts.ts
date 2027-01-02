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
import type { SessionActivityKind } from "../core";
import { findOpenQuestionSteps } from "../questions";
import { type Deferred } from "./session-activity";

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

type PostDetails = {
  /* Why: Only matters until the next message. */
  temporary?: true;
};

export type ActivityDetails = PostDetails &
  SessionMessageFacts & {
    /* Why: These show where other posts are kept back: once the pull request is open, or before work runs. */
    afterPullRequest?: true;
    whileQueued?: true;
  };

export function* deferredSteps<T>(q: Q, value: Deferred<T>): Steps<T> {
  return typeof value === "function" ? yield* (value as (q: Q) => Steps<T>)(q) : value;
}

export function post(
  state: ProgressPostState,
  item: WorkItemRecord,
  kind: SessionActivityKind,
  body: string,
  key: Deferred<string>,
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
  kind: SessionActivityKind,
  body: Deferred<string>,
  key: Deferred<string>,
  details: PostDetails = {},
): Promise<boolean> {
  return (
    (await queuePost(state, item.id, (q) =>
      postWhileReportingSteps(state, q, item, kind, body, key, details),
    )) === true
  );
}

function* postWhileReportingSteps(
  state: ProgressPostState,
  q: Q,
  item: WorkItemRecord,
  kind: SessionActivityKind,
  body: Deferred<string>,
  key: Deferred<string>,
  details: PostDetails,
): Steps<boolean> {
  const idempotencyKey = yield* deferredSteps(q, key);
  if (!(yield* canReportProgressSteps(state, q, item.id))) return false;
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

export function* postSteps(
  state: Pick<ProgressPostState, "jobCurrentSteps" | "now">,
  q: Q,
  item: WorkItemRecord,
  kind: SessionActivityKind,
  body: string,
  postKey: Deferred<string>,
  details: ActivityDetails = {},
): Steps<void> {
  const key = yield* deferredSteps(q, postKey);
  if (!(yield* state.jobCurrentSteps(q, item.id))) return;
  const current = yield* getWorkItemSteps(q, item.id);
  if (current === null || current.state === "cancelled") return;
  const sessionId = current.sessionId;
  if (sessionId === null || body.trim() === "") return;
  if (
    !(yield* canReportProgressSteps(state, q, item.id, details.whileQueued)) &&
    (kind === "thought" || kind === "action" || (yield* pullRequestOpenPostedSteps(q, item.id))) &&
    !details.afterPullRequest
  )
    return;
  yield* recordSessionActivitySteps(q, {
    sessionId,
    itemId: item.id,
    kind,
    body,
    sourceKey: `post:${key}`,
    about: details.about,
    author: details.author,
    temporary: details.temporary,
    now: state.now(),
  });
}

export function* canReportProgressSteps(
  state: Pick<ProgressPostState, "jobCurrentSteps">,
  q: Q,
  itemId: string,
  whileQueued = false,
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
      !(yield* pullRequestOpenPostedSteps(q, item.id)))
  );
}
