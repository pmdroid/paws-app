import { TERMINAL_WORK_ITEM_STATES, ulid, type TaskMode } from "../core";
import {
  auditWorkspaceAccess,
  auditWorkspaceAccessSteps,
  cancelUnhandledJobSteps,
  enqueueCommandJob,
  getTaskModesSteps,
  getWorkItem,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  ITEM_DEPENDENCY,
  itemFiledIssuesSteps,
  linearSessionClientIdSteps,
  recordItemFiledIssueSteps,
  workspaceMember,
  workspaceMemberUsable,
  workspaceReachesItemSteps,
  workspaceSessionIdsSteps,
  workStartForKeySteps,
  workStartsForKeyPrefixSteps,
  workStartSteps,
  type Db,
  type Job,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { pawsAnswererId, pawsOnlySession } from "../questions";
import { actorRefusalSteps, retryRacedWrite, saveAndStartWorkSteps } from "../work-start";
import { canAct } from "../workspace";
import { recordSessionAction, recordSessionActionSteps } from "./timeline";

/**
 * `POST /api/session/messages` with `{ itemId, message, requestId?, startFresh? }`: a message
 * written on the Paws session page. It takes the path a prompt in the Linear agent session takes.
 */
export const SESSION_MESSAGE_PATH = "/api/session/messages";

/** The job the web process queues for the worker that owns the run. */
export const SESSION_MESSAGE_JOB = "session.message";

const MAX_MESSAGE = 10_000;
const MAX_REQUEST_ID = 100;

export const SESSION_MESSAGE_REFUSED = "You cannot send messages to this work.";
export const SESSION_MESSAGE_NOT_RUNNING =
  "This work has no Linear agent session, so a message reaches it only while its agent runs.";
export const START_FRESH_NOT_FINISHED =
  "Start fresh begins again on finished or stopped work. Stop this work first.";
export const START_FRESH_NEEDS_SESSION =
  "Start fresh needs a Linear agent session on this work for now.";
const START_FRESH_SUPERSEDED =
  "This work already started fresh. Continue on the new session instead.";
const START_FRESH_NOT_STARTED = "Start fresh begins from work that has started.";
const START_FRESH_KEY_TAKEN =
  "That request id is already used by other work. Try Start fresh again.";
const NOT_AVAILABLE = "This session is not available.";
const FRESH_START_KEY = "session.start_fresh:";

const freshStartPrefix = (itemId: string) => `${FRESH_START_KEY}${itemId}:`;
const freshStartKey = (itemId: string, requestId: string) =>
  `${freshStartPrefix(itemId)}${requestId}`;

/** Work that started in Paws with no source: it has no outside issue and no Linear session. */
const isNativeWork = (item: Pick<WorkItemRecord, "linearIssueId" | "sessionKey" | "issue">) =>
  pawsOnlySession(item) && item.issue === null;

/** Hands a checked message to the orchestrator of the worker that owns the run. */
export type SendSessionMessage = (input: {
  itemId: string;
  body: string;
  key: string;
  actorId: string;
  startFresh?: boolean;
  requestedAt: number;
}) => Promise<"sent" | "not_running" | "rejected">;

export type SessionMessageOptions = {
  store: Db;
  principal: { workspaceId: string; userId: string } | undefined;
  /** Linear sessions the signed-in person can see. */
  sessionIds: readonly string[] | undefined;
  send: SendSessionMessage;
  now?: () => number;
  /** The web process queues the message for a worker instead of sending it itself. */
  queue?: boolean;
};

type QueuedMessage = {
  itemId: string;
  message: string;
  key: string;
  /** The caller's request id, which keys a fresh start's new work. */
  requestId?: string;
  startFresh: boolean;
  workspaceId: string;
  userId: string;
  requestedAt: number;
};

/** Whether a person may send a message, or Start fresh, on an item; `missing` means they can't see it. */
export type SessionMessagePermission =
  | { status: "missing" }
  | { status: "refused"; subject: string }
  | { status: "conflict"; error: string }
  | { status: "allowed"; item: WorkItemRecord; actorId: string; name: string };

type DeliverResult =
  | { outcome: "sent" }
  | { outcome: "not_running" }
  | { outcome: "rejected" }
  | { outcome: "conflict"; error: string }
  | { outcome: "refused"; error: string };

/**
 * Who may send: a message is a prompt, and Start fresh is a new delegation, so each keeps the
 * permission that action has in Linear. Answering, deciding and bypassing are checked by their own
 * routes and are not granted by this one.
 */
export async function sessionMessagePermission(
  store: Db,
  input: { itemId: string; startFresh: boolean },
  principal: { workspaceId: string; userId: string },
  sessionIds: readonly string[],
): Promise<SessionMessagePermission> {
  const item = await getWorkItem(store, input.itemId);
  if (item === null) return { status: "missing" };
  const pawsOnly = pawsOnlySession(item);
  const native = isNativeWork(item);
  const viewer = { workspaceId: principal.workspaceId, sessionIds };
  if (!(await store.run((q) => workspaceReachesItemSteps(q, item, viewer))))
    return { status: "missing" };
  const member = await workspaceMember(store, principal.workspaceId, principal.userId);
  if (!workspaceMemberUsable(member)) return { status: "missing" };
  const subject = `${item.key} ${input.startFresh ? "start_fresh" : "message"}`;
  // Work with no source keeps the start policy's delegation check for Start fresh.
  if (input.startFresh && native) {
    const refusal = await store.run((q) =>
      actorRefusalSteps(q, { workspaceId: principal.workspaceId, userId: principal.userId }),
    );
    if (refusal) return { status: "refused", subject };
  }
  // On Linear work the message is the member's Linear prompt; with no Linear session it is theirs.
  const actorId = pawsOnly ? pawsAnswererId(principal.userId) : member.linearUserId?.trim() || "";
  const action = input.startFresh ? "delegate" : "prompt";
  if (!actorId || !canAct({ id: actorId, member }, action).allowed)
    return { status: "refused", subject };
  if (input.startFresh) {
    if (pawsOnly && !native) return { status: "conflict", error: START_FRESH_NEEDS_SESSION };
    if (!(TERMINAL_WORK_ITEM_STATES as readonly string[]).includes(item.state))
      return { status: "conflict", error: START_FRESH_NOT_FINISHED };
    if (native) {
      // A dismissed proposal is terminal, but it never started; it is not finished work.
      const start = await store.run((q) => workStartSteps(q, item.id));
      if (start !== null && start.startedAt === null)
        return { status: "conflict", error: START_FRESH_NOT_STARTED };
    }
  }
  return { status: "allowed", item, actorId, name: member.name };
}

/**
 * Start a finished native item's fresh session through the start command, once for its request id.
 * The old item, its runs and its approvals stay untouched; the new item gets a new key, branch,
 * repository binding and approval state, and is linked to the old item as its provenance.
 */
function* freshNativeWorkSteps(
  q: Q,
  message: QueuedMessage,
  permission: Extract<SessionMessagePermission, { status: "allowed" }>,
): Steps<DeliverResult> {
  const current = yield* getWorkItemSteps(q, permission.item.id, true);
  if (current === null) return { outcome: "rejected" };
  if (!isNativeWork(current)) return { outcome: "conflict", error: START_FRESH_NEEDS_SESSION };
  if (!(TERMINAL_WORK_ITEM_STATES as readonly string[]).includes(current.state))
    return { outcome: "conflict", error: START_FRESH_NOT_FINISHED };
  const start = yield* workStartSteps(q, current.id);
  if (start !== null && start.startedAt === null)
    return { outcome: "conflict", error: START_FRESH_NOT_STARTED };
  const requestId = message.requestId ?? message.key;
  const key = freshStartKey(current.id, requestId);
  // A New work key can be anything, including our prefix. Only a child this item recorded as
  // its fresh start counts, so unrelated work can neither replay nor supersede the request.
  const linkedChildren = new Set(
    (yield* itemFiledIssuesSteps(q, current.id))
      .filter((row) => row.sourceKind === ITEM_DEPENDENCY)
      .map((row) => row.sourceRef),
  );
  const existing = yield* workStartForKeySteps(q, message.workspaceId, key);
  if (existing !== null) {
    if (!linkedChildren.has(existing.itemId))
      return { outcome: "conflict", error: START_FRESH_KEY_TAKEN };
    const prior = yield* getWorkItemSteps(q, existing.itemId);
    return prior === null
      ? { outcome: "conflict", error: START_FRESH_SUPERSEDED }
      : { outcome: "sent" };
  }
  const earlier = yield* workStartsForKeyPrefixSteps(
    q,
    message.workspaceId,
    freshStartPrefix(current.id),
  );
  if (earlier.some((row) => linkedChildren.has(row.itemId)))
    return { outcome: "conflict", error: START_FRESH_SUPERSEDED };
  const bound = yield* getWorkItemRepositorySteps(q, current.id);
  const modes = yield* getTaskModesSteps(q, [current.id]);
  const repository = bound ? `${bound.owner}/${bound.repo}` : (start?.repository ?? null);
  const mode: TaskMode = start?.mode ?? modes.get(current.id) ?? "code";
  const original = current.brief?.issue;
  const title = (current.title.trim() || current.key).slice(0, 200);
  const description = original?.description?.trim() || title;
  const started = yield* saveAndStartWorkSteps(q, {
    actor: { workspaceId: message.workspaceId, userId: message.userId },
    title,
    brief: `${description}\n\nFollow-up instructions:\n${message.message}`,
    acceptanceCriteria: original?.acceptanceCriteria ?? null,
    repository,
    mode,
    source: null,
    idempotencyKey: key,
    createOnly: true,
    needsApproval: false,
    now: message.requestedAt,
  });
  if (!started.ok) {
    if (started.refusal.reason === "actor") {
      const subject = `${current.key} ${message.key}`;
      yield* auditWorkspaceAccessSteps(q, {
        workspaceId: message.workspaceId,
        userId: message.userId,
        action: "session.message.refused",
        subject,
        now: message.requestedAt,
      });
      return { outcome: "refused", error: started.refusal.message };
    }
    if (started.refusal.reason === "changed") {
      // A concurrent fresh start for this same request may have created and linked its child.
      const raced = yield* workStartForKeySteps(q, message.workspaceId, key);
      if (raced !== null) {
        const links = yield* itemFiledIssuesSteps(q, current.id);
        if (
          links.some((row) => row.sourceKind === ITEM_DEPENDENCY && row.sourceRef === raced.itemId)
        )
          return { outcome: "sent" };
        return { outcome: "conflict", error: START_FRESH_KEY_TAKEN };
      }
      return { outcome: "conflict", error: started.refusal.message };
    }
    return { outcome: "conflict", error: started.refusal.message };
  }
  const fresh = started.item;
  yield* recordItemFiledIssueSteps(q, {
    itemId: current.id,
    sourceKind: ITEM_DEPENDENCY,
    sourceRef: fresh.id,
    identifier: fresh.key,
    title: fresh.title,
    url: null,
    started: true,
    runId: null,
    filedAt: message.requestedAt,
  });
  yield* recordSessionActionSteps(q, {
    item: current,
    workspaceId: message.workspaceId,
    userId: message.userId,
    name: permission.name,
    action: "session.start_fresh",
    body: `${permission.name} started fresh: ${message.message}`,
    key: `message:${message.key}`,
    now: message.requestedAt,
  });
  return { outcome: "sent" };
}

async function deliverNativeFresh(
  store: Db,
  message: QueuedMessage,
  permission: Extract<SessionMessagePermission, { status: "allowed" }>,
): Promise<DeliverResult> {
  return await retryRacedWrite(store, (q) => freshNativeWorkSteps(q, message, permission));
}

async function deliver(
  store: Db,
  message: QueuedMessage,
  permission: Extract<SessionMessagePermission, { status: "allowed" }>,
  send: SendSessionMessage,
): Promise<DeliverResult> {
  if (message.startFresh && isNativeWork(permission.item))
    return await deliverNativeFresh(store, message, permission);
  const outcome = await send({
    itemId: permission.item.id,
    body: message.message,
    key: message.key,
    actorId: permission.actorId,
    ...(message.startFresh ? { startFresh: true } : {}),
    requestedAt: message.requestedAt,
  });
  if (outcome === "not_running") return { outcome: "not_running" };
  if (outcome !== "sent") return { outcome: "rejected" };
  await recordSessionAction(store, {
    item: permission.item,
    workspaceId: message.workspaceId,
    userId: message.userId,
    name: permission.name,
    action: message.startFresh ? "session.start_fresh" : "session.message",
    body: message.startFresh
      ? `${permission.name} started fresh: ${message.message}`
      : `${permission.name} sent a message: ${message.message}`,
    key: `message:${message.key}`,
    now: message.requestedAt,
  });
  return { outcome: "sent" };
}

function parseQueuedMessage(payload: unknown): QueuedMessage | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as Record<string, unknown>;
  const text = (key: string) => typeof value[key] === "string" && value[key] !== "";
  const requestId = value["requestId"];
  return text("itemId") &&
    text("message") &&
    text("key") &&
    text("workspaceId") &&
    text("userId") &&
    typeof value["startFresh"] === "boolean" &&
    Number.isSafeInteger(value["requestedAt"]) &&
    (requestId === undefined ||
      (typeof requestId === "string" &&
        requestId.trim() !== "" &&
        requestId.length <= MAX_REQUEST_ID))
    ? (value as QueuedMessage)
    : null;
}

/**
 * Job handler on the worker. The sender is checked again, as the web request checked them. A
 * refused or superseded message cancels its job, so the same request sent again is checked
 * afresh; a delivered one's finished job absorbs replays.
 */
export async function runQueuedSessionMessage(
  store: Db,
  job: Job,
  send: SendSessionMessage,
  now: () => number = Date.now,
): Promise<"sent" | "not_running" | "rejected" | "refused"> {
  const message = parseQueuedMessage(job.payload);
  const outcome = message === null ? "rejected" : await applyQueuedMessage(store, message, send);
  if (outcome !== "sent")
    await store.run((q) => cancelUnhandledJobSteps(q, job, `Refused: ${outcome}`, now()));
  return outcome;
}

/**
 * A message that reached Paws another way than the session page, such as through a source plugin's
 * session mirror. The sender is checked and the message delivered exactly as a queued one is.
 */
export async function sendSessionMessageAs(
  store: Db,
  message: {
    itemId: string;
    message: string;
    /** Stable for this message, so a replay sends it once. */
    key: string;
    workspaceId: string;
    userId: string;
    requestedAt: number;
  },
  send: SendSessionMessage,
): Promise<"sent" | "not_running" | "rejected" | "refused"> {
  return await applyQueuedMessage(store, { ...message, startFresh: false }, send);
}

async function applyQueuedMessage(
  store: Db,
  message: QueuedMessage,
  send: SendSessionMessage,
): Promise<"sent" | "not_running" | "rejected" | "refused"> {
  const item = await getWorkItem(store, message.itemId);
  const sessionIds = await memberSessionIds(store, item, message);
  const principal = { workspaceId: message.workspaceId, userId: message.userId };
  const permission = await sessionMessagePermission(store, message, principal, sessionIds);
  if (permission.status === "refused") {
    await auditWorkspaceAccess(store, {
      ...principal,
      action: "session.message.refused",
      subject: permission.subject,
      now: message.requestedAt,
    });
    return "refused";
  }
  if (permission.status !== "allowed") return "rejected";
  const delivered = await deliver(store, message, permission, send);
  if (delivered.outcome === "sent") return "sent";
  if (delivered.outcome === "not_running") return "not_running";
  if (delivered.outcome === "refused") return "refused";
  return "rejected";
}

/** The Linear sessions on `item` that a member can see now, read from the store. */
export async function memberSessionIds(
  store: Db,
  item: { sessionKey: string | null } | null,
  member: { workspaceId: string; userId: string },
): Promise<string[]> {
  const sessionKey = item?.sessionKey;
  if (!sessionKey) return [];
  return await store.run(function* (q) {
    const clientId = yield* linearSessionClientIdSteps(q, sessionKey);
    return clientId
      ? yield* workspaceSessionIdsSteps(q, member.workspaceId, member.userId, clientId)
      : [];
  });
}

export async function handleSessionMessage(
  request: Request,
  options: SessionMessageOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== SESSION_MESSAGE_PATH) return null;
  const { store, principal, sessionIds } = options;
  if (principal === undefined || sessionIds === undefined)
    return Response.json({ error: "Sign in to Paws." }, { status: 401 });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  const body = (await request.json().catch(() => null)) as {
    itemId?: unknown;
    message?: unknown;
    requestId?: unknown;
    startFresh?: unknown;
  } | null;
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  const requestId = body?.requestId;
  if (
    typeof body?.itemId !== "string" ||
    body.itemId === "" ||
    message === "" ||
    message.length > MAX_MESSAGE ||
    (requestId !== undefined &&
      (typeof requestId !== "string" ||
        requestId.trim() === "" ||
        requestId.length > MAX_REQUEST_ID)) ||
    (body.startFresh !== undefined && typeof body.startFresh !== "boolean")
  )
    return Response.json({ error: "Send an item and a message." }, { status: 400 });
  const startFresh = body.startFresh === true;
  const now = (options.now ?? Date.now)();
  const permission = await sessionMessagePermission(
    store,
    { itemId: body.itemId, startFresh },
    principal,
    sessionIds,
  );
  if (permission.status === "missing")
    return Response.json({ error: NOT_AVAILABLE }, { status: 404 });
  if (permission.status === "refused") {
    await auditWorkspaceAccess(store, {
      ...principal,
      action: "session.message.refused",
      subject: permission.subject,
      now,
    });
    return Response.json({ error: SESSION_MESSAGE_REFUSED }, { status: 403 });
  }
  if (permission.status === "conflict")
    return Response.json({ error: permission.error }, { status: 409 });
  const normalizedRequestId = typeof requestId === "string" ? requestId.trim() : ulid(now);
  const queued: QueuedMessage = {
    itemId: permission.item.id,
    message,
    // A repeated request id is the same message: a second click sends it once.
    key: `${permission.item.id}:${principal.userId}:${normalizedRequestId}`,
    requestId: normalizedRequestId,
    startFresh,
    workspaceId: principal.workspaceId,
    userId: principal.userId,
    requestedAt: now,
  };
  if (options.queue) {
    await enqueueCommandJob(store, {
      queue: SESSION_MESSAGE_JOB,
      jobKey: `${SESSION_MESSAGE_JOB}:${queued.key}`,
      payload: queued,
      now,
      runAt: now,
    });
    // Accepted, not delivered: the worker that owns the run checks the sender again and sends it.
    return Response.json({ ok: true, queued: true }, { status: 202 });
  }
  const delivered = await deliver(store, queued, permission, options.send);
  if (delivered.outcome === "sent") return Response.json({ ok: true });
  if (delivered.outcome === "not_running")
    return Response.json({ error: SESSION_MESSAGE_NOT_RUNNING }, { status: 409 });
  if (delivered.outcome === "conflict")
    return Response.json({ error: delivered.error }, { status: 409 });
  if (delivered.outcome === "refused")
    return Response.json({ error: delivered.error || SESSION_MESSAGE_REFUSED }, { status: 403 });
  return Response.json(
    { error: "This work changed before the message was sent. Refresh the session." },
    { status: 409 },
  );
}
