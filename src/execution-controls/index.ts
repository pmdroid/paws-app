import {
  workspaceMemberUsable,
  CLEANUP_BLOCKED_NOTICE,
  auditWorkspaceAccessSteps,
  commandInstance,
  deadDeliveryIsFinalStopSteps,
  deadDeliveryItemIdSteps,
  emitJobReady,
  enqueueJobOnce,
  forwardCommandSteps,
  getConversationSteps,
  getLinearSessionSteps,
  getWorkItemSteps,
  getWorkspaceSteps,
  itemIdsWithLinearIdentifierSteps,
  linearSessionClientIdSteps,
  parseDeadDeliveryRef,
  resumeUsagePauseNowSteps,
  retryDeadDeliverySteps,
  type Db,
  submitCommandSteps,
  usagePauseSteps,
  workspaceMemberSteps,
  workspaceSessionIdsSteps,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { journalCaught } from "../journal";
import { CommandBus, TERMINAL_WORK_ITEM_STATES, type LinearCommand } from "../core";
import type { WorkspacePrincipal } from "../workspace";

export type ExecutionControlPort = {
  pauseItem(itemId: string, canAct?: CanAct, onCommitted?: OnCommitted): Promise<boolean>;
  resumeItem(itemId: string, canAct?: CanAct, onCommitted?: OnCommitted): Promise<boolean>;
  interruptItem(itemId: string): Promise<void>;
  /** A person vouches that the item's old agent is gone; clears its conversation block. */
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

type QueuedControl = {
  action: string;
  itemId: string;
  version: number;
  currentRunId: string | null;
  sessionGeneration: number;
  workspaceId: string;
  userId: string;
};

function parseQueuedControl(payload: unknown): QueuedControl | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as Record<string, unknown>;
  const text = (key: string) => typeof value[key] === "string";
  return text("action") &&
    text("itemId") &&
    text("workspaceId") &&
    text("userId") &&
    Number.isSafeInteger(value["version"]) &&
    Number.isSafeInteger(value["sessionGeneration"]) &&
    (value["currentRunId"] === null || text("currentRunId"))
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
    options: { stoppedSession?: boolean } = {},
  ): Steps<WorkItemRecord | null> {
    const direct = yield* getWorkItemSteps(q, itemId);
    if (direct) return yield* permittedSteps(q, direct, principal, sessionIds, options);
    for (const id of yield* itemIdsWithLinearIdentifierSteps(q, itemId)) {
      const item = yield* getWorkItemSteps(q, id);
      if (item && (yield* permittedSteps(q, item, principal, sessionIds, options))) return item;
    }
    return null;
  }
  function* permittedSteps(
    q: Q,
    item: WorkItemRecord,
    principal: Pick<WorkspacePrincipal, "workspaceId" | "userId">,
    sessionIds: readonly string[] | null,
    options: { stoppedSession?: boolean },
  ): Steps<WorkItemRecord | null> {
    const member = yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId);
    const session = item.sessionKey ? yield* getLinearSessionSteps(q, item.sessionKey) : null;
    const workspace = yield* getWorkspaceSteps(q, principal.workspaceId);
    const clientId = session ? yield* linearSessionClientIdSteps(q, session.sessionId) : null;
    return workspaceMemberUsable(member) &&
      session &&
      workspace &&
      clientId &&
      (session.stoppedAt === null || options.stoppedSession === true || item.state === "paused") &&
      session.delegationId === item.delegationId &&
      session.organizationId === workspace.organizationId &&
      (sessionIds === null || sessionIds.includes(session.sessionId)) &&
      (yield* workspaceSessionIdsSteps(q, workspace.id, member.userId, clientId)).includes(
        session.sessionId,
      )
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
  async function actionsFor(item: WorkItemRecord, principal: Principal) {
    const blocked = (await store.run((q) => getConversationSteps(q, item.id))).blocked;
    const pause = item.currentRunId
      ? await store.run((q) => usagePauseSteps(q, item.currentRunId!))
      : null;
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
      ...(blocked && (await store.run((q) => vouchesSteps(q, principal)))
        ? ["clear_stuck_agent"]
        : []),
    ];
    return { actions, blocked };
  }
  async function applyAction(
    item: WorkItemRecord,
    action: string,
    principal: Principal,
    sessionIds: readonly string[] | null,
    sessionGeneration: number,
    port: ExecutionControlPort,
  ): Promise<boolean> {
    const canAct = function* (q: Q): Steps<boolean> {
      const current = yield* authorizedSteps(q, item.id, principal, sessionIds);
      return (
        current !== null &&
        current.version === item.version &&
        current.currentRunId === item.currentRunId &&
        (yield* getLinearSessionSteps(q, item.sessionKey!))?.generation === sessionGeneration
      );
    };
    const onCommitted = function* (q: Q): Steps<void> {
      yield* auditWorkspaceAccessSteps(q, {
        ...principal,
        action: `execution.${action}`,
        subject: item.id,
        now: now(),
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
        if (!(yield* resumeUsagePauseNowSteps(q, item.currentRunId!, now()))) return false;
        yield* onCommitted(q);
        return true;
      });
    if (action === "pause") {
      const paused = await port.pauseItem(item.id, canAct, function* (q) {
        yield* onCommitted(q);
        if (self === undefined) return;
        const at = now();
        const command = { type: "stop", source: "dashboard", itemId: item.id, requestedAt: at };
        ready = (yield* forwardCommandSteps(q, self, command as LinearCommand, at)).inserted;
      });
      if (ready) emitJobReady(input.db);
      return paused;
    }
    return await port.resumeItem(item.id, canAct, onCommitted);
  }
  async function applyQueued(payload: unknown): Promise<"applied" | "denied" | "stale"> {
    const control = parseQueuedControl(payload);
    if (control === null) return "stale";
    const port = input.getPort(control.workspaceId);
    if (!port) throw new Error("Execution controls are not ready");
    const principal = { workspaceId: control.workspaceId, userId: control.userId };
    const item = await store.run(function* (q): Steps<WorkItemRecord | null> {
      const current = yield* getWorkItemSteps(q, control.itemId);
      return current ? yield* permittedSteps(q, current, principal, null, {}) : null;
    });
    const refuse = async (outcome: "denied" | "stale") => {
      await audit({
        ...principal,
        action: outcome === "denied" ? "access.denied" : "execution.stale",
        subject: `execution.${control.action}:${control.itemId}`,
        now: now(),
      });
      return outcome;
    };
    if (item === null) return await refuse("denied");
    if (
      item.version !== control.version ||
      item.currentRunId !== control.currentRunId ||
      !(await actionsFor(item, principal)).actions.includes(control.action)
    )
      return await refuse("stale");
    const applied = await applyAction(
      item,
      control.action,
      principal,
      null,
      control.sessionGeneration,
      port,
    );
    return applied ? "applied" : await refuse("stale");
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
      const item = yield* authorizedSteps(q, request.itemId, principal, null, {
        stoppedSession: true,
      });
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
  return {
    stopTask,
    applyQueued,
    async handle(
      request: Request,
      principal: WorkspacePrincipal,
      sessionIds: readonly string[],
    ): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.pathname !== "/api/execution-controls") return null;
      if (request.method !== "GET" && request.method !== "POST")
        return Response.json({ error: "Use GET or POST." }, { status: 405 });
      let body: Record<string, unknown> = {};
      if (request.method === "POST") {
        try {
          const reader = request.body?.getReader();
          if (!reader || !request.headers.get("content-type")?.startsWith("application/json"))
            throw new Error();
          const chunks: Uint8Array[] = [];
          let size = 0;
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.byteLength;
            if (size > 4096) {
              await reader.cancel();
              throw new Error();
            }
            chunks.push(part.value);
          }
          body = JSON.parse(await new Blob(chunks).text());
          if (
            !body ||
            typeof body !== "object" ||
            Array.isArray(body) ||
            Object.keys(body).some(
              (key) => !["itemId", "action", "target", "workItemId", "version"].includes(key),
            )
          )
            throw new Error();
        } catch (caughtError1) {
          journalCaught(caughtError1, "execution-controls.handle.getReader", null);
          return Response.json(
            { error: "Send an itemId and action as bounded JSON." },
            { status: 400 },
          );
        }
      }
      // Retry names a dead outbox row or job; the item is the one that row belongs to.
      const retryRef =
        request.method === "POST" && body["action"] === "retry"
          ? parseDeadDeliveryRef(body["target"])
          : null;
      if (request.method === "POST" && body["action"] === "retry" && retryRef === null)
        return Response.json(
          { error: "Send the dead delivery to retry as outbox:<id> or job:<id>." },
          { status: 400 },
        );
      const itemId =
        retryRef !== null
          ? await store.run((q) => deadDeliveryItemIdSteps(q, retryRef))
          : request.method === "GET"
            ? url.searchParams.get("itemId")
            : body["itemId"];
      // A dead final Stop delivery belongs to a stopped session; retrying it resumes nothing.
      const stoppedSession =
        retryRef !== null && (await store.run((q) => deadDeliveryIsFinalStopSteps(q, retryRef)));
      const resolved =
        typeof itemId === "string"
          ? await store.run((q) =>
              authorizedSteps(q, itemId, principal, sessionIds, { stoppedSession }),
            )
          : null;
      let item = resolved;
      // A control names the delegation and version the page showed. The issue identifier alone
      // would reach whichever delegation is newest, not the one the person confirmed.
      if (request.method === "POST" && retryRef === null) {
        const workItemId = body["workItemId"];
        const version = body["version"];
        if (
          typeof itemId !== "string" ||
          typeof workItemId !== "string" ||
          typeof version !== "number" ||
          !Number.isSafeInteger(version)
        )
          return Response.json(
            { error: "Send the itemId, workItemId and version the page shows." },
            { status: 400 },
          );
        const pinned =
          resolved?.id === workItemId
            ? resolved
            : await store.run(function* (q): Steps<WorkItemRecord | null> {
                const direct = yield* getWorkItemSteps(q, workItemId);
                return direct && (direct.linearIdentifier === itemId || direct.id === itemId)
                  ? yield* permittedSteps(q, direct, principal, sessionIds, {})
                  : null;
              });
        if ((pinned === null && resolved !== null) || (pinned && pinned.version !== version))
          return Response.json(
            { error: "The item changed since the page loaded. Refresh the run and try again." },
            { status: 409 },
          );
        item = pinned;
      }
      // The dashboard asks for every item it shows; "none" is an answer, not a denial.
      if (!item && request.method === "GET")
        return Response.json(
          { available: true, itemId, actions: [] },
          { headers: { "Cache-Control": "no-store" } },
        );
      if (!item) {
        await audit({
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          action: "access.denied",
          subject: "execution-controls",
          now: now(),
        });
        return Response.json(
          { error: "This item is not available to your workspace membership." },
          { status: 403 },
        );
      }
      if (retryRef !== null) {
        if (!(await store.transaction((q) => retryDeadDeliverySteps(q, item.id, retryRef, now()))))
          return Response.json(
            {
              error:
                "This delivery is no longer stopped, or belongs to an earlier state of the issue. Refresh the run.",
            },
            { status: 409 },
          );
        await audit({
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          action: "execution.retry",
          subject: item.id,
          now: now(),
        });
        return Response.json({ applied: true, itemId: item.id, action: "retry" });
      }
      const port = input.getPort(principal.workspaceId);
      const { actions, blocked } = await actionsFor(item, principal);
      if (request.method === "GET")
        return Response.json(
          {
            available: port !== null,
            itemId,
            actions: port ? actions : [],
            ...(blocked ? { notice: CLEANUP_BLOCKED_NOTICE } : {}),
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      const action = body["action"];
      if (!port)
        return Response.json(
          { error: "Execution controls are not ready. Try again." },
          { status: 503 },
        );
      if (action === "clear_stuck_agent" && !(await store.run((q) => vouchesSteps(q, principal)))) {
        await audit({
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          action: "access.denied",
          subject: `execution.clear_stuck_agent:${item.id}`,
          now: now(),
        });
        return Response.json(
          { error: "Only a workspace admin can clear a stuck agent." },
          { status: 403 },
        );
      }
      if (typeof action !== "string" || !actions.includes(action))
        return Response.json(
          { error: "This action is no longer available. Refresh the run." },
          { status: 409 },
        );
      const sessionGeneration = (await store.run((q) =>
        getLinearSessionSteps(q, item.sessionKey!),
      ))!.generation;
      if (input.queue) {
        const requestedAt = now();
        const control: QueuedControl = {
          action,
          itemId: item.id,
          version: item.version,
          currentRunId: item.currentRunId,
          sessionGeneration,
          workspaceId: principal.workspaceId,
          userId: principal.userId,
        };
        await enqueueJobOnce(store, {
          queue: EXECUTION_CONTROL_JOB,
          jobKey: `${EXECUTION_CONTROL_JOB}:${item.id}:${item.version}:${action}`,
          payload: control,
          now: requestedAt,
          runAt: requestedAt,
        });
        return Response.json({ applied: true, queued: true, itemId: item.id, action });
      }
      let applied: boolean;
      try {
        applied = await applyAction(item, action, principal, sessionIds, sessionGeneration, port);
      } catch (caughtError2) {
        journalCaught(caughtError2, "execution-controls.handle.immediate", item.id);
        return Response.json(
          { error: "Execution cleanup could not be confirmed. Refresh the run." },
          { status: 503 },
        );
      }
      if (!applied)
        return Response.json(
          { error: "The item changed. Refresh the run and try again." },
          { status: 409 },
        );
      return Response.json({ applied: true, itemId: item.id, action });
    },
  };
}
