import { createHash } from "node:crypto";
import { dashboardIssuePath } from "../dashboard-links";
import {
  connectedRepositorySteps,
  getWorkItemSteps,
  insertMcpWorkOriginSteps,
  mcpWorkOriginSteps,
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
  unfinishedMcpWorkCountSteps,
  workStartForKeySteps,
} from "../db";
import { approveWorkSteps, saveWorkSteps, startWorkSteps } from "../work-start";
import {
  IDEMPOTENCY_KEY_PATTERN,
  WORK_WRITE_LIMITS,
  type AddWorkResult,
  type RuntimeReadScope,
  type StartWorkResult,
} from "./contract";
import type { AddWorkRequest, StartWorkRequest, WorkWriter, WriteRefusal } from "./writer";

export interface LiveWorkWriterOptions {
  store: Db;
  /** The public origin of this Paws, for work item addresses. Null leaves them out. */
  origin: () => string | null;
  now?: () => number;
}

const NOT_FOUND = "No work item with that id is visible to this connection.";

/** The fixed answers `add_work` refuses with. None repeats text the client sent. */
const ADD_REFUSALS = {
  title: `The title must be 1 to ${WORK_WRITE_LIMITS.maxTitleChars} characters.`,
  brief: `The brief must be 1 to ${WORK_WRITE_LIMITS.maxBriefChars} characters.`,
  acceptance: `The acceptance criteria must be at most ${WORK_WRITE_LIMITS.maxAcceptanceChars} characters.`,
  key: `The idempotency key must be 1 to ${WORK_WRITE_LIMITS.maxAddWorkKeyChars} characters of letters, digits and . _ : -.`,
  project: `The project must be at most ${WORK_WRITE_LIMITS.maxProjectChars} characters.`,
  labels: `Send at most ${WORK_WRITE_LIMITS.maxLabels} labels of 1 to ${WORK_WRITE_LIMITS.maxLabelChars} characters.`,
  repository: "No connected repository with that name is visible to this connection.",
  conflict: "This idempotency key was already used for a different request. Use a new key.",
  cap: `You have ${WORK_WRITE_LIMITS.maxUnfinishedPerMember} unfinished work items added through MCP. Finish or dismiss one first.`,
} as const;

function refusal(code: WriteRefusal["code"], message: string): WriteRefusal {
  return { refused: true, code, message };
}

/** Input the contract bounds, checked again here so nothing over a limit is ever written. */
function invalidAdd(input: AddWorkRequest): WriteRefusal | null {
  const L = WORK_WRITE_LIMITS;
  const invalid = (message: string) => refusal("invalid_input", message);
  if (input.title.length < 1 || input.title.length > L.maxTitleChars)
    return invalid(ADD_REFUSALS.title);
  if (input.brief.length < 1 || input.brief.length > L.maxBriefChars)
    return invalid(ADD_REFUSALS.brief);
  if ((input.acceptanceCriteria?.length ?? 0) > L.maxAcceptanceChars)
    return invalid(ADD_REFUSALS.acceptance);
  const key = input.idempotencyKey;
  if (key.length < 1 || key.length > L.maxAddWorkKeyChars || !IDEMPOTENCY_KEY_PATTERN.test(key))
    return invalid(ADD_REFUSALS.key);
  if ((input.project?.length ?? 0) > L.maxProjectChars) return invalid(ADD_REFUSALS.project);
  const labels = input.labels ?? [];
  if (labels.length > L.maxLabels || labels.some((l) => l.length < 1 || l.length > L.maxLabelChars))
    return invalid(ADD_REFUSALS.labels);
  return null;
}

/**
 * A digest of what one `add_work` call asks for, in a fixed field order. A retry under the same
 * key is compared with the first call's digest, never with the item as a person changed it.
 */
function addWorkDigest(input: AddWorkRequest): string {
  const fields = [
    input.repository?.toLowerCase() ?? null,
    input.title,
    input.brief,
    input.acceptanceCriteria ?? null,
    input.mode,
    input.project ?? null,
    input.labels ?? null,
  ];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

type Added = { item: WorkItemRecord; start: WorkStartRecord; replayed: boolean };

/**
 * One `add_work` call in one transaction: lock and count the member's unfinished MCP work, answer
 * a replay from the stored item, resolve the repository among the workspace's connected ones and
 * the connection's consent list, then save the item and its origin.
 */
function* addSteps(
  q: Q,
  scope: RuntimeReadScope,
  input: AddWorkRequest,
  digest: string,
  now: number,
): Steps<Added | WriteRefusal> {
  const unfinished = yield* unfinishedMcpWorkCountSteps(q, scope.workspaceId, scope.userId);
  const key = connectionKey(scope, input.idempotencyKey);
  const existing = yield* workStartForKeySteps(q, scope.workspaceId, key);
  if (existing !== null) {
    const origin = yield* mcpWorkOriginSteps(q, existing.itemId);
    if (origin !== null && origin.requestDigest !== digest)
      return refusal("idempotency_conflict", ADD_REFUSALS.conflict);
    const item = yield* getWorkItemSteps(q, existing.itemId);
    if (item !== null) return { item, start: existing, replayed: true };
  }
  let repository: string | null = null;
  if (input.repository !== undefined) {
    const name = input.repository.toLowerCase();
    const limited = scope.grantRepositories ?? null;
    if (limited !== null && !limited.includes(name))
      return refusal("not_found", ADD_REFUSALS.repository);
    const binding = yield* connectedRepositorySteps(q, scope.workspaceId, name);
    if (binding === null) return refusal("not_found", ADD_REFUSALS.repository);
    repository = `${binding.owner}/${binding.repo}`;
  }
  if (unfinished >= WORK_WRITE_LIMITS.maxUnfinishedPerMember)
    return refusal("work_cap_reached", ADD_REFUSALS.cap);
  const saved = yield* saveWorkSteps(q, {
    actor: { workspaceId: scope.workspaceId, userId: scope.userId },
    title: input.title,
    brief: input.brief,
    acceptanceCriteria: input.acceptanceCriteria ?? null,
    repository,
    mode: input.mode,
    idempotencyKey: key,
    needsApproval: true,
    now,
  });
  if (!saved.ok)
    return saved.refusal.reason === "repository"
      ? refusal("not_found", ADD_REFUSALS.repository)
      : refusal("refused", saved.refusal.message);
  if (!saved.created) return { item: saved.item, start: saved.start, replayed: true };
  yield* insertMcpWorkOriginSteps(q, {
    itemId: saved.item.id,
    workspaceId: scope.workspaceId,
    grantId: scope.grantId,
    requestDigest: digest,
    createdAt: now,
  });
  return { item: saved.item, start: saved.start, replayed: false };
}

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
      const invalid = invalidAdd(input);
      if (invalid !== null) return invalid;
      const origin = options.origin();
      const digest = addWorkDigest(input);
      const added = await retried(store, (q) => addSteps(q, scope, input, digest, now()));
      if ("refused" in added) return added;
      return {
        id: added.item.key,
        url: itemUrl(origin, added.item),
        state: added.item.state,
        created: !added.replayed,
        replayed: added.replayed,
        repository: added.start.repository,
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
