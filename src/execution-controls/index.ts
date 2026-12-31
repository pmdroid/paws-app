import {
  workspaceMemberUsable,
  CLEANUP_BLOCKED_NOTICE,
  auditWorkspaceAccessSteps,
  commandInstance,
  deadDeliveryItemIdSteps,
  emitJobReady,
  cancelUnhandledJobSteps,
  enqueueCommandJob,
  forwardCommandSteps,
  getConversationSteps,
  getWorkItemSteps,
  isNativeWorkItem,
  itemHasOpenDecisionsSteps,
  itemIdsWithKeySteps,
  linearSessionClientIdSteps,
  parseDeadDeliveryRef,
  pawsWorkInWorkspaceSteps,
  followUpAccessibleSteps,
  followUpClientIdSteps,
  recordSessionActivitySteps,
  resumeUsagePauseNowSteps,
  retryDeadDeliverySteps,
  type Db,
  type Job,
  submitCommandSteps,
  itemWorkRunSteps,
  usagePauseSteps,
  workStartSteps,
  workspaceMemberSteps,
  workspaceSessionIdsSteps,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { ContractBodyError, readBody, send } from "../http-contract";
import { executionContracts as contracts } from "./http-contracts";
export { executionContracts, HTTP_CONTRACTS } from "./http-contracts";
import { journalCaught } from "../journal";
import { CommandBus, TERMINAL_WORK_ITEM_STATES, type WorkCommand } from "../core";
import { actorRefusalSteps } from "../work-start";
import type { WorkspacePrincipal } from "../workspace";

export type ExecutionControlPort = {
  pauseItem(itemId: string, canAct?: CanAct, onCommitted?: OnCommitted): Promise<boolean>;
  resumeItem(
    itemId: string,
    canAct?: CanAct,
    onCommitted?: OnCommitted,
    from?: "paused" | "failed",
  ): Promise<boolean>;
  interruptItem(itemId: string): Promise<void>;
  clearStuckAgent(itemId: string, canAct?: CanAct, onCommitted?: OnCommitted): Promise<boolean>;
};

export type CanAct = (q: Q) => Steps<boolean>;
export type OnCommitted = (q: Q) => Steps<void>;

export type TaskStopRequest = {
  itemId: string;
  workspaceId: string;
  userId: string;
  starterId: string;
  requestedAt: number;
  subject: string;
  allowedSteps(q: Q): Steps<boolean>;
  onAuthorizedSteps(q: Q, outcome: "stopped" | "finished"): Steps<void>;
};

export type TaskStopOutcome = "stopped" | "finished" | "denied";

type Principal = Pick<WorkspacePrincipal, "workspaceId" | "userId">;

export const EXECUTION_CONTROL_JOB = "execution.control";

const TIMELINE_LINES: Record<string, (name: string) => string> = {
  stop: (name) => `${name} stopped the work.`,
  pause: (name) => `${name} paused the work.`,
  resume: (name) => `${name} resumed the work.`,
  restart_failed: (name) => `${name} requested a retry of the failed work.`,
  resume_now: (name) => `${name} resumed the work without waiting for the usage limit.`,
  clear_stuck_agent: (name) => `${name} cleared the stuck agent.`,
};

export type ControlTarget = {
  item: WorkItemRecord;
  /* Invariant: Who works on it, so a press never stops or continues somebody else's work. */
  runId: string | null;
  actions: string[];
};

export type ControlRequest = {
  workItemId: string;
  action: string;
  principal: Principal;
  sessionIds: readonly string[];
  expected: { version: number; runId?: string | null };
};

export type ControlOutcome =
  | "applied"
  | "queued"
  | "not_found"
  | "version_conflict"
  | "changed"
  | "not_available"
  | "unavailable"
  | "failed";

export type ExecutionControlCore = Pick<
  ReturnType<typeof createExecutionControls>,
  "inspect" | "control"
>;

type QueuedControl = {
  action: string;
  workItemId: string;
  version: number;
  runId: string | null;
  workspaceId: string;
  userId: string;
};

function parseQueuedControl(payload: unknown): QueuedControl | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as Record<string, unknown>;
  const text = (key: string) => typeof value[key] === "string";
  return text("action") &&
    text("workItemId") &&
    text("workspaceId") &&
    text("userId") &&
    Number.isSafeInteger(value["version"]) &&
    (value["runId"] === null || text("runId"))
    ? (value as QueuedControl)
    : null;
}

export function createExecutionControls(input: {
  db: Db;
  bus: CommandBus;
  getPort: (workspaceId: string) => ExecutionControlPort | null;
  now?: () => number;
  queue?: boolean;
}) {
  const now = input.now ?? Date.now;
  const store = input.db;
  function* authorizedSteps(
    q: Q,
    itemId: string,
    principal: Pick<WorkspacePrincipal, "workspaceId" | "userId">,
    sessionIds: readonly string[] | null,
  ): Steps<WorkItemRecord | null> {
    const direct = yield* getWorkItemSteps(q, itemId);
    if (direct) return yield* permittedSteps(q, direct, principal, sessionIds);
    for (const id of yield* itemIdsWithKeySteps(q, itemId)) {
      const item = yield* getWorkItemSteps(q, id);
      if (item && (yield* permittedSteps(q, item, principal, sessionIds))) return item;
    }
    return null;
  }
  function* permittedSteps(
    q: Q,
    item: WorkItemRecord,
    principal: Pick<WorkspacePrincipal, "workspaceId" | "userId">,
    sessionIds: readonly string[] | null,
  ): Steps<WorkItemRecord | null> {
    const member = yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId);
    // Security: Saved work of a tracker's own session stays with the members who can see that session.
    if (item.sessionKey !== null || item.linearIssueId !== null) {
      const clientId = item.sessionKey
        ? yield* linearSessionClientIdSteps(q, item.sessionKey)
        : null;
      const visible = yield* workspaceSessionIdsSteps(
        q,
        principal.workspaceId,
        principal.userId,
        clientId ?? "",
      );
      if (
        item.sessionKey === null ||
        !visible.includes(item.sessionKey) ||
        (sessionIds !== null && !sessionIds.includes(item.sessionKey))
      )
        return null;
    }
    return workspaceMemberUsable(member) &&
      (yield* pawsWorkInWorkspaceSteps(q, item.id, principal.workspaceId)) &&
      (yield* followUpAccessibleSteps(q, item.id, { ...principal, sessionIds }))
      ? item
      : null;
  }
  const audit = (entry: Parameters<typeof auditWorkspaceAccessSteps>[1]) =>
    store.run((q) => auditWorkspaceAccessSteps(q, entry));
  function* vouchesSteps(q: Q, principal: Principal): Steps<boolean> {
    return (
      (yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId))?.role === "admin"
    );
  }
  function* mayRetrySteps(
    q: Q,
    item: WorkItemRecord,
    principal: Principal,
    blocked?: boolean,
  ): Steps<boolean> {
    if (item.state !== "failed" || !isNativeWorkItem(item) || item.archivedAt !== null)
      return false;
    const start = yield* workStartSteps(q, item.id);
    return (
      (start === null || start.startedAt !== null) &&
      !(yield* actorRefusalSteps(q, principal)) &&
      !(yield* itemHasOpenDecisionsSteps(q, item.id)) &&
      !(blocked ?? (yield* getConversationSteps(q, item.id)).blocked)
    );
  }
  async function actionsFor(item: WorkItemRecord, principal: Principal) {
    const { blocked, runId, pause } = await store.run(function* (q) {
      const works = yield* itemWorkRunSteps(q, item);
      return {
        ...{ runId: works, blocked: (yield* getConversationSteps(q, item.id)).blocked },
        pause: works ? yield* usagePauseSteps(q, works) : null,
      };
    });
    const actions = [
      ...((TERMINAL_WORK_ITEM_STATES as readonly string[]).includes(item.state)
        ? []
        : [
            "stop",
            ...(pause
              ? ["resume_now"]
              : item.state === "running"
                ? ["pause"]
                : item.state === "paused"
                  ? ["resume"]
                  : []),
          ]),
      ...(item.state === "failed" &&
      (await store.run((q) => mayRetrySteps(q, item, principal, blocked)))
        ? ["restart_failed"]
        : []),
      ...(blocked && (await store.run((q) => vouchesSteps(q, principal)))
        ? ["clear_stuck_agent"]
        : []),
    ];
    return { actions, blocked, runId };
  }
  async function applyAction(
    item: WorkItemRecord,
    runId: string | null,
    action: string,
    principal: Principal,
    sessionIds: readonly string[] | null,
    port: ExecutionControlPort,
  ): Promise<boolean> {
    const canAct = function* (q: Q): Steps<boolean> {
      const current = yield* authorizedSteps(q, item.id, principal, sessionIds);
      return (
        current !== null &&
        current.version === item.version &&
        (yield* itemWorkRunSteps(q, current)) === runId &&
        (action !== "restart_failed" || (yield* mayRetrySteps(q, current, principal)))
      );
    };
    const onCommitted = function* (q: Q): Steps<void> {
      const at = now();
      yield* auditWorkspaceAccessSteps(q, {
        ...principal,
        action: `execution.${action}`,
        subject: item.id,
        now: at,
      });
      const line = TIMELINE_LINES[action];
      const member = yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId);
      if (line && member)
        yield* recordSessionActivitySteps(q, {
          sessionId: item.sessionId,
          itemId: item.id,
          kind: "action",
          body: line(member.name),
          sourceKey: `paws-action:execution:${action}:${item.id}:${item.version}:${principal.userId}`,
          now: at,
        });
    };
    const self = commandInstance(input.db);
    let ready = false;
    if (action === "stop") {
      const applied = await store.transaction(function* (q) {
        if (!(yield* canAct(q))) return false;
        yield* onCommitted(q);
        const result = yield* submitCommandSteps(
          q,
          { type: "stop", source: "dashboard", itemId: item.id, requestedAt: now() },
          (command) => input.bus.emit(command),
          () => (ready = true),
          self,
        );
        if (!result.applied) throw new Error("Item changed before Stop committed");
        return true;
      });
      if (ready) emitJobReady(input.db);
      if (applied) await port.interruptItem(item.id);
      return applied;
    }
    if (action === "clear_stuck_agent")
      return await port.clearStuckAgent(
        item.id,
        function* (q) {
          return (yield* vouchesSteps(q, principal)) && (yield* canAct(q));
        },
        onCommitted,
      );
    if (action === "resume_now")
      return await store.transaction(function* (q) {
        if (!(yield* canAct(q))) return false;
        if (!(yield* resumeUsagePauseNowSteps(q, runId!, now()))) return false;
        yield* onCommitted(q);
        return true;
      });
    if (action === "pause") {
      const paused = await port.pauseItem(item.id, canAct, function* (q) {
        yield* onCommitted(q);
        if (self === undefined) return;
        const at = now();
        const command = { type: "stop", source: "dashboard", itemId: item.id, requestedAt: at };
        ready = (yield* forwardCommandSteps(q, self, command as WorkCommand, at)).inserted;
      });
      if (ready) emitJobReady(input.db);
      return paused;
    }
    return await port.resumeItem(
      item.id,
      canAct,
      onCommitted,
      action === "restart_failed" ? "failed" : "paused",
    );
  }
  async function applyQueued(payload: unknown): Promise<"applied" | "denied" | "stale"> {
    const control = parseQueuedControl(payload);
    if (control === null) return "stale";
    const port = input.getPort(control.workspaceId);
    if (!port) throw new Error("Execution controls are not ready");
    const principal = { workspaceId: control.workspaceId, userId: control.userId };
    const checked = await store.run(function* (q) {
      const current = yield* getWorkItemSteps(q, control.workItemId);
      const clientId =
        (current?.sessionKey ? yield* linearSessionClientIdSteps(q, current.sessionKey) : null) ??
        (yield* followUpClientIdSteps(q, control.workItemId));
      const sessionIds = yield* workspaceSessionIdsSteps(
        q,
        principal.workspaceId,
        principal.userId,
        clientId ?? "",
      );
      const item = current ? yield* permittedSteps(q, current, principal, sessionIds) : null;
      return { item, sessionIds };
    });
    const { item, sessionIds } = checked;
    const refuse = async (outcome: "denied" | "stale") => {
      await audit({
        ...principal,
        action: outcome === "denied" ? "access.denied" : "execution.stale",
        subject: `execution.${control.action}:${control.workItemId}`,
        now: now(),
      });
      return outcome;
    };
    if (item === null) return await refuse("denied");
    /* Invariant: The attempt is the run; bookkeeping that moves only the
     * version does not supersede it. A retry targets a specific failure, even on the same run.
     * A replay of an applied control shares its finished job key.
     */
    const { actions, runId } = await actionsFor(item, principal);
    if (
      runId !== control.runId ||
      (control.action === "restart_failed" && item.version !== control.version) ||
      !actions.includes(control.action)
    )
      return await refuse("stale");
    const applied = await applyAction(item, runId, control.action, principal, sessionIds, port);
    return applied ? "applied" : await refuse("stale");
  }
  async function stopAs(
    itemId: string,
    principal: Principal,
  ): Promise<"applied" | "denied" | "stale"> {
    const { item, runId } = await store.run(function* (q) {
      const found = yield* getWorkItemSteps(q, itemId);
      return { item: found, runId: found ? yield* itemWorkRunSteps(q, found) : null };
    });
    if (item === null) return "denied";
    const control: QueuedControl = {
      action: "stop",
      workItemId: item.id,
      version: item.version,
      runId,
      workspaceId: principal.workspaceId,
      userId: principal.userId,
    };
    return await applyQueued(control);
  }
  /* Why: Job handler: a refused control cancels its job, so the same request later is checked again. */
  async function runQueued(job: Job): Promise<"applied" | "denied" | "stale"> {
    const outcome = await applyQueued(job.payload);
    if (outcome !== "applied")
      await store.run((q) => cancelUnhandledJobSteps(q, job, `Refused: ${outcome}`, now()));
    return outcome;
  }
  async function stopTask(request: TaskStopRequest): Promise<TaskStopOutcome | null> {
    const port = input.getPort(request.workspaceId);
    if (!port) return null;
    const principal = { workspaceId: request.workspaceId, userId: request.userId };
    let ready = false;
    const outcome = await store.transaction(function* (q): Steps<TaskStopOutcome> {
      if (!(yield* request.allowedSteps(q))) return "denied";
      const member = yield* workspaceMemberSteps(q, request.workspaceId, request.userId);
      if (member?.role !== "admin" && request.userId !== request.starterId) return "denied";
      const item = yield* authorizedSteps(q, request.itemId, principal, null);
      if (!item) return "denied";
      const finished = function* () {
        yield* request.onAuthorizedSteps(q, "finished");
        return "finished" as const;
      };
      if ((TERMINAL_WORK_ITEM_STATES as readonly string[]).includes(item.state))
        return yield* finished();
      const command = {
        type: "stop" as const,
        source: "dashboard" as const,
        itemId: item.id,
        requestedAt: request.requestedAt,
      };
      const result = yield* submitCommandSteps(
        q,
        command,
        (applied) => input.bus.emit(applied),
        () => (ready = true),
        commandInstance(input.db),
        { keepPullRequest: true },
      );
      if (!result.applied) {
        const after = yield* getWorkItemSteps(q, item.id);
        if (after && !(TERMINAL_WORK_ITEM_STATES as readonly string[]).includes(after.state))
          throw new Error("Item changed before Stop committed");
        return yield* finished();
      }
      yield* auditWorkspaceAccessSteps(q, {
        ...principal,
        action: "execution.stop",
        subject: `${item.id} ${request.subject}`,
        now: now(),
      });
      yield* request.onAuthorizedSteps(q, "stopped");
      return "stopped";
    });
    if (ready) emitJobReady(input.db);
    if (outcome === "stopped") await port.interruptItem(request.itemId);
    return outcome;
  }
  async function perform(
    { item, runId }: Pick<ControlTarget, "item" | "runId">,
    action: string,
    principal: Principal,
    sessionIds: readonly string[],
  ): Promise<"applied" | "queued" | "changed" | "failed" | "unavailable"> {
    const port = input.getPort(principal.workspaceId);
    if (!port) return "unavailable";
    if (input.queue) {
      const requestedAt = now();
      const control: QueuedControl = {
        action,
        workItemId: item.id,
        version: item.version,
        runId,
        workspaceId: principal.workspaceId,
        userId: principal.userId,
      };
      await enqueueCommandJob(store, {
        queue: EXECUTION_CONTROL_JOB,
        jobKey: `${EXECUTION_CONTROL_JOB}:${item.id}:${item.version}:${action}:${principal.userId}`,
        payload: control,
        now: requestedAt,
        runAt: requestedAt,
      });
      return "queued";
    }
    try {
      return (await applyAction(item, runId, action, principal, sessionIds, port))
        ? "applied"
        : "changed";
    } catch (caughtError2) {
      journalCaught(caughtError2, "execution-controls.handle.immediate", item.id);
      return "failed";
    }
  }
  async function inspect(
    workItemId: string,
    principal: Principal,
    sessionIds: readonly string[],
  ): Promise<ControlTarget | null> {
    const found = await store.run(function* (q): Steps<ControlTarget | null> {
      const direct = yield* getWorkItemSteps(q, workItemId);
      const item = direct ? yield* permittedSteps(q, direct, principal, sessionIds) : null;
      if (!item) return null;
      return { item, runId: null, actions: [] };
    });
    if (!found) return null;
    const { actions, runId } = await actionsFor(found.item, principal);
    return { ...found, runId, actions };
  }
  async function controlItem(request: ControlRequest): Promise<ControlOutcome> {
    const target = await inspect(request.workItemId, request.principal, request.sessionIds);
    if (!target) return "not_found";
    const { item, runId, actions } = target;
    if (item.version !== request.expected.version) return "version_conflict";
    if (request.expected.runId !== undefined && runId !== request.expected.runId) return "changed";
    if (!actions.includes(request.action)) return "not_available";
    return await perform(target, request.action, request.principal, request.sessionIds);
  }
  return {
    stopTask,
    stopAs,
    applyQueued,
    runQueued,
    inspect,
    control: controlItem,
    async handle(
      request: Request,
      principal: WorkspacePrincipal,
      sessionIds: readonly string[],
    ): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.pathname !== contracts.read.path) return null;
      const contract = request.method === "GET" ? contracts.read : contracts.apply;
      if (request.method !== "GET" && request.method !== "POST")
        return send(contract, 405, { error: "Use GET or POST." });
      let body;
      if (request.method === "POST") {
        try {
          body = await readBody(contracts.apply, request, 4096);
        } catch (caughtError1) {
          journalCaught(caughtError1, "execution-controls.handle.readBody", null);
          const issue =
            caughtError1 instanceof ContractBodyError ? caughtError1.issues[0] : undefined;
          const invalidSnapshot =
            issue?.code === "invalid_union" &&
            issue.errors.every((errors) => errors.every((error) => error.path.length > 0));
          return send(contract, 400, {
            error: invalidSnapshot
              ? "Send the itemId, workItemId and version the page shows."
              : "Send an itemId and action as bounded JSON.",
          });
        }
      }
      const retryRef = body?.action === "retry" ? parseDeadDeliveryRef(body.target) : null;
      if (body?.action === "retry" && retryRef === null)
        return send(contract, 400, {
          error: "Send the dead delivery to retry as outbox:<id> or job:<id>.",
        });
      const itemId =
        retryRef !== null
          ? await store.run((q) => deadDeliveryItemIdSteps(q, retryRef))
          : body
            ? body.itemId
            : url.searchParams.get("itemId");
      const resolved =
        typeof itemId === "string"
          ? await store.run((q) => authorizedSteps(q, itemId, principal, sessionIds))
          : null;
      let item = resolved;
      if (body && body.action !== "retry") {
        const { workItemId, version } = body;
        const pinned =
          resolved?.id === workItemId
            ? resolved
            : await store.run(function* (q): Steps<WorkItemRecord | null> {
                const direct = yield* getWorkItemSteps(q, workItemId);
                return direct && (direct.key === itemId || direct.id === itemId)
                  ? yield* permittedSteps(q, direct, principal, sessionIds)
                  : null;
              });
        if ((pinned === null && resolved !== null) || (pinned && pinned.version !== version))
          return send(contract, 409, {
            error: "The item changed since the page loaded. Refresh the run and try again.",
          });
        item = pinned;
      }
      if (!item && request.method === "GET")
        return send(contract, 200, { available: true, itemId, actions: [] });
      if (!item) {
        await audit({
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          action: "access.denied",
          subject: "execution-controls",
          now: now(),
        });
        return send(contract, 403, {
          error: "This item is not available to your workspace membership.",
        });
      }
      if (retryRef !== null) {
        if (!(await store.transaction((q) => retryDeadDeliverySteps(q, item.id, retryRef, now()))))
          return send(contract, 409, {
            error:
              "This delivery is no longer stopped, or belongs to an earlier state of the issue. Refresh the run.",
          });
        await audit({
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          action: "execution.retry",
          subject: item.id,
          now: now(),
        });
        return send(contract, 200, { applied: true, itemId: item.id, action: "retry" });
      }
      const port = input.getPort(principal.workspaceId);
      const { actions, blocked, runId } = await actionsFor(item, principal);
      if (request.method === "GET")
        return send(contract, 200, {
          available: port !== null,
          itemId,
          actions: port ? actions : [],
          ...(blocked ? { notice: CLEANUP_BLOCKED_NOTICE } : {}),
        });
      const action = body?.action;
      if (!port)
        return send(contract, 503, { error: "Execution controls are not ready. Try again." });
      if (action === "clear_stuck_agent" && !(await store.run((q) => vouchesSteps(q, principal)))) {
        await audit({
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          action: "access.denied",
          subject: `execution.clear_stuck_agent:${item.id}`,
          now: now(),
        });
        return send(contract, 403, { error: "Only a workspace admin can clear a stuck agent." });
      }
      if (typeof action !== "string" || !actions.includes(action))
        return send(contract, 409, {
          error: "This action is no longer available. Refresh the run.",
        });
      const performed = await perform({ item, runId }, action, principal, sessionIds);
      if (performed === "queued")
        return send(contract, 202, { applied: false, queued: true, itemId: item.id, action });
      if (performed === "unavailable")
        return send(contract, 503, { error: "Execution controls are not ready. Try again." });
      if (performed === "failed")
        return send(contract, 503, {
          error: "Execution cleanup could not be confirmed. Refresh the run.",
        });
      if (performed === "changed")
        return send(contract, 409, { error: "The item changed. Refresh the run and try again." });
      return send(contract, 200, { applied: true, itemId: item.id, action });
    },
  };
}
