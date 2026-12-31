import { journalCaught } from "../journal";
import { and, eq, inArray, isNull, like, or, sql } from "drizzle-orm";
import {
  CommandBus,
  JOB_KIND,
  isTerminalWorkItemState,
  OUTBOX_ACTIVITY,
  parseWorkCommand,
  transition,
  type WorkCommand,
} from "../core";
import { commandInstance, forwardCommandSteps } from "./command-delivery";
import { applyWorkItemEventSteps, getWorkItemSteps, type WorkItemRecord } from "./items";
import {
  claimNextJobSteps,
  completeJobSteps,
  parkLeasedJobSteps,
  emitJobReady,
  enqueueJobOnceSteps,
  noteJobErrorSteps,
} from "./jobs";
import {
  enqueueOutboxOnceSteps,
  stopOutboxSessionSteps,
  advanceOutboxSessionSteps,
} from "./outbox";
import { markRunSteps } from "./runs";
import { haltSteps } from "./halt";
import {
  enqueueEndedSessionFaceSteps,
  stoppedResponseSteps,
  withOpenFindingsSteps,
} from "./stop-response";
import { giveMergeUpSteps, mergeCallInFlightSteps } from "./delivery-executions";
import { getConfirmedRemoteMergeSteps } from "./remote-merges";
import { type Q, type Db, type Steps } from "./db";
import { trackerLabel, trackerName } from "./tracker-label";

function* enqueueCommandSteps(
  q: Q,
  command: WorkCommand,
  now = command.requestedAt,
  options?: CommandOptions,
) {
  return yield* enqueueJobOnceSteps(q, {
    queue: JOB_KIND.command,
    jobKey: `cmd:${command.type}:${command.itemId}:${command.requestedAt}`,
    priority: 0,
    payload: options ? { ...command, options } : command,
    now,
    runAt: now,
  });
}

export async function enqueueCommand(
  store: Db,
  command: WorkCommand,
  now = command.requestedAt,
): Promise<number> {
  const { id, inserted } = await store.run((q) => enqueueCommandSteps(q, command, now));
  if (inserted) emitJobReady(store);
  return id;
}

export async function applyWorkCommand(
  store: Db,
  command: WorkCommand,
  now = command.requestedAt,
  response?: string,
  options: CommandOptions = {},
): Promise<{ applied: boolean; deferred?: boolean }> {
  const notifications = { ready: false };
  const self = commandInstance(store);
  const result = await store.transaction((q) =>
    applyWorkCommandSteps(q, command, now, response, options, self, notifications),
  );
  if (notifications.ready) emitJobReady(store);
  return result;
}

export function* applyWorkCommandSteps(
  q: Q,
  command: WorkCommand,
  now = command.requestedAt,
  response?: string,
  options: CommandOptions = {},
  self?: string,
  notifications = { ready: false },
): Steps<{ applied: boolean; deferred?: boolean }> {
  const result = yield* applyCommandRowsSteps(q, command, now, response, options, notifications);
  if (result.applied && self !== undefined) {
    const forwarded = yield* forwardCommandSteps(q, self, command, now);
    notifications.ready ||= forwarded.inserted;
  }
  return result;
}

export function* applyCommandRowsSteps(
  q: Q,
  command: WorkCommand,
  now: number,
  response: string | undefined,
  options: CommandOptions,
  notifications = { ready: false },
): Steps<{ applied: boolean; deferred?: boolean }> {
  return yield* q.transaction(function* (tx0) {
    const { workItem, question, job: jobTable } = tx0.t;
    const item = yield* getWorkItemSteps(tx0, command.itemId);
    if (item === null) return { applied: false };
    const calling =
      !isTerminalWorkItemState(item.state) && (yield* mergeCallInFlightSteps(tx0, item.id));
    const lost = calling ? yield* giveMergeUpSteps(tx0, item.id, now) : null;
    if (calling && lost === null) {
      /* Invariant: The command row is the durable request. Do not fence the lane before it
       * records GitHub's fact.
       */
      const enqueued = yield* enqueueJobOnceSteps(tx0, {
        queue: JOB_KIND.command,
        jobKey: `cmd:${command.type}:${command.itemId}:${command.requestedAt}`,
        payload: { ...command, response, options },
        now,
        runAt: now + 1_000,
      });
      notifications.ready ||= enqueued.inserted;
      return { applied: false, deferred: true };
    }
    if (item.state === "merged") {
      const fact = yield* getConfirmedRemoteMergeSteps(tx0, item.id);
      if (fact && (command.type !== "stop" || command.requestedAt <= fact.confirmedAt))
        yield* enqueueOutboxOnceSteps(tx0, {
          target: OUTBOX_ACTIVITY.target,
          op: OUTBOX_ACTIVITY.op,
          orderingKey: item.sessionKey ?? item.id,
          delivery: "stop",
          idempotencyKey: `command:already-merged:${item.id}:${command.requestedAt}`,
          payload: {
            sessionId: item.sessionKey ?? item.id,
            kind: "response",
            body: `Pull request #${fact.pullNumber} was already merged. ${item.key} is Done.`,
          },
          now,
        });
      return { applied: false };
    }
    if (item.state === "merge_queue" && (yield* getConfirmedRemoteMergeSteps(tx0, item.id)))
      return { applied: false };
    if (
      command.type === "stop" &&
      command.source !== "dashboard" &&
      response === undefined &&
      options.keepPullRequest !== false &&
      (item.state === "paused" || transition(item.state, "pause").ok)
    )
      return yield* pauseFromTrackerSteps(tx0, item, now, lost);
    if (!transition(item.state, "cancel").ok) return { applied: false };
    try {
      yield* tx0.transaction(function* (tx1) {
        if (!(yield* haltSteps(tx1, item, now))) throw new Error("Stop owner changed");
        yield* applyWorkItemEventSteps(tx1, item.id, "cancel", {
          now,
          reason: said(options.cancelReason, lost) || undefined,
        });
      });
    } catch (caughtError1) {
      journalCaught(caughtError1, "commands.applyWorkCommand.applyWorkItemEvent", command.itemId);
      return { applied: false };
    }
    yield* tx0.exec(
      tx0.orm.update(workItem).set({ cancelRequested: 1 }).where(eq(workItem.id, item.id)),
    );
    yield* tx0.exec(
      tx0.orm
        .update(question)
        .set({ cancelledAt: now })
        .where(
          and(
            eq(question.itemId, item.id),
            inArray(question.status, ["open", "queued"]),
            isNull(question.cancelledAt),
          ),
        ),
    );
    if (item.currentRunId !== null) yield* markRunSteps(tx0, item.currentRunId, "lost", now);
    const keepPullRequest =
      options.keepPullRequest ?? (command.type === "stop" && command.source !== "dashboard");
    const closing =
      item.delivery === "merge" &&
      (options.closePullRequest !== undefined ||
        (!keepPullRequest &&
          (item.state === "merge_queue" ||
            (yield* tx0.one(
              tx0.orm
                .select({ one: sql`1` })
                .from(jobTable)
                .where(
                  and(
                    or(
                      eq(jobTable.queue, JOB_KIND.merge),
                      like(jobTable.queue, `${JOB_KIND.merge}.%`),
                    ),
                    sql`${jobTable.payload}->>'itemId' = ${item.id}`,
                  ),
                ),
            )) !== undefined)));
    if (closing) {
      const enqueued = yield* enqueueJobOnceSteps(tx0, {
        queue: JOB_KIND.closeStoppedPull,
        jobKey: `close-stopped:${item.id}:${(yield* getWorkItemSteps(tx0, item.id))!.version}`,
        payload: {
          itemId: item.id,
          ...(options.closePullRequest ? { comment: options.closePullRequest.comment } : {}),
        },
        now,
      });

      notifications.ready ||= enqueued.inserted;
    }
    const sessionId = item.sessionKey ?? item.id;
    const closed =
      response?.startsWith("Closed:") === true || options.closePullRequest !== undefined;
    const generation = !closed
      ? yield* stopOutboxSessionSteps(tx0, OUTBOX_ACTIVITY.target, sessionId, now)
      : yield* advanceOutboxSessionSteps(tx0, OUTBOX_ACTIVITY.target, sessionId, { now });
    const origin =
      command.source === "dashboard" || item.issue === null
        ? "Paws"
        : trackerName(trackerLabel(tx0, item));
    const lead =
      response ??
      (command.type === "cancel"
        ? `Cancelled from ${origin}.`
        : command.source === "dashboard"
          ? "Stopped from Paws."
          : "Stopped.");
    const text = said(
      options.responseOnly && response !== undefined
        ? response
        : yield* withOpenFindingsSteps(
            tx0,
            item.id,
            yield* stoppedResponseSteps(tx0, item, lead, {
              reason: response !== undefined,
              pullClosing: closing,
            }),
          ),
      lost,
    );
    yield* enqueueOutboxOnceSteps(tx0, {
      target: OUTBOX_ACTIVITY.target,
      op: OUTBOX_ACTIVITY.op,
      orderingKey: sessionId,
      delivery: closed ? "ordered" : "stop",
      generation,
      idempotencyKey: !closed
        ? `command:stop:${sessionId}:${generation}`
        : `closed:${item.id}:${generation}`,
      payload: { sessionId, kind: "response", body: text, id: crypto.randomUUID() },
      now,
    });
    yield* enqueueEndedSessionFaceSteps(tx0, {
      sessionId,
      generation,
      item,
      outcome: "stopped",
      now,
    });
    return { applied: true };
  });
}

type CommandOptions = {
  cancelReason?: string;
  keepPullRequest?: boolean;
  responseOnly?: boolean;
  closePullRequest?: { comment: string };
};

const said = (...parts: readonly (string | null | undefined)[]) => parts.filter(Boolean).join(" ");

const PAUSED_RESPONSE = "Paused. Reply here or re-delegate to continue.";

export function* pauseFromTrackerSteps(
  q: Q,
  item: WorkItemRecord,
  now: number,
  lost: string | null = null,
): Steps<{ applied: boolean }> {
  if (item.state !== "paused") {
    try {
      yield* q.transaction(function* (tx2) {
        if (!(yield* haltSteps(tx2, item, now))) throw new Error("Stop owner changed");
        yield* applyWorkItemEventSteps(tx2, item.id, "pause", { now, reason: lost ?? undefined });
      });
    } catch (caughtError) {
      journalCaught(caughtError, "commands.pauseFromTracker.applyWorkItemEvent", item.id);
      return { applied: false };
    }
  }
  const sessionId = item.sessionKey ?? item.id;
  const generation = yield* stopOutboxSessionSteps(q, OUTBOX_ACTIVITY.target, sessionId, now);
  yield* enqueueOutboxOnceSteps(q, {
    target: OUTBOX_ACTIVITY.target,
    op: OUTBOX_ACTIVITY.op,
    orderingKey: sessionId,
    delivery: "stop",
    generation,
    idempotencyKey: `command:stop:${sessionId}:${generation}`,
    payload: {
      sessionId,
      kind: "response",
      body: said(PAUSED_RESPONSE, lost),
      id: crypto.randomUUID(),
    },
    now,
  });
  return { applied: true };
}

export function* drainCommandsSteps(
  q: Q,
  delivered: (command: WorkCommand) => void,
  now = Date.now(),
  self?: string,
  ready: () => void = () => {},
): Steps<number> {
  let handled = 0;
  for (;;) {
    const job = yield* claimNextJobSteps(q, {
      workerId: "command-drain",
      now,
      queues: [JOB_KIND.command],
    });
    if (job === null) break;
    const command = parseWorkCommand(job.payload);
    const saved = job.payload as {
      response?: string;
      options?: CommandOptions;
    };
    const notifications = { ready: false };
    const result =
      command !== null
        ? yield* q.transaction((tx) =>
            applyWorkCommandSteps(
              tx,
              command,
              now,
              saved.response,
              saved.options,
              self,
              notifications,
            ),
          )
        : null;
    if (notifications.ready) ready();
    if (result?.deferred) {
      yield* parkLeasedJobSteps(q, job, {
        runAt: now + 1_000,
        payload: job.payload,
        attempts: 0,
        now,
      });
      handled += 1;
      continue;
    }
    const applied = result?.applied === true;
    const completed = yield* completeJobSteps(q, job, now);
    if (applied && completed && command !== null) {
      try {
        delivered(command);
      } catch (error) {
        journalCaught(error, "commands.drainCommands.emit", command.itemId);
        yield* noteJobErrorSteps(q, job.id, error);
      }
    }
    handled += 1;
  }
  return handled;
}

export async function drainCommands(
  store: Db,
  bus: CommandBus,
  now = Date.now(),
  self = commandInstance(store),
): Promise<number> {
  return await store.run((q) =>
    drainCommandsSteps(
      q,
      (command) => bus.emit(command),
      now,
      self,
      () => emitJobReady(store),
    ),
  );
}

export function* submitCommandSteps(
  q: Q,
  command: WorkCommand,
  delivered: (command: WorkCommand) => void,
  ready: () => void,
  self?: string,
  options?: CommandOptions,
): Steps<{ applied: boolean }> {
  const before = (yield* getWorkItemSteps(q, command.itemId))?.state;
  const enqueued = yield* enqueueCommandSteps(q, command, command.requestedAt, options);
  if (enqueued.inserted) ready();
  yield* drainCommandsSteps(q, delivered, command.requestedAt, self, ready);
  const after = yield* getWorkItemSteps(q, command.itemId);
  return {
    applied:
      (before !== "cancelled" && after?.state === "cancelled") ||
      (before !== "paused" && after?.state === "paused"),
  };
}
export async function submitCommand(
  store: Db,
  bus: CommandBus,
  command: WorkCommand,
  self = commandInstance(store),
): Promise<{ applied: boolean }> {
  return await store.run((q) =>
    submitCommandSteps(
      q,
      command,
      (c) => bus.emit(c),
      () => emitJobReady(store),
      self,
    ),
  );
}
