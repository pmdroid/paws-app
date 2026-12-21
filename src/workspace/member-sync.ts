import { sleep } from "../core";
import {
  activeWorkspaceLinearUserIdsSteps,
  enqueueJobOnce,
  getWorkspaceSteps,
  listWorkspaceIdsSteps,
  syncWorkspaceMemberSteps,
  workspaceForOrganization,
  workspaceLinearMemberSteps,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import type { LinearMembershipChange, LinearMembershipReads } from "../linear";

export const WORKSPACE_MEMBER_SYNC_JOB = "workspace.members.sync";
export const WORKSPACE_MEMBER_SYNC_EVERY_MS = 24 * 60 * 60_000;

export function createWorkspaceMemberSync(
  store: Db,
  memberships: LinearMembershipReads,
  now = Date.now,
  wait = sleep,
) {
  const activeUsers = (id: string) => store.run((q) => activeWorkspaceLinearUserIdsSteps(q, id));

  async function resyncWorkspaceMember(
    workspaceId: string,
    linearUserId: string,
    signal = new AbortController().signal,
  ): Promise<void> {
    const workspace = await store.run(function* (q) {
      if (yield* workspaceLinearMemberSteps(q, workspaceId, linearUserId))
        return yield* getWorkspaceSteps(q, workspaceId);
    });
    if (!workspace?.organizationId) return;
    const organizationId = workspace.organizationId;
    signal.throwIfAborted();
    const observedAt = now();
    let identity;
    try {
      identity = await memberships.member(
        organizationId,
        linearUserId,
        AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      );
      if (identity.userId !== linearUserId || identity.organizationId !== organizationId)
        throw new Error("Linear returned another member.");
    } catch (error) {
      signal.throwIfAborted();
      journalCaught(error, "workspace.resyncWorkspaceMember", null);
      return;
    }
    signal.throwIfAborted();
    await store.transaction(function* (q) {
      const current = yield* workspaceLinearMemberSteps(q, workspaceId, linearUserId);
      if (!current) return;
      yield* syncWorkspaceMemberSteps(q, {
        workspaceId,
        userId: current.userId,
        role: "member",
        active: identity.active && !identity.guest,
        teamIds: identity.teamIds,
        now: observedAt,
      });
    });
  }
  async function enqueue(change: LinearMembershipChange): Promise<void> {
    const workspace = await workspaceForOrganization(store, change.organizationId);
    if (!workspace) return;
    const users =
      change.linearUserId === null ? await activeUsers(workspace.id) : [change.linearUserId];
    for (const linearUserId of users) {
      await enqueueJobOnce(store, {
        queue: WORKSPACE_MEMBER_SYNC_JOB,
        now: now(),
        jobKey: `${WORKSPACE_MEMBER_SYNC_JOB}:${JSON.stringify([workspace.id, linearUserId, change.deliveryId])}`,
        payload: { workspaceId: workspace.id, linearUserId },
      });
    }
  }
  async function run(payload: unknown, signal: AbortSignal): Promise<void> {
    const { workspaceId: target, linearUserId: user } = payload as {
      workspaceId?: string;
      linearUserId?: string;
    };
    if (target && user) return resyncWorkspaceMember(target, user, signal);
    let first = true;
    for (const workspaceId of await store.run(listWorkspaceIdsSteps)) {
      for (const linearUserId of await activeUsers(workspaceId)) {
        if (!first) await wait(1_000, signal);
        first = false;
        await resyncWorkspaceMember(workspaceId, linearUserId, signal);
      }
    }
  }
  return { resyncWorkspaceMember, enqueue, run };
}
