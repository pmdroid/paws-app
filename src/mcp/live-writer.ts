import { dashboardIssuePath } from "../dashboard-links";
import {
  getWorkItemSteps,
  mcpStartRequestSteps,
  openMcpStartRequestSteps,
  resolveMcpStartRequestSteps,
  workspaceMemberSteps,
  workStartForItemSteps,
  WorkStartKeyTakenError,
  type Db,
  type McpStartRequestRow,
  type Q,
  type Steps,
  type WorkItemRecord,
  type WorkStartRecord,
} from "../db";
import { approveWorkSteps, saveWorkSteps, startWorkSteps } from "../work-start";
import type { AddWorkResult, RuntimeReadScope, StartWorkResult } from "./contract";
import type { AddWorkRequest, StartWorkRequest, WorkWriter, WriteRefusal } from "./writer";

export interface LiveWorkWriterOptions {
  store: Db;
  /** The public origin of this Paws, for work item addresses. Null leaves them out. */
  origin: () => string | null;
  now?: () => number;
}

const NOT_FOUND = "No work item with that id is visible to this connection.";

/** A client's key, kept apart from every other connection's keys. */
function connectionKey(scope: RuntimeReadScope, key: string): string {
  return `mcp:${scope.grantId}:${key}`;
}

function itemUrl(origin: string | null, item: WorkItemRecord): string | null {
  return origin === null ? null : `${origin.replace(/\/+$/, "")}${dashboardIssuePath(item.key)}`;
}

function visible(scope: RuntimeReadScope, repository: string | null): boolean {
  return repository === null || scope.repositories.includes(repository.toLowerCase());
}

/** The answer for work that has left `proposed`. */
function started(item: WorkItemRecord, already: boolean): StartWorkResult {
  return {
    id: item.key,
    status: already ? "applied" : item.state === "queued" ? "queued" : "applied",
    message: already ? "The work had already started." : "The work started.",
    approvalUrl: null,
    state: item.state,
  };
}

function refused(id: string, message: string, state: string | null = null): StartWorkResult {
  return { id, status: "refused", message, approvalUrl: null, state };
}

/**
 * One start asked through MCP, in one transaction: start at once when the request is approved
 * already or the member approved this repository in advance; otherwise record the request,
 * which waits for a person's approval in Paws.
 */
function* startSteps(
  q: Q,
  scope: RuntimeReadScope,
  input: StartWorkRequest,
  origin: string | null,
  now: number,
): Steps<StartWorkResult> {
  const start = yield* workStartForItemSteps(q, scope.workspaceId, input.id);
  if (start === null || !visible(scope, start.repository)) return refused(input.id, NOT_FOUND);
  if (start.repository === null)
    return refused(input.id, "Choose a repository for this work in Paws before it starts.");
  const item = yield* getWorkItemSteps(q, start.itemId);
  if (item === null) return refused(input.id, NOT_FOUND);
  if (start.startedAt !== null) return started(item, true);
  const actor = { workspaceId: scope.workspaceId, userId: scope.userId };
  const approved = !start.needsApproval || start.approvedVersion === start.version;
  if (!approved) {
    const advance = (scope.startRepositories ?? []).includes(start.repository.toLowerCase());
    if (!advance) {
      if (item.state !== "proposed")
        return refused(item.key, "This work is not waiting to start.", item.state);
      yield* openMcpStartRequestSteps(q, {
        itemId: start.itemId,
        workspaceId: scope.workspaceId,
        grantId: scope.grantId,
        userId: scope.userId,
        idempotencyKey: input.idempotencyKey,
        version: start.version,
        requestedAt: now,
      });
      return {
        id: item.key,
        status: "requested",
        message: "The start waits for a person's approval in Paws.",
        approvalUrl: itemUrl(origin, item),
        state: item.state,
      };
    }
    const approval = yield* approveWorkSteps(q, {
      actor,
      itemId: start.itemId,
      version: start.version,
      now,
    });
    if (!approval.ok) return refused(item.key, approval.refusal.message, item.state);
  }
  const result = yield* startWorkSteps(q, {
    actor,
    itemId: start.itemId,
    expectedVersion: start.version,
    now,
  });
  if (!result.ok) return refused(item.key, result.refusal.message, item.state);
  yield* resolveMcpStartRequestSteps(q, {
    itemId: start.itemId,
    resolution: "started",
    resolvedBy: scope.userId,
    now,
  });
  return started(result.item, !result.started);
}

/** Two calls racing for the same item: the loser rolls back and reads what the winner stored. */
async function retried<T>(store: Db, steps: (q: Q) => Steps<T>): Promise<T> {
  try {
    return await store.transaction(steps);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const raced =
      error instanceof WorkStartKeyTakenError ||
      /duplicate key|unique constraint|changed before work_started/i.test(message);
    if (!raced) throw error;
    return await store.transaction(steps);
  }
}

/** The MCP write tools over the start command. No tracker, GitHub or runner is called. */
export function createLiveWorkWriter(options: LiveWorkWriterOptions): WorkWriter {
  const { store } = options;
  const now = options.now ?? Date.now;
  return {
    async addWork(scope, input: AddWorkRequest): Promise<AddWorkResult | WriteRefusal> {
      if (input.repository !== undefined && !visible(scope, input.repository))
        return {
          refused: true,
          message: `${input.repository} is not a repository this connection can use.`,
        };
      const origin = options.origin();
      const saved = await retried(store, (q) =>
        saveWorkSteps(q, {
          actor: { workspaceId: scope.workspaceId, userId: scope.userId },
          title: input.title,
          brief: input.brief,
          acceptanceCriteria: input.acceptanceCriteria ?? null,
          repository: input.repository ?? null,
          mode: input.mode,
          idempotencyKey: connectionKey(scope, input.idempotencyKey),
          needsApproval: true,
          now: now(),
        }),
      );
      if (!saved.ok) return { refused: true, message: saved.refusal.message };
      return {
        id: saved.item.key,
        url: itemUrl(origin, saved.item),
        state: saved.item.state,
        created: saved.created,
        repository: saved.start.repository,
        notStored: [
          ...(input.project === undefined ? [] : ["project"]),
          ...(input.labels === undefined ? [] : ["labels"]),
        ],
      };
    },

    async startWork(scope, input) {
      const origin = options.origin();
      return retried(store, (q) => startSteps(q, scope, input, origin, now()));
    },
  };
}

export type StartDecision = "approve" | "refuse";

export type StartDecisionResult =
  | { ok: true; item: WorkItemRecord; start: WorkStartRecord; request: McpStartRequestRow }
  | { ok: false; status: 403 | 404 | 409; message: string };

/**
 * A person's decision on a start an MCP client asked for. The member who asked, or a workspace
 * admin, decides. Approving approves the version the client asked to start and starts it with the
 * member who asked as its owner; refusing starts nothing. Either way the request ends.
 */
export function decideMcpStart(
  store: Db,
  input: {
    workspaceId: string;
    deciderId: string;
    itemId: string;
    decision: StartDecision;
    now?: number;
  },
): Promise<StartDecisionResult> {
  const now = input.now ?? Date.now();
  return store.transaction(function* (q): Steps<StartDecisionResult> {
    const request = yield* mcpStartRequestSteps(q, input.itemId);
    if (request === null || request.workspaceId !== input.workspaceId)
      return { ok: false, status: 404, message: "Paws has no such start request." };
    if (request.resolution !== null)
      return { ok: false, status: 409, message: "This start request already ended." };
    const decider = yield* workspaceMemberSteps(q, input.workspaceId, input.deciderId);
    if (decider === null || (decider.userId !== request.userId && decider.role !== "admin"))
      return {
        ok: false,
        status: 403,
        message: "Only the member who asked or an admin can decide this start.",
      };
    const close = (resolution: "approved" | "refused" | "changed") =>
      resolveMcpStartRequestSteps(q, {
        itemId: input.itemId,
        resolution,
        resolvedBy: input.deciderId,
        now,
      });
    const start = yield* workStartForItemSteps(q, input.workspaceId, input.itemId);
    if (start === null) return { ok: false, status: 404, message: "Paws has no such work." };
    if (input.decision === "refuse") {
      yield* close("refused");
      const item = (yield* getWorkItemSteps(q, input.itemId))!;
      return { ok: true, item, start, request: (yield* mcpStartRequestSteps(q, input.itemId))! };
    }
    if (start.version !== request.version) {
      yield* close("changed");
      return {
        ok: false,
        status: 409,
        message: "The work changed after the start was asked for. Ask to start it again.",
      };
    }
    const approval = yield* approveWorkSteps(q, {
      actor: { workspaceId: input.workspaceId, userId: input.deciderId },
      itemId: input.itemId,
      version: request.version,
      now,
    });
    if (!approval.ok) return { ok: false, status: 409, message: approval.refusal.message };
    const result = yield* startWorkSteps(q, {
      actor: { workspaceId: input.workspaceId, userId: request.userId },
      itemId: input.itemId,
      expectedVersion: request.version,
      now,
    });
    if (!result.ok) return { ok: false, status: 409, message: result.refusal.message };
    yield* close("approved");
    return {
      ok: true,
      item: result.item,
      start: result.start,
      request: (yield* mcpStartRequestSteps(q, input.itemId))!,
    };
  });
}
