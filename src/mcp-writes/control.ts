import { ulid } from "../core";
import {
  addMcpPreApprovalSteps,
  auditWorkspaceAccessSteps,
  claimMcpWriteRequestSteps,
  finishMcpWriteRequestSteps,
  getWorkItemSteps,
  hasMcpPreApprovalSteps,
  insertMcpWriteRequestSteps,
  listMcpPreApprovalsSteps,
  listMcpWriteRequestsSteps,
  listWorkItemRepositoriesSteps,
  mcpGrantSteps,
  mcpWorkItemIdsSteps,
  mcpWriteRequestForKeySteps,
  mcpWriteRequestSteps,
  releaseMcpWriteRequestSteps,
  removeMcpPreApprovalSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceSessionIdsSteps,
  workStartSteps,
  type Db,
  type McpGrantRow,
  type McpPreApprovalRow,
  type McpWriteAction,
  type McpWriteRequestRow,
  type Q,
  type Steps,
} from "../db";
import type { ControlOutcome, ExecutionControlCore } from "../execution-controls";
import { memberRepositoriesSteps } from "../improvements";
import {
  WORK_CONTROL_EFFECTS,
  WORK_CONTROL_SCOPE,
  type WorkControl,
  type WorkControlReceipt,
} from "../mcp";
import type { WorkspacePrincipal } from "../workspace";

type Principal = Pick<WorkspacePrincipal, "workspaceId" | "userId">;

export interface McpWorkControlOptions {
  store: Db;
  controls: () => ExecutionControlCore | null;
  linearClientId: () => Promise<string | null> | string | null;
  now?: () => number;
}

export type McpRequestView = WorkControlReceipt & { grantId: string };

export type McpDecision =
  | { kind: "decided"; request: McpRequestView }
  | { kind: "already_decided"; request: McpRequestView }
  | { kind: "not_found" }
  | { kind: "unavailable" };

export interface McpWorkControl extends WorkControl {
  requests(principal: Principal): Promise<McpRequestView[]>;
  decide(principal: Principal, id: string, decision: "approve" | "refuse"): Promise<McpDecision>;
  preApprovals(principal: Principal): Promise<McpPreApprovalRow[]>;
  addPreApproval(
    principal: Principal,
    action: McpWriteAction,
    repository: string,
  ): Promise<McpPreApprovalRow[] | null>;
  removePreApproval(
    principal: Principal,
    action: McpWriteAction,
    repository: string,
  ): Promise<boolean>;
}

const iso = (ms: number) => new Date(ms).toISOString();

function receiptOf(row: McpWriteRequestRow): McpRequestView {
  return {
    receiptId: row.id,
    grantId: row.grantId,
    status: row.status,
    reason: row.reason,
    action: row.action,
    workId: row.workId,
    target:
      row.workItemId === null || row.state === null
        ? null
        : {
            repository: row.repository,
            state: row.state,
            version: row.expectedVersion,
            runId: row.runId,
          },
    effects: [...WORK_CONTROL_EFFECTS[row.action]],
    preApproved: row.preApproved,
    requestedAt: iso(row.createdAt),
    decidedAt: row.decidedAt === null || row.status === "requested" ? null : iso(row.decidedAt),
  };
}

function toolReceipt(row: McpWriteRequestRow): WorkControlReceipt {
  const { grantId: _grantId, ...receipt } = receiptOf(row);
  return receipt;
}

function* reachSteps(
  q: Q,
  grant: McpGrantRow | null,
  itemIds: readonly string[],
  clientId: string | null,
  at: number,
): Steps<{ itemId: string; repository: string; sessionIds: string[] } | null> {
  if (
    grant === null ||
    grant.revokedAt !== null ||
    grant.expiresAt <= at ||
    !grant.scopes.includes(WORK_CONTROL_SCOPE)
  )
    return null;
  const member = yield* workspaceMemberSteps(q, grant.workspaceId, grant.userId);
  if (!workspaceMemberUsable(member)) return null;
  const visible = new Set(
    (yield* memberRepositoriesSteps(q, grant.workspaceId, grant.userId)).map((name) =>
      name.toLowerCase(),
    ),
  );
  const allowed =
    grant.repositories === null
      ? visible
      : new Set(grant.repositories.map((name) => name.toLowerCase()).filter((n) => visible.has(n)));
  // Work with no source has no Linear session; without a Linear app there are no sessions.
  const sessions =
    clientId === null
      ? []
      : yield* workspaceSessionIdsSteps(q, grant.workspaceId, grant.userId, clientId);
  const bindings = yield* listWorkItemRepositoriesSteps(q, itemIds);
  for (const itemId of itemIds) {
    const start = yield* workStartSteps(q, itemId);
    if (
      start === null ||
      start.workspaceId !== grant.workspaceId ||
      start.startedBy !== grant.userId ||
      start.startedAt === null
    )
      continue;
    const item = yield* getWorkItemSteps(q, itemId);
    const binding = bindings.get(itemId);
    const repository = (
      binding ? `${binding.owner}/${binding.repo}` : start.repository
    )?.toLowerCase();
    if (!item || !repository || !allowed.has(repository)) continue;
    if (item.sessionKey === null) {
      // Work with no source: the member who started it may ask to control it.
      if (item.linearIssueId !== null) continue;
      return { itemId, repository, sessionIds: [] };
    }
    if (!sessions.includes(item.sessionKey)) continue;
    return { itemId, repository, sessionIds: [item.sessionKey] };
  }
  return null;
}

function refusalOf(outcome: ControlOutcome): string {
  return outcome === "failed" ? "failed" : "expired";
}

export function createMcpWorkControl(options: McpWorkControlOptions): McpWorkControl {
  const { store } = options;
  const now = options.now ?? Date.now;
  const clientIdOf = async () => (await options.linearClientId()) || null;

  async function apply(
    row: McpWriteRequestRow,
    preApproved: boolean,
  ): Promise<McpWriteRequestRow | null> {
    const controls = options.controls();
    if (controls === null) return null;
    const at = now();
    const claimed = await store.run((q) =>
      claimMcpWriteRequestSteps(q, { id: row.id, decidedBy: row.userId, preApproved, now: at }),
    );
    if (!claimed) return await store.run((q) => mcpWriteRequestSteps(q, row.id));
    const clientId = await clientIdOf();
    const reach = await store.run(function* (q) {
      return yield* reachSteps(
        q,
        yield* mcpGrantSteps(q, row.grantId),
        [row.workItemId!],
        clientId,
        at,
      );
    });
    const outcome: ControlOutcome = reach
      ? await controls.control({
          workItemId: row.workItemId!,
          action: row.action,
          principal: { workspaceId: row.workspaceId, userId: row.userId },
          sessionIds: reach.sessionIds,
          expected: {
            version: row.expectedVersion,
            currentRunId: row.runId,
            sessionGeneration: row.sessionGeneration ?? -1,
          },
        })
      : "not_found";
    if (outcome === "unavailable") {
      await store.run((q) => releaseMcpWriteRequestSteps(q, row.id));
      return null;
    }
    const status = outcome === "applied" || outcome === "queued" ? outcome : "refused";
    return await store.transaction(function* (q) {
      yield* finishMcpWriteRequestSteps(q, {
        id: row.id,
        status,
        reason: status === "refused" ? refusalOf(outcome) : null,
      });
      yield* auditWorkspaceAccessSteps(q, {
        workspaceId: row.workspaceId,
        userId: row.userId,
        action: preApproved ? "mcp.request.pre_approved" : "mcp.request.approved",
        subject: `${row.id} ${row.action}:${row.workItemId} ${status}`,
        now: at,
      });
      return yield* mcpWriteRequestSteps(q, row.id);
    });
  }

  return {
    async request(scope, call) {
      const at = now();
      const known = await store.run((q) =>
        mcpWriteRequestForKeySteps(q, scope.grantId, call.idempotencyKey),
      );
      if (known) return toolReceipt(known);
      const controls = options.controls();
      const clientId = await clientIdOf();
      const reach = await store.run(function* (q) {
        const grant = yield* mcpGrantSteps(q, scope.grantId);
        if (grant?.userId !== scope.userId || grant.workspaceId !== scope.workspaceId) return null;
        return yield* reachSteps(
          q,
          grant,
          yield* mcpWorkItemIdsSteps(q, call.workId),
          clientId,
          at,
        );
      });
      const principal = { workspaceId: scope.workspaceId, userId: scope.userId };
      const target =
        reach && controls
          ? await controls.inspect(reach.itemId, principal, reach.sessionIds)
          : null;
      const refusal =
        controls === null
          ? "unavailable"
          : target === null
            ? "not_found"
            : target.item.version !== call.expectedVersion
              ? "version_conflict"
              : !target.actions.includes(call.action)
                ? "not_available"
                : null;
      const id = ulid();
      const row = await store.run((q) =>
        insertMcpWriteRequestSteps(q, {
          id,
          workspaceId: scope.workspaceId,
          grantId: scope.grantId,
          userId: scope.userId,
          action: call.action,
          idempotencyKey: call.idempotencyKey,
          workId: call.workId,
          workItemId: target?.item.id ?? null,
          repository: target ? reach!.repository : null,
          state: target?.item.state ?? null,
          expectedVersion: call.expectedVersion,
          runId: target?.item.currentRunId ?? null,
          sessionGeneration: target?.sessionGeneration ?? null,
          status: refusal === null ? "requested" : "refused",
          reason: refusal,
          createdAt: at,
        }),
      );
      if (row.id !== id || row.status !== "requested") return toolReceipt(row);
      const preApproved = await store.run((q) =>
        hasMcpPreApprovalSteps(q, {
          workspaceId: row.workspaceId,
          userId: row.userId,
          action: row.action,
          repository: row.repository!,
        }),
      );
      return toolReceipt((preApproved ? await apply(row, true) : null) ?? row);
    },

    async requests(principal) {
      const rows = await store.run((q) =>
        listMcpWriteRequestsSteps(q, principal.workspaceId, principal.userId, 50),
      );
      return rows.map(receiptOf);
    },

    async decide(principal, id, decision) {
      const row = await store.run((q) => mcpWriteRequestSteps(q, id));
      if (
        row === null ||
        row.workspaceId !== principal.workspaceId ||
        row.userId !== principal.userId
      )
        return { kind: "not_found" };
      if (row.status !== "requested" || row.decidedAt !== null)
        return { kind: "already_decided", request: receiptOf(row) };
      if (decision === "approve") {
        const applied = await apply(row, false);
        return applied === null
          ? { kind: "unavailable" }
          : { kind: "decided", request: receiptOf(applied) };
      }
      const at = now();
      const refused = await store.transaction(function* (q) {
        const claimed = yield* claimMcpWriteRequestSteps(q, {
          id,
          decidedBy: principal.userId,
          preApproved: false,
          now: at,
        });
        if (!claimed) return null;
        yield* finishMcpWriteRequestSteps(q, { id, status: "refused", reason: "refused" });
        yield* auditWorkspaceAccessSteps(q, {
          ...principal,
          action: "mcp.request.refused",
          subject: `${id} ${row.action}:${row.workItemId}`,
          now: at,
        });
        return yield* mcpWriteRequestSteps(q, id);
      });
      const current = refused ?? (await store.run((q) => mcpWriteRequestSteps(q, id)))!;
      return { kind: refused ? "decided" : "already_decided", request: receiptOf(current) };
    },

    preApprovals(principal) {
      return store.run((q) => listMcpPreApprovalsSteps(q, principal.workspaceId, principal.userId));
    },

    async addPreApproval(principal, action, repository) {
      const name = repository.toLowerCase();
      const at = now();
      return await store.transaction(function* (q) {
        const visible = (yield* memberRepositoriesSteps(
          q,
          principal.workspaceId,
          principal.userId,
        )).map((entry) => entry.toLowerCase());
        if (!visible.includes(name)) return null;
        yield* addMcpPreApprovalSteps(q, { ...principal, action, repository: name, now: at });
        yield* auditWorkspaceAccessSteps(q, {
          ...principal,
          action: "mcp.pre_approval.added",
          subject: `${action} ${name}`,
          now: at,
        });
        return yield* listMcpPreApprovalsSteps(q, principal.workspaceId, principal.userId);
      });
    },

    async removePreApproval(principal, action, repository) {
      const name = repository.toLowerCase();
      const at = now();
      return await store.transaction(function* (q) {
        const removed = yield* removeMcpPreApprovalSteps(q, {
          ...principal,
          action,
          repository: name,
        });
        if (removed)
          yield* auditWorkspaceAccessSteps(q, {
            ...principal,
            action: "mcp.pre_approval.removed",
            subject: `${action} ${name}`,
            now: at,
          });
        return removed;
      });
    },
  };
}
