import { createHash } from "node:crypto";
import { dashboardIssuePath } from "../dashboard-links";
import {
  auditWorkspaceAccessSteps,
  connectedRepositorySteps,
  getWorkItemSteps,
  insertMcpWorkOriginSteps,
  lockWorkRelationsSteps,
  mcpWorkOriginSteps,
  mcpStartRequestSteps,
  openMcpStartRequestSteps,
  resolveMcpStartRequestSteps,
  workspaceMemberSteps,
  workStartForItemSteps,
  type Db,
  type McpStartRequestRow,
  type Q,
  type Steps,
  type WorkItemRecord,
  type WorkStartRecord,
  unfinishedMcpWorkCountSteps,
  workStartForKeySteps,
  workStartSteps,
} from "../db";
import { setWorkDependenciesSteps } from "../intake";
import {
  actorRefusalSteps,
  approveWorkSteps,
  retryRacedWrite,
  saveWorkSteps,
  startWorkSteps,
} from "../work-start";
import {
  IDEMPOTENCY_KEY_PATTERN,
  WORK_WRITE_LIMITS,
  type AddWorkResult,
  type RuntimeReadScope,
  type StartWorkResult,
} from "./contract";
import {
  auditStartSteps,
  checkGitHubRead,
  StartRefused,
  unconfirmedRepositoryAccess,
  type ReadRepositoryAccess,
} from "./start-check";
import type { AddWorkRequest, StartWorkRequest, WorkWriter, WriteRefusal } from "./writer";

export interface LiveWorkWriterOptions {
  store: Db;
  /** The public origin of this Paws, for work item addresses. Null leaves them out. */
  origin: () => string | null;
  now?: () => number;
  /** Reads live whether the GitHub App can still read a repository. Without one, starts fail closed. */
  readRepository?: ReadRepositoryAccess;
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
  /** The repository the live check read before this transaction, for an advance start. */
  checkedRepository: string | null,
): Steps<StartWorkResult> {
  yield* lockWorkRelationsSteps(q, scope.workspaceId);
  const found = yield* workStartForItemSteps(q, scope.workspaceId, input.id);
  if (found === null) return refused(input.id, NOT_FOUND);
  const start = yield* workStartSteps(q, found.itemId, true);
  if (start === null || start.workspaceId !== scope.workspaceId)
    return refused(input.id, NOT_FOUND);
  if (!visible(scope, start.repository)) return refused(input.id, NOT_FOUND);
  if (start.repository === null)
    return refused(input.id, "Choose a repository for this work in Paws before it starts.");
  const item = yield* getWorkItemSteps(q, start.itemId);
  if (item === null) return refused(input.id, NOT_FOUND);
  if (start.startedAt !== null) return started(item, true);
  const actor = { workspaceId: scope.workspaceId, userId: scope.userId };
  const approved = !start.needsApproval || start.approvedVersion === start.version;
  const advance =
    !approved && (scope.startRepositories ?? []).includes(start.repository.toLowerCase());
  if (!approved) {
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
    if (checkedRepository !== start.repository.toLowerCase())
      throw new StartRefused(
        "changed",
        refused(item.key, "The work changed while it was being started. Ask again.", item.state),
      );
    const approval = yield* approveWorkSteps(q, {
      actor,
      itemId: start.itemId,
      version: start.version,
      now,
    });
    if (!approval.ok)
      throw new StartRefused(
        approval.refusal.reason,
        refused(item.key, approval.refusal.message, item.state),
      );
  }
  const result = yield* startWorkSteps(q, {
    actor,
    itemId: start.itemId,
    expectedVersion: start.version,
    now,
  });
  if (!result.ok) {
    const answer = refused(item.key, result.refusal.message, item.state);
    if (advance) throw new StartRefused(result.refusal.reason, answer);
    return answer;
  }
  yield* resolveMcpStartRequestSteps(q, {
    itemId: start.itemId,
    resolution: "started",
    resolvedBy: scope.userId,
    now,
  });
  if (advance && result.started)
    yield* auditStartSteps(q, {
      workspaceId: scope.workspaceId,
      userId: scope.userId,
      wayIn: "mcp_advance",
      grantId: scope.grantId,
      itemId: start.itemId,
      reason: null,
      now,
    });
  return started(result.item, !result.started);
}

/**
 * The item and repository of a start that would go ahead on the member's advance approval, read
 * now; null when this call would not start work on an advance approval.
 */
function* advanceStartSteps(
  q: Q,
  scope: RuntimeReadScope,
  input: StartWorkRequest,
): Steps<{ itemId: string; key: string; state: string; repository: string } | null> {
  const start = yield* workStartForItemSteps(q, scope.workspaceId, input.id);
  if (start === null || start.repository === null || start.startedAt !== null) return null;
  if (!visible(scope, start.repository)) return null;
  if (!start.needsApproval || start.approvedVersion === start.version) return null;
  const repository = start.repository.toLowerCase();
  if (!(scope.startRepositories ?? []).includes(repository)) return null;
  const item = yield* getWorkItemSteps(q, start.itemId);
  if (item === null) return null;
  return { itemId: start.itemId, key: item.key, state: item.state, repository };
}

/**
 * The live check before an advance start writes anything: the connection's member is still an
 * active member who may start work, and the repository is still connected. A refusal is audited.
 */
function* advanceGateSteps(
  q: Q,
  scope: RuntimeReadScope,
  advance: { itemId: string; key: string; state: string; repository: string },
  now: number,
): Steps<StartWorkResult | null> {
  const member = yield* actorRefusalSteps(q, {
    workspaceId: scope.workspaceId,
    userId: scope.userId,
  });
  const connected =
    member === null
      ? yield* connectedRepositorySteps(q, scope.workspaceId, advance.repository)
      : null;
  if (member === null && connected !== null) return null;
  yield* auditStartSteps(q, {
    workspaceId: scope.workspaceId,
    userId: scope.userId,
    wayIn: "mcp_advance",
    grantId: scope.grantId,
    itemId: advance.itemId,
    reason: member === null ? "repository" : member.reason,
    now,
  });
  return refused(
    advance.key,
    member?.message ?? `${advance.repository} is no longer connected to this workspace.`,
    advance.state,
  );
}

/**
 * One workspace access audit record for one `add_work` call, accepted or refused, in the call's
 * transaction when it saved something. It holds the connection, the tool, the work item and a
 * fixed code: no token, brief or other text from the call.
 */
function* auditAddWorkSteps(
  q: Q,
  scope: RuntimeReadScope,
  itemId: string | null,
  error: string | null,
  now: number,
): Steps<void> {
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: scope.workspaceId,
    userId: scope.userId,
    action: error === null ? "mcp.write.accepted" : "mcp.write.refused",
    subject: JSON.stringify({ connection: scope.grantId, tool: "add_work", item: itemId, error }),
    now,
  });
}

/** The MCP write tools over the start command. No tracker, GitHub or runner is called. */
export function createLiveWorkWriter(options: LiveWorkWriterOptions): WorkWriter {
  const { store } = options;
  const now = options.now ?? Date.now;
  const readRepository = options.readRepository ?? unconfirmedRepositoryAccess;
  return {
    setDependencies: (scope, input) =>
      store.transaction(function* (q) {
        const result = yield* setWorkDependenciesSteps(q, {
          workspaceId: scope.workspaceId,
          userId: scope.userId,
          repositories: scope.repositories,
          key: input.key,
          dependsOn: input.dependsOn,
        });
        yield* auditWorkspaceAccessSteps(q, {
          workspaceId: scope.workspaceId,
          userId: scope.userId,
          action: `mcp.set_dependencies.${result.ok ? "accepted" : result.reason}`,
          subject: scope.grantId,
          now: now(),
        });
        return result;
      }),

    async addWork(scope, input: AddWorkRequest): Promise<AddWorkResult | WriteRefusal> {
      const invalid = invalidAdd(input);
      if (invalid !== null) {
        await store.run((q) => auditAddWorkSteps(q, scope, null, invalid.code ?? "refused", now()));
        return invalid;
      }
      const origin = options.origin();
      const digest = addWorkDigest(input);
      const added = await retryRacedWrite(store, function* (q) {
        const at = now();
        const result = yield* addSteps(q, scope, input, digest, at);
        if ("refused" in result)
          yield* auditAddWorkSteps(q, scope, null, result.code ?? "refused", at);
        else yield* auditAddWorkSteps(q, scope, result.item.id, null, at);
        return result;
      });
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
      const at = now();
      const advance = await store.run((q) => advanceStartSteps(q, scope, input));
      if (advance !== null) {
        const gate = await store.run((q) => advanceGateSteps(q, scope, advance, at));
        if (gate !== null) return gate;
        const github = await checkGitHubRead(readRepository, advance.repository);
        if (!github.ok) {
          await store.run((q) =>
            auditStartSteps(q, {
              workspaceId: scope.workspaceId,
              userId: scope.userId,
              wayIn: "mcp_advance",
              grantId: scope.grantId,
              itemId: advance.itemId,
              reason: github.reason,
              now: at,
            }),
          );
          return refused(advance.key, github.message, advance.state);
        }
      }
      try {
        return await retryRacedWrite(store, (q) =>
          startSteps(q, scope, input, origin, at, advance?.repository ?? null),
        );
      } catch (error) {
        if (!(error instanceof StartRefused)) throw error;
        const stopped = error as StartRefused<StartWorkResult>;
        if (advance === null) return stopped.result;
        await store.run((q) =>
          auditStartSteps(q, {
            workspaceId: scope.workspaceId,
            userId: scope.userId,
            wayIn: "mcp_advance",
            grantId: scope.grantId,
            itemId: advance.itemId,
            reason: stopped.reason,
            now: at,
          }),
        );
        return stopped.result;
      }
    },
  };
}

export type StartDecision = "approve" | "refuse";

export type StartDecisionResult =
  | { ok: true; item: WorkItemRecord; start: WorkStartRecord; request: McpStartRequestRow }
  | { ok: false; status: 403 | 404 | 409 | 503; message: string };

type DecisionInput = {
  workspaceId: string;
  deciderId: string;
  itemId: string;
  decision: StartDecision;
  /** The pending request the dashboard showed the person deciding. */
  expected?: { connectionId: string; version: number; requestedAt: string };
  /** Reads live whether the GitHub App can still read the repository. */
  readRepository: ReadRepositoryAccess;
  now?: number;
};

type DecisionCheck =
  | { done: StartDecisionResult }
  | { request: McpStartRequestRow; start: WorkStartRecord };

const denied = (status: 403 | 404 | 409 | 503, message: string) =>
  ({ ok: false, status, message }) as const;

function* decisionAuditSteps(
  q: Q,
  input: DecisionInput,
  request: McpStartRequestRow,
  reason: string | null,
  now: number,
): Steps<void> {
  yield* auditStartSteps(q, {
    workspaceId: input.workspaceId,
    userId: input.deciderId,
    wayIn: "dashboard",
    grantId: request.grantId,
    itemId: input.itemId,
    reason,
    now,
  });
}

function sameRequest(left: McpStartRequestRow, right: McpStartRequestRow): boolean {
  return (
    left.itemId === right.itemId &&
    left.workspaceId === right.workspaceId &&
    left.grantId === right.grantId &&
    left.userId === right.userId &&
    left.idempotencyKey === right.idempotencyKey &&
    left.version === right.version &&
    left.requestedAt === right.requestedAt
  );
}

/**
 * The checks a decision reads now, before an approval writes anything: the request still waits,
 * the decider is the member who asked or an admin and is still an active member, and the
 * repository is still connected. A refusal of a visible request is audited; a refuse decision
 * ends the request here.
 */
function* decisionCheckSteps(
  q: Q,
  input: DecisionInput,
  now: number,
  expected?: McpStartRequestRow,
): Steps<DecisionCheck> {
  yield* lockWorkRelationsSteps(q, input.workspaceId);
  const request = yield* mcpStartRequestSteps(q, input.itemId);
  if (request === null || request.workspaceId !== input.workspaceId)
    return { done: denied(404, "Paws has no such start request.") };
  if (request.resolution !== null)
    return { done: denied(409, "This start request already ended.") };
  if (expected !== undefined && !sameRequest(request, expected))
    return {
      done: denied(
        409,
        "The start request changed while it was being approved. Ask to start it again.",
      ),
    };
  if (expected === undefined && input.expected !== undefined) {
    const shown = input.expected;
    if (
      request.grantId !== shown.connectionId ||
      request.version !== shown.version ||
      request.requestedAt !== Date.parse(shown.requestedAt)
    )
      return { done: denied(409, "The start request changed. Refresh and try again.") };
  }
  const decider = yield* workspaceMemberSteps(q, input.workspaceId, input.deciderId);
  const refuse = function* (status: 403 | 404 | 409, reason: string, message: string) {
    yield* decisionAuditSteps(q, input, request, reason, now);
    return { done: denied(status, message) };
  };
  if (decider === null || (decider.userId !== request.userId && decider.role !== "admin"))
    return yield* refuse(
      403,
      "actor",
      "Only the member who asked or an admin can decide this start.",
    );
  const actor = yield* actorRefusalSteps(q, {
    workspaceId: input.workspaceId,
    userId: input.deciderId,
  });
  if (actor !== null) return yield* refuse(403, actor.reason, actor.message);
  const close = (resolution: "approved" | "refused" | "changed") =>
    resolveMcpStartRequestSteps(q, {
      itemId: input.itemId,
      resolution,
      resolvedBy: input.deciderId,
      now,
    });
  const start = yield* workStartForItemSteps(q, input.workspaceId, input.itemId);
  if (start === null) return { done: denied(404, "Paws has no such work.") };
  if (input.decision === "refuse") {
    yield* close("refused");
    yield* decisionAuditSteps(q, input, request, "declined", now);
    const item = (yield* getWorkItemSteps(q, input.itemId))!;
    const ended = (yield* mcpStartRequestSteps(q, input.itemId))!;
    return { done: { ok: true, item, start, request: ended } };
  }
  if (start.version !== request.version) {
    yield* close("changed");
    yield* decisionAuditSteps(q, input, request, "changed", now);
    return {
      done: denied(409, "The work changed after the start was asked for. Ask to start it again."),
    };
  }
  if (
    start.repository !== null &&
    (yield* connectedRepositorySteps(q, input.workspaceId, start.repository)) === null
  )
    return yield* refuse(
      409,
      "repository",
      `${start.repository} is no longer connected to this workspace.`,
    );
  return { request, start };
}

/**
 * A person's decision on a start an MCP client asked for. The member who asked, or a workspace
 * admin, decides. Approving first reads, now, that the decider may still act, that the repository
 * is still connected and that the GitHub App can still read it, live from GitHub; a GitHub read
 * that fails refuses with `GITHUB_UNCONFIRMED` and leaves the request waiting. It then approves
 * the version the client asked to start and starts it with the member who asked as its owner.
 * Refusing starts nothing. Each start and each refused start is audited.
 */
export async function decideMcpStart(
  store: Db,
  input: DecisionInput,
): Promise<StartDecisionResult> {
  const now = input.now ?? Date.now();
  const first = await store.transaction((q) => decisionCheckSteps(q, input, now));
  if ("done" in first) return first.done;
  const repository = first.start.repository;
  if (repository !== null) {
    const github = await checkGitHubRead(input.readRepository, repository);
    if (!github.ok) {
      await store.run((q) => decisionAuditSteps(q, input, first.request, github.reason, now));
      return denied(github.status, github.message);
    }
  }
  try {
    return await store.transaction(function* (q): Steps<StartDecisionResult> {
      const check = yield* decisionCheckSteps(q, input, now, first.request);
      if ("done" in check) return check.done;
      if (check.start.repository !== repository)
        return denied(409, "The work changed after the start was asked for. Ask again.");
      const { request } = check;
      const approval = yield* approveWorkSteps(q, {
        actor: { workspaceId: input.workspaceId, userId: input.deciderId },
        itemId: input.itemId,
        version: request.version,
        now,
      });
      if (!approval.ok)
        throw new StartRefused(approval.refusal.reason, denied(409, approval.refusal.message));
      const result = yield* startWorkSteps(q, {
        actor: { workspaceId: input.workspaceId, userId: request.userId },
        itemId: input.itemId,
        expectedVersion: request.version,
        now,
      });
      if (!result.ok)
        throw new StartRefused(result.refusal.reason, denied(409, result.refusal.message));
      yield* resolveMcpStartRequestSteps(q, {
        itemId: input.itemId,
        resolution: "approved",
        resolvedBy: input.deciderId,
        now,
      });
      yield* decisionAuditSteps(q, input, request, null, now);
      return {
        ok: true,
        item: result.item,
        start: result.start,
        request: (yield* mcpStartRequestSteps(q, input.itemId))!,
      };
    });
  } catch (error) {
    if (!(error instanceof StartRefused)) throw error;
    const stopped = error as StartRefused<StartDecisionResult>;
    await store.run((q) => decisionAuditSteps(q, input, first.request, stopped.reason, now));
    return stopped.result;
  }
}
