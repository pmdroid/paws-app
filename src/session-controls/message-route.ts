import {
  isTerminalWorkItemState,
  journalCaught,
  repositoryIdOf,
  ulid,
  type WorkItemState,
} from "../core";
import {
  auditWorkspaceAccess,
  auditWorkspaceAccessSteps,
  cancelUnhandledJobSteps,
  claimSessionMessageSteps,
  enqueueCommandJob,
  finishedLocalChangeSteps,
  finishSessionMessage,
  getSessionMessageByKey,
  getWorkItem,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  insertItemContinuationSteps,
  insertSessionMessageOnce,
  ITEM_DEPENDENCY,
  moreWorkSteps,
  itemFiledIssuesSteps,
  lockWorkRelationsSteps,
  followUpClientIdSteps,
  FRESH_START_KEY,
  issueItemsCreatedBySteps,
  nextSessionMessageSteps,
  recordItemFiledIssueSteps,
  recordSessionAction,
  recordSessionActionSteps,
  releaseSessionMessageSteps,
  savedWithoutCodeSteps,
  sourceIssueOfItemSteps,
  trackerLabel,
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
  type StoredSessionMessage,
  type WorkItemRecord,
} from "../db";
import { pawsAnswererId } from "../questions";
import {
  actorRefusalSteps,
  type FreshIssue,
  IssueStartRefused,
  type IssueStartContent,
  retryRacedWrite,
  saveAndStartWorkSteps,
  startIssueWorkSteps,
  type StartWorkResult,
  withFollowUp,
} from "../work-start";
import { canAct } from "../workspace";

export const SESSION_MESSAGE_PATH = "/api/session/messages";

export const SESSION_MESSAGE_JOB = "session.message";

const MAX_MESSAGE = 10_000;
const MAX_REQUEST_ID = 100;
const CLAIM_STALE_MS = 60_000;

/* Invariant: States where work with no source can keep a message until an agent is available. */
const ELIGIBLE_MESSAGE_STATES: readonly string[] = [
  "queued",
  "running",
  "paused",
  "awaiting_input",
  "recovering",
  "verifying",
  "merge_queue",
];

export const SESSION_MESSAGE_REFUSED = "You cannot send messages to this work.";
export const SESSION_MESSAGE_NOT_RUNNING = "A message reaches this work only while its agent runs.";
export const START_FRESH_NOT_FINISHED =
  "Start fresh begins again on finished or stopped work. Stop this work first.";
const START_FRESH_SUPERSEDED =
  "This work already started fresh. Continue on the new session instead.";
const START_FRESH_ISSUE_BUSY =
  "This issue already has open work. Continue there, or stop that work first.";
const START_FRESH_WITHOUT_CODE =
  "Paws only makes code changes now, and this was a question, a plan or a file. Start new work for the change instead.";
const START_FRESH_NOT_STARTED = "Start fresh begins from work that has started.";
const START_FRESH_KEY_TAKEN =
  "That request id is already used by other work. Try Start fresh again.";
// Why: A run on a folder has no remote, so its agent can't fetch what the owner asks it to bring in.
const NEWEST_COMMITS =
  "origin/main is already the newest commit of the owner's branch, and there is nothing to fetch. To bring in newer commits, merge origin/main.";
const NO_CHANGE_TO_CONTINUE = "This work has no finished change of a local folder to continue.";
const NOT_AVAILABLE = "This session is not available.";
const MESSAGE_STOPPED = "This work has stopped and no longer takes messages.";
const MESSAGE_FINISHED = "This work has finished and no longer takes messages.";
const MESSAGE_NOT_ELIGIBLE = "This work is not taking messages now.";
const MESSAGE_SESSION_REPLACED = "This work's session changed before the message could arrive.";

const freshStartPrefix = (itemId: string) => `${FRESH_START_KEY}${itemId}:`;
const freshStartKey = (itemId: string, requestId: string) =>
  `${freshStartPrefix(itemId)}${requestId}`;

/* Why: Reads the issue of finished work from its running source, or says why the source wouldn't start work on it. */
export type ReadFreshIssue = (work: {
  instance: string;
  issue: NonNullable<WorkItemRecord["issue"]>;
  workspaceId: string;
  repository: string | null;
}) => Promise<FreshIssue>;

export type SendSessionMessage = (input: {
  itemId: string;
  body: string;
  key: string;
  actorId: string;
  requestedAt: number;
}) => Promise<"sent" | "not_running" | "rejected">;

export type SessionMessageOptions = {
  store: Db;
  principal: { workspaceId: string; userId: string } | undefined;
  sessionIds: readonly string[] | undefined;
  send: SendSessionMessage;
  /* Why: Without it no issue source runs here, so only work with no issue can start fresh. */
  freshIssue?: ReadFreshIssue;
  now?: () => number;
  /* Why: The web process queues the message for a worker instead of sending it itself. */
  queue?: boolean;
};

type QueuedMessage = {
  itemId: string;
  message: string;
  key: string;
  requestId?: string;
  startFresh: boolean;
  // Invariant: Only with `startFresh`. The new work starts from the finished change of this one.
  continueChange?: boolean;
  workspaceId: string;
  userId: string;
  requestedAt: number;
};

export type SessionMessagePermission =
  | { status: "missing" }
  | { status: "refused"; subject: string }
  | { status: "conflict"; error: string }
  | { status: "allowed"; item: WorkItemRecord; actorId: string; name: string };

type DeliverResult =
  | { outcome: "sent" }
  | { outcome: "rejected" }
  | { outcome: "conflict"; error: string }
  | { outcome: "refused"; error: string };

export async function sessionMessagePermission(
  store: Db,
  input: { itemId: string; startFresh: boolean },
  principal: { workspaceId: string; userId: string },
  sessionIds: readonly string[],
): Promise<SessionMessagePermission> {
  const item = await getWorkItem(store, input.itemId);
  if (item === null) return { status: "missing" };
  const viewer = { workspaceId: principal.workspaceId, sessionIds };
  if (!(await store.run((q) => workspaceReachesItemSteps(q, item, viewer))))
    return { status: "missing" };
  const member = await workspaceMember(store, principal.workspaceId, principal.userId);
  if (!workspaceMemberUsable(member)) return { status: "missing" };
  const subject = `${item.key} ${input.startFresh ? "start_fresh" : "message"}`;
  if (input.startFresh) {
    const refusal = await store.run((q) =>
      actorRefusalSteps(q, { workspaceId: principal.workspaceId, userId: principal.userId }),
    );
    if (refusal) return { status: "refused", subject };
  }
  const actorId = pawsAnswererId(principal.userId);
  const action = input.startFresh ? "delegate" : "prompt";
  if (!actorId || !canAct({ id: actorId, member }, action).allowed)
    return { status: "refused", subject };
  if (input.startFresh) {
    const finished = freshStartRefusal(item);
    if (finished !== null) return { status: "conflict", error: finished };
    // Invariant: A dismissed proposal is terminal, but it never started; it is not finished work.
    const start = await store.run((q) => workStartSteps(q, item.id));
    if (start !== null && start.startedAt === null)
      return { status: "conflict", error: START_FRESH_NOT_STARTED };
  }
  return { status: "allowed", item, actorId, name: member.name };
}

/* Invariant: A merged change has reached the issue, so work of an issue ends there. */
function freshStartRefusal(item: WorkItemRecord): string | null {
  if (!isTerminalWorkItemState(item.state)) return START_FRESH_NOT_FINISHED;
  return item.state === "merged" && item.issue !== null ? MESSAGE_FINISHED : null;
}

function* freshWorkSteps(
  q: Q,
  message: QueuedMessage,
  permission: Extract<SessionMessagePermission, { status: "allowed" }>,
  issue: IssueStartContent | null,
): Steps<DeliverResult> {
  // Invariant: An issue's start takes this lock before any work, so both take them in one order.
  if (issue) yield* lockWorkRelationsSteps(q, message.workspaceId);
  const current = yield* getWorkItemSteps(q, permission.item.id, true);
  if (current === null) return { outcome: "rejected" };
  const finished = freshStartRefusal(current);
  if (finished !== null) return { outcome: "conflict", error: finished };
  const start = yield* workStartSteps(q, current.id);
  if (start !== null && start.startedAt === null)
    return { outcome: "conflict", error: START_FRESH_NOT_STARTED };
  // Security: A continuation runs on this branch, so it is one that Paws made for a finished change.
  const change =
    message.continueChange === true
      ? (yield* finishedLocalChangeSteps(q, current.id))?.item
      : undefined;
  // Why: Work that went on from an earlier change has its commits on the branch of that one.
  const continued = change && (change.continuesBranch ?? change.branchName);
  if (message.continueChange === true && !continued?.startsWith("paws/"))
    return { outcome: "conflict", error: NO_CHANGE_TO_CONTINUE };
  const requestId = message.requestId ?? message.key;
  const key = freshStartKey(current.id, requestId);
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
  // Why: More work that was cancelled doesn't keep the owner from asking again.
  const superseded = continued
    ? (yield* moreWorkSteps(q, current.id)) !== null
    : earlier.some((row) => linkedChildren.has(row.itemId));
  if (superseded) return { outcome: "conflict", error: START_FRESH_SUPERSEDED };
  if ((yield* savedWithoutCodeSteps(q, [current.id])).size)
    return { outcome: "conflict", error: START_FRESH_WITHOUT_CODE };
  const bound = yield* getWorkItemRepositorySteps(q, current.id);
  const repository = bound ? repositoryIdOf(bound) : (start?.repository ?? null);
  const instructions = `${message.message}${continued ? `\n\n${NEWEST_COMMITS}` : ""}`;
  const owner = { workspaceId: message.workspaceId, userId: message.userId };
  let started: StartWorkResult;
  if (issue) {
    const open = yield* issueItemsCreatedBySteps(q, issue.issue, Number.MAX_SAFE_INTEGER);
    if (open.some(({ state }) => !isTerminalWorkItemState(state as WorkItemState)))
      return { outcome: "conflict", error: START_FRESH_ISSUE_BUSY };
    const { brief } = issue;
    const text = brief.description?.trim() || brief.title.trim() || brief.key;
    const itemId = yield* startIssueWorkSteps(
      q,
      {
        ...issue,
        ...(issue.repository || !repository ? {} : { repository }),
        brief: { ...brief, description: withFollowUp(text, instructions) },
        eventKey: key,
        freshStartKey: key,
        owner,
      },
      message.requestedAt,
    );
    const item = (yield* getWorkItemSteps(q, itemId))!;
    started = { ok: true, started: true, item, start: (yield* workStartSteps(q, itemId))! };
  } else {
    const original = current.brief?.issue;
    const title = (current.title.trim() || current.key).slice(0, 200);
    started = yield* saveAndStartWorkSteps(q, {
      actor: owner,
      title,
      brief: withFollowUp(original?.description?.trim() || title, instructions),
      acceptanceCriteria: original?.acceptanceCriteria ?? null,
      repository,
      source: null,
      idempotencyKey: key,
      createOnly: true,
      needsApproval: false,
      now: message.requestedAt,
    });
  }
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
  if (continued) yield* insertItemContinuationSteps(q, fresh.id, current.id, continued);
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
    action: "session.start_fresh",
    body: `${permission.name} ${continued ? "asked for more work" : "started fresh"}: ${message.message}`,
    key: `message:${message.key}`,
    now: message.requestedAt,
  });
  return { outcome: "sent" };
}

type FreshContent = { content: IssueStartContent | null } | { error: string };

/* Invariant: The issue as its source has it now, read before the write. Work with no issue has none to read. */
async function freshContent(
  store: Db,
  item: WorkItemRecord,
  workspaceId: string,
  freshIssue: ReadFreshIssue | undefined,
): Promise<FreshContent> {
  const { issue } = item;
  if (issue === null) return { content: null };
  const { source, bound, label } = await store.run(function* (q) {
    return {
      source: yield* sourceIssueOfItemSteps(q, item.id),
      bound: yield* getWorkItemRepositorySteps(q, item.id),
      label: trackerLabel(q, item),
    };
  });
  let read: FreshIssue = { kind: "not_connected" };
  if (source && freshIssue)
    try {
      const repository = bound ? repositoryIdOf(bound) : null;
      read = await freshIssue({ instance: source.instance, issue, workspaceId, repository });
    } catch (error) {
      journalCaught(error, "sessionControls.freshIssue", item.id);
      const place = label === null ? "" : ` in ${label}`;
      return { error: `Paws could not read the issue${place}. Try Start fresh again.` };
    }
  switch (read.kind) {
    case "ready":
      return { content: read.content };
    case "refused":
      return { error: read.reason };
    case "not_connected":
      return {
        error: `Paws is not connected to ${label ?? "the tracker of this issue"} now, so this work can't start fresh.`,
      };
    case "not_accepted":
      return {
        error: `The issue is gone${label === null ? "" : ` from ${label}`}, closed or no longer set up for Paws, so this work can't start fresh.`,
      };
  }
}

async function deliverFresh(
  store: Db,
  message: QueuedMessage,
  permission: Extract<SessionMessagePermission, { status: "allowed" }>,
  freshIssue: ReadFreshIssue | undefined,
): Promise<DeliverResult> {
  const read = await freshContent(store, permission.item, message.workspaceId, freshIssue);
  if ("error" in read) return { outcome: "conflict", error: read.error };
  try {
    return await retryRacedWrite(store, (q) =>
      freshWorkSteps(q, message, permission, read.content),
    );
  } catch (error) {
    if (error instanceof IssueStartRefused) return { outcome: "conflict", error: error.message };
    throw error;
  }
}

/* Invariant: Why native work cannot take a message now, or null when it can keep one pending. */
function messageTargetRefusal(item: WorkItemRecord): string | null {
  if (item.cancelRequested || item.state === "cancelled") return MESSAGE_STOPPED;
  if (isTerminalWorkItemState(item.state)) return MESSAGE_FINISHED;
  if (!ELIGIBLE_MESSAGE_STATES.includes(item.state)) return MESSAGE_NOT_ELIGIBLE;
  return null;
}

async function recordQueuedMessage(
  store: Db,
  message: StoredSessionMessage,
  item: { id: string; sessionId: string; key: string },
  name: string,
  now: number,
): Promise<void> {
  await recordSessionAction(store, {
    item,
    workspaceId: message.workspaceId,
    userId: message.userId,
    action: "session.message.queued",
    body: `${name} queued a message: ${message.body}`,
    key: `message-queued:${message.requestKey}`,
    now,
  });
}

async function recordDeliveredMessage(
  store: Db,
  message: StoredSessionMessage,
  item: { id: string; sessionId: string; key: string },
  name: string,
  now: number,
): Promise<void> {
  await recordSessionAction(store, {
    item,
    workspaceId: message.workspaceId,
    userId: message.userId,
    action: "session.message",
    body: `${name} sent a message: ${message.body}`,
    key: `message:${message.requestKey}`,
    now,
  });
}

async function recordRefusedMessage(
  store: Db,
  message: StoredSessionMessage,
  item: { id: string; sessionId: string; key: string },
  name: string,
  reason: string,
  now: number,
): Promise<void> {
  await recordSessionAction(store, {
    item: { ...item, sessionId: message.sessionId },
    workspaceId: message.workspaceId,
    userId: message.userId,
    action: "session.message.refused",
    body: `${name}'s message was not delivered: ${message.body} (${reason})`,
    key: `message-refused:${message.requestKey}`,
    now,
  });
}

type DrainOutcome = "sent" | "queued" | "rejected" | "refused" | "none";

/* Why: Delivers an item's waiting native messages in send order while its agent is available. Each delivery rechecks the sender and the target, claims one message at a time, and records what happened when it settles. A message on paused, queued or otherwise idle work stays pending. */
export async function drainPendingSessionMessages(
  store: Db,
  itemId: string,
  send: SendSessionMessage,
  now: () => number = Date.now,
): Promise<DrainOutcome> {
  let last: DrainOutcome = "none";
  for (;;) {
    const next = await store.run((q) => nextSessionMessageSteps(q, itemId));
    if (next === null) return last === "none" ? "none" : last;
    const at = now();
    if (next.state === "delivering" && at - next.updatedAt < CLAIM_STALE_MS)
      return last === "none" ? "queued" : last;
    const claimed = await store.run((q) =>
      claimSessionMessageSteps(q, next.id, at, at - CLAIM_STALE_MS),
    );
    if (!claimed) return last === "none" ? "queued" : last;

    const item = await getWorkItem(store, next.itemId);
    const member = await workspaceMember(store, next.workspaceId, next.userId);
    const name = member?.name ?? next.userId;
    if (item === null) {
      const changed = await finishSessionMessage(
        store,
        next.id,
        "refused",
        "The work no longer exists.",
        at,
        at,
      );
      last = "refused";
      if (!changed) return last;
      continue;
    }
    const sessionRefusal =
      item.sessionId !== next.sessionId ? MESSAGE_SESSION_REPLACED : messageTargetRefusal(item);
    if (sessionRefusal !== null) {
      const changed = await finishSessionMessage(store, next.id, "refused", sessionRefusal, at, at);
      if (changed) await recordRefusedMessage(store, next, item, name, sessionRefusal, at);
      last = "refused";
      continue;
    }
    const principal = { workspaceId: next.workspaceId, userId: next.userId };
    const sessionIds = await memberSessionIds(store, item, principal);
    const permission = await sessionMessagePermission(
      store,
      { itemId: next.itemId, startFresh: false },
      principal,
      sessionIds,
    );
    if (permission.status === "missing" || permission.status === "refused") {
      const reason =
        permission.status === "missing"
          ? "The sender can no longer reach this work."
          : SESSION_MESSAGE_REFUSED;
      const changed = await finishSessionMessage(store, next.id, "refused", reason, at, at);
      if (changed) await recordRefusedMessage(store, next, item, name, reason, at);
      last = "refused";
      continue;
    }
    if (permission.status !== "allowed") {
      await store.run((q) => releaseSessionMessageSteps(q, next.id, at, at));
      return "rejected";
    }
    if (permission.item.sessionId !== next.sessionId) {
      const changed = await finishSessionMessage(
        store,
        next.id,
        "refused",
        MESSAGE_SESSION_REPLACED,
        at,
        at,
      );
      if (changed)
        await recordRefusedMessage(store, next, item, name, MESSAGE_SESSION_REPLACED, at);
      last = "refused";
      continue;
    }
    if (permission.item.state !== "running" || permission.item.cancelRequested) {
      await store.run((q) => releaseSessionMessageSteps(q, next.id, at, at));
      return "queued";
    }

    const outcome = await send({
      itemId: item.id,
      body: next.body,
      key: next.requestKey,
      actorId: permission.actorId,
      requestedAt: next.createdAt,
    });
    if (outcome !== "sent") {
      await store.run((q) => releaseSessionMessageSteps(q, next.id, at, now()));
      return outcome === "not_running" ? "queued" : "rejected";
    }
    const deliveredAt = now();
    const changed = await finishSessionMessage(store, next.id, "delivered", null, deliveredAt, at);
    if (changed) await recordDeliveredMessage(store, next, item, permission.name, deliveredAt);
    last = "sent";
  }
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
    (value["continueChange"] === undefined || typeof value["continueChange"] === "boolean") &&
    Number.isSafeInteger(value["requestedAt"]) &&
    (requestId === undefined ||
      (typeof requestId === "string" &&
        requestId.trim() !== "" &&
        requestId.length <= MAX_REQUEST_ID))
    ? (value as QueuedMessage)
    : null;
}

/* Why: Job handler on the worker. The sender is checked again, as the web request checked them. A refused or superseded message cancels its job, so the same request sent again is checked afresh; a delivered one's finished job absorbs replays. */
export async function runQueuedSessionMessage(
  store: Db,
  job: Job,
  send: SendSessionMessage,
  now: () => number = Date.now,
  freshIssue?: ReadFreshIssue,
): Promise<"sent" | "queued" | "not_running" | "rejected" | "refused"> {
  const message = parseQueuedMessage(job.payload);
  const outcome =
    message === null
      ? "rejected"
      : await applyQueuedMessage(store, message, send, now, true, freshIssue);
  if (outcome !== "sent" && outcome !== "queued")
    await store.run((q) => cancelUnhandledJobSteps(q, job, `Refused: ${outcome}`, now()));
  return outcome;
}

export async function sendSessionMessageAs(
  store: Db,
  message: {
    itemId: string;
    message: string;
    /* Why: Stable for this message, so a replay sends it once. */
    key: string;
    workspaceId: string;
    userId: string;
    requestedAt: number;
  },
  send: SendSessionMessage,
  now: () => number = Date.now,
): Promise<"sent" | "not_running" | "rejected" | "refused"> {
  const outcome = await applyQueuedMessage(
    store,
    { ...message, startFresh: false },
    send,
    now,
    false,
  );
  return outcome === "queued" ? "not_running" : outcome;
}

async function applyQueuedMessage(
  store: Db,
  message: QueuedMessage,
  send: SendSessionMessage,
  now: () => number = Date.now,
  hold = true,
  freshIssue?: ReadFreshIssue,
): Promise<"sent" | "queued" | "not_running" | "rejected" | "refused"> {
  const body = message.message.trim();
  if (body === "") return "rejected";
  const item = await getWorkItem(store, message.itemId);
  const sessionIds = await memberSessionIds(store, item, message);
  const principal = { workspaceId: message.workspaceId, userId: message.userId };
  const permission = await sessionMessagePermission(store, message, principal, sessionIds);
  if (permission.status !== "allowed") {
    if (permission.status === "refused")
      await auditWorkspaceAccess(store, {
        ...principal,
        action: "session.message.refused",
        subject: permission.subject,
        now: message.requestedAt,
      });
    const existing = await getSessionMessageByKey(store, message.key);
    if (
      existing?.state === "pending" &&
      existing.itemId === message.itemId &&
      existing.workspaceId === message.workspaceId &&
      existing.userId === message.userId
    ) {
      const reason =
        permission.status === "refused"
          ? SESSION_MESSAGE_REFUSED
          : "The sender can no longer reach this work.";
      const changed = await finishSessionMessage(store, existing.id, "refused", reason, now());
      const target = await getWorkItem(store, existing.itemId);
      const sender = await workspaceMember(store, message.workspaceId, message.userId);
      if (changed && target)
        await recordRefusedMessage(
          store,
          existing,
          target,
          sender?.name ?? message.userId,
          reason,
          now(),
        );
    }
    return permission.status === "refused" ? "refused" : "rejected";
  }
  const trimmed = { ...message, message: body };
  if (message.startFresh) {
    const delivered = await deliverFresh(store, trimmed, permission, freshIssue);
    if (delivered.outcome === "sent") return "sent";
    if (delivered.outcome === "refused") return "refused";
    return "rejected";
  }
  if (!hold) {
    const outcome = await send({
      itemId: permission.item.id,
      body,
      key: message.key,
      actorId: permission.actorId,
      requestedAt: message.requestedAt,
    });
    if (outcome !== "sent") return outcome;
    await recordSessionAction(store, {
      item: permission.item,
      workspaceId: message.workspaceId,
      userId: message.userId,
      action: "session.message",
      body: `${permission.name} sent a message: ${body}`,
      key: `message:${message.key}`,
      now: now(),
    });
    return "sent";
  }

  const stored = await insertSessionMessageOnce(store, {
    itemId: permission.item.id,
    sessionId: permission.item.sessionId,
    workspaceId: message.workspaceId,
    userId: message.userId,
    body,
    requestKey: message.key,
    now: message.requestedAt,
  });
  const row = stored.message;
  if (
    row.itemId !== permission.item.id ||
    row.workspaceId !== message.workspaceId ||
    row.userId !== message.userId
  )
    return "rejected";
  if (row.state === "delivered") return "sent";
  if (row.state === "refused") return "refused";
  const refusal =
    row.sessionId !== permission.item.sessionId
      ? MESSAGE_SESSION_REPLACED
      : messageTargetRefusal(permission.item);
  if (refusal !== null) {
    const changed = await finishSessionMessage(store, row.id, "refused", refusal, now());
    if (changed)
      await recordRefusedMessage(store, row, permission.item, permission.name, refusal, now());
    return "refused";
  }
  await drainPendingSessionMessages(store, message.itemId, send, now);
  const latest = await getSessionMessageByKey(store, message.key);
  if (latest?.state === "delivered") return "sent";
  if (latest?.state === "refused") return "refused";
  if (latest?.state === "pending" || latest?.state === "delivering") {
    if (stored.inserted && latest.state === "pending")
      await recordQueuedMessage(store, latest, permission.item, permission.name, latest.createdAt);
    return "queued";
  }
  return "rejected";
}

export async function memberSessionIds(
  store: Db,
  item: { id: string; sessionKey: string | null } | null,
  member: { workspaceId: string; userId: string },
): Promise<string[]> {
  if (!item) return [];
  return await store.run(function* (q) {
    const clientId = yield* followUpClientIdSteps(q, item.id);
    return yield* workspaceSessionIdsSteps(q, member.workspaceId, member.userId, clientId ?? "");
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
    continueChange?: unknown;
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
    (body.startFresh !== undefined && typeof body.startFresh !== "boolean") ||
    (body.continueChange !== undefined &&
      (typeof body.continueChange !== "boolean" || body.startFresh !== true))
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
    key: `${permission.item.id}:${principal.userId}:${normalizedRequestId}`,
    requestId: normalizedRequestId,
    startFresh,
    ...(body.continueChange === true ? { continueChange: true } : {}),
    workspaceId: principal.workspaceId,
    userId: principal.userId,
    requestedAt: now,
  };
  if (startFresh) {
    if (options.queue) {
      // Why: The worker reads the issue again. Only here can the person see why it is refused.
      const read = await freshContent(
        store,
        permission.item,
        principal.workspaceId,
        options.freshIssue,
      );
      if ("error" in read) return Response.json({ error: read.error }, { status: 409 });
      await enqueueCommandJob(store, {
        queue: SESSION_MESSAGE_JOB,
        jobKey: `${SESSION_MESSAGE_JOB}:${queued.key}`,
        payload: queued,
        now,
        runAt: now,
      });
      return Response.json({ ok: true, queued: true }, { status: 202 });
    }
    const delivered = await deliverFresh(store, queued, permission, options.freshIssue);
    if (delivered.outcome === "sent") return Response.json({ ok: true });
    if (delivered.outcome === "conflict")
      return Response.json({ error: delivered.error }, { status: 409 });
    if (delivered.outcome === "refused")
      return Response.json({ error: delivered.error || SESSION_MESSAGE_REFUSED }, { status: 403 });
    return Response.json(
      { error: "This work changed before the message was sent. Refresh the session." },
      { status: 409 },
    );
  }

  const refusal = messageTargetRefusal(permission.item);
  if (refusal !== null) {
    await recordSessionAction(store, {
      item: permission.item,
      workspaceId: principal.workspaceId,
      userId: principal.userId,
      action: "session.message.refused",
      body: `${permission.name}'s message was not delivered: ${message} (${refusal})`,
      key: `message-refused:${queued.key}`,
      now,
    });
    return Response.json({ error: refusal }, { status: 409 });
  }
  const stored = await insertSessionMessageOnce(store, {
    itemId: permission.item.id,
    sessionId: permission.item.sessionId,
    workspaceId: principal.workspaceId,
    userId: principal.userId,
    body: message,
    requestKey: queued.key,
    now,
  });
  const row = stored.message;
  if (
    row.itemId !== permission.item.id ||
    row.workspaceId !== principal.workspaceId ||
    row.userId !== principal.userId
  )
    return Response.json({ error: SESSION_MESSAGE_REFUSED }, { status: 403 });
  if (row.state === "refused")
    return Response.json({ error: row.reason ?? SESSION_MESSAGE_REFUSED }, { status: 409 });
  if (row.state === "delivered") return Response.json({ ok: true });
  if (options.queue) {
    await enqueueCommandJob(store, {
      queue: SESSION_MESSAGE_JOB,
      jobKey: `${SESSION_MESSAGE_JOB}:${queued.key}`,
      payload: queued,
      now,
      runAt: now,
    });
    if (stored.inserted && row.state === "pending")
      await recordQueuedMessage(store, row, permission.item, permission.name, row.createdAt);
    return Response.json({ ok: true, queued: true }, { status: 202 });
  }
  await drainPendingSessionMessages(
    store,
    permission.item.id,
    options.send,
    options.now ?? Date.now,
  );
  const latest = await getSessionMessageByKey(store, queued.key);
  if (latest?.state === "delivered") return Response.json({ ok: true });
  if (latest?.state === "refused")
    return Response.json({ error: latest.reason ?? SESSION_MESSAGE_REFUSED }, { status: 409 });
  if (latest?.state === "pending" || latest?.state === "delivering" || latest === null) {
    if (stored.inserted && latest?.state === "pending")
      await recordQueuedMessage(store, latest, permission.item, permission.name, latest.createdAt);
    return Response.json({ ok: true, queued: true }, { status: 202 });
  }
  return Response.json(
    { error: "This work changed before the message was sent. Refresh the session." },
    { status: 409 },
  );
}
