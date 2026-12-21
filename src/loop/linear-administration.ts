import { journalCaught } from "../journal";
import { isTerminalWorkItemState, type LinearCommand, type WorkItemState } from "../core";
import {
  issueItemsCreatedBySteps,
  applyLinearCommandSteps,
  mergeCallInFlightSteps,
  changeLinearTeamAccessSteps,
  clearSyncCursorSteps,
  commandInstance,
  completeMergedItemSteps,
  emitJobReady,
  enqueueOutboxOnceSteps,
  pendingSessionCreationSteps,
  listOutboxSteps,
  getConfirmedRemoteMergeSteps,
  getItemPullRequestSteps,
  getWorkItemSteps,
  journal,
  advanceLinearSessionGenerationSteps,
  dropLinearSessionDeliveriesSteps,
  getLinearSessionAccessSteps,
  getLinearSessionSteps,
  getLinearInstallationPermissionsSteps,
  listLinearInstallationSessionsSteps,
  hasLinearNotificationSteps,
  linearSessionsForDelegatedTeamsSteps,
  linearSessionsForUndelegatedIssueSteps,
  listWorkItemsSteps,
  recordLinearNotificationSteps,
  revokeLinearInstallationSteps,
  stopIssueParentDelegationSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import {
  parseLinearAdministration,
  sessionCreatedAt,
  utcTime,
  type AcceptedLinearEvent,
  type LinearAdministration,
  type LinearIssueClosed,
} from "../linear";
import { deliverStopCommands, type CommandContext } from "./stop-delivery";

const notifications = new WeakMap<Db, Map<string, Promise<void>>>();


export async function handleLinearAdministration(
  store: Db,
  event: AcceptedLinearEvent,
  options: {
    oauthClientId: string | null;
    appUserId: string | null;
    notify: (command: LinearCommand) => void;
    interrupt?: (sessionId: string) => Promise<void>;
    revalidate?: (sessionIds: readonly string[]) => Promise<void>;
    reconcile?: (
      notification: Extract<LinearAdministration, { kind: "notification" }>,
    ) => Promise<void>;
  },
): Promise<boolean> {
  const administration = parseLinearAdministration(event);
  if (administration === null) return false;
  if (options.oauthClientId === null || administration.oauthClientId !== options.oauthClientId)
    return true;
  if (
    administration.kind !== "revoked" &&
    options.appUserId !== null &&
    options.appUserId !== administration.appUserId
  )
    return true;
  if (administration.kind === "notification") {
    if (await store.run((q) => hasLinearNotificationSteps(q, administration))) return true;
    if (options.reconcile === undefined)
      throw new Error("Linear notification reconciliation is unavailable.");
    let pending = notifications.get(store);
    if (pending === undefined) {
      pending = new Map();
      notifications.set(store, pending);
    }
    const key = JSON.stringify([
      administration.organizationId,
      administration.oauthClientId,
      administration.appUserId,
      administration.notificationId,
    ]);
    let work = pending.get(key);
    if (work === undefined) {
      work = Promise.resolve()
        .then(async () => {
          if (administration.action === "issueUnassignedFromYou")
            await stopUndelegatedIssue(store, administration, options);
        })
        .then(() => options.reconcile?.(administration))
        .then(async () => {
          await store.run((q) => recordLinearNotificationSteps(q, administration));
        })
        .finally(() => {
          pending.delete(key);
        });
      pending.set(key, work);
    }
    await work;
    return true;
  }
  const context: CommandContext = {
    self: commandInstance(store),
    notifications: { ready: false },
  };
  const { commands, stopped } = await store.transaction(function* (q) {
    const sessions =
      administration.kind === "revoked"
        ? yield* revokeLinearInstallationSteps(q, { ...administration, eventKey: event.dedupeKey })
        : yield* changeLinearTeamAccessSteps(q, { ...administration, eventKey: event.dedupeKey });
    const affected = new Set<string>();
    for (const id of [
      ...sessions,
      ...(yield* listLinearInstallationSessionsSteps(q, administration)),
    ])
      if (
        (yield* getLinearSessionAccessSteps(q, id)) ===
        (administration.kind === "revoked" ? "revoked" : "team_removed")
      )
        affected.add(id);
    if (administration.kind === "teams")
      for (const id of yield* linearSessionsForDelegatedTeamsSteps(q, {
        ...administration,
        teamIds: administration.removedTeamIds,
      }))
        affected.add(id);
    const cancelled = yield* cancelSessionsSteps(q, affected, administration.createdAtMs, context);
    if (administration.kind === "revoked")
      for (const id of affected) yield* dropLinearSessionDeliveriesSteps(q, id);
    return { commands: cancelled, stopped: affected };
  });
  if (context.notifications.ready) emitJobReady(store);
  await deliverStopCommands(store, commands, stopped, options);
  if (
    administration.kind === "teams" &&
    !administration.canAccessAllPublicTeams &&
    (await store.run((q) => getLinearInstallationPermissionsSteps(q, administration)))
      ?.canAccessAllPublicTeams === false
  ) {
    const affected = await store.run((q) => listLinearInstallationSessionsSteps(q, administration));
    if (affected.length > 0) {
      if (options.revalidate === undefined)
        throw new Error("Linear permission reconciliation is unavailable.");
      await options.revalidate(affected);
    }
  }
  return true;
}

export async function stopUndelegatedIssue(
  store: Db,
  undelegation: {
    organizationId: string | null;
    appUserId: string;
    issueId: string;
    createdAtMs: number;
  },
  options: {
    notify: (command: LinearCommand) => void;
    interrupt?: (sessionId: string) => Promise<void>;
  },
): Promise<void> {
  const context: CommandContext = {
    self: commandInstance(store),
    notifications: { ready: false },
  };
  const { commands, stopped } = await store.transaction(function* (q) {
    yield* clearSyncCursorSteps(q, `delegated:${undelegation.issueId}`, undelegation.createdAtMs);
    if (undelegation.organizationId !== null)
      yield* stopIssueParentDelegationSteps(
        q,
        { parentIssueId: undelegation.issueId, organizationId: undelegation.organizationId },
        undelegation.createdAtMs,
      );
    const affected = new Set(yield* linearSessionsForUndelegatedIssueSteps(q, undelegation));
    const cancelled = yield* cancelSessionsSteps(q, affected, undelegation.createdAtMs, context);
    return { commands: cancelled, stopped: affected };
  });
  if (context.notifications.ready) emitJobReady(store);
  await deliverStopCommands(store, commands, stopped, options);
}

export function* stoppedBeforeAcknowledgementSteps(
  q: Q,
  sessionId: string,
  items: readonly { state: WorkItemState; currentRunId: string | null }[],
  stoppedAt: number,
): Steps<string | undefined> {
  if (items.some((item) => item.state !== "queued" || item.currentRunId !== null)) return;
  const event = yield* pendingSessionCreationSteps(q, sessionId);
  const session = yield* getLinearSessionSteps(q, sessionId);
  if (!event?.issue_id || session?.issueId !== event.issue_id) return;
  const rows = yield* listOutboxSteps(q, sessionId);
  if (
    rows.some(
      (row) => row.idempotencyKey === `ack:${event.dedupe_key}:thought` && row.status === "sent",
    )
  )
    return;
  const received = utcTime(sessionCreatedAt(event) ?? event.updated_at_ms);
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "linear.intake_stop_comment",
    idempotencyKey: `intake:stopped-before-ack:${sessionId}`,
    payload: {
      id: crypto.randomUUID(),
      issueId: event.issue_id,
      body: `Paws received this delegation at ${received}, but Linear was slow and Paws's reply didn't arrive before the session was stopped at ${utcTime(stoppedAt)}. Nothing ran. Delegate to Paws again to start it.`,
    },
    now: stoppedAt,
  });
  return "stopped before Paws could acknowledge";
}

function* cancelSessionsSteps(
  q: Q,
  affected: ReadonlySet<string>,
  requestedAt: number,
  context: CommandContext,
): Steps<LinearCommand[]> {
  for (const id of affected)
    if ((yield* getLinearSessionSteps(q, id))?.stoppedAt == null)
      yield* advanceLinearSessionGenerationSteps(q, id, { stop: true, now: requestedAt });
  const commands: LinearCommand[] = [];
  const items = yield* listWorkItemsSteps(q);
  const reasons = new Map<string, string | undefined>();
  for (const id of affected)
    reasons.set(
      id,
      yield* stoppedBeforeAcknowledgementSteps(
        q,
        id,
        items.filter((item) => item.sessionKey === id),
        requestedAt,
      ),
    );
  for (const item of items) {
    const sessionId = item.sessionKey;
    if (sessionId === null || !affected.has(sessionId) || isTerminalWorkItemState(item.state))
      continue;
    const command: LinearCommand = {
      type: "cancel",
      itemId: item.id,
      source: "linear",
      requestedAt,
    };
    const result = yield* applyLinearCommandSteps(
      q,
      command,
      requestedAt,
      undefined,
      { cancelReason: reasons.get(sessionId) },
      context.self,
      context.notifications,
    );
    if (result.deferred) continue;
    if (!result.applied) throw new Error(`Could not cancel Linear task ${item.id}`);
    commands.push(command);
  }
  return commands;
}

