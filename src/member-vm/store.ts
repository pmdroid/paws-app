import {
  beginMemberVmDeleteSteps,
  cancelMemberVmJobsSteps,
  emitJobReady,
  enqueueJobSteps,
  memberVmByIdSteps,
  openMemberVmJobSteps,
  retryMemberVmDeleteSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceMemberVmsSteps,
  type Db,
  type MemberVm,
  type Q,
  type Steps,
} from "../db";
import { isWorkspaceAdmin } from "../workspace";

export const MEMBER_VM_QUEUE = "member_vm.provision";
export const MEMBER_VM_DELETE_QUEUE = "member_vm.delete";

export type MemberVmBlockingTask = { itemId: string; identifier: string; title: string };

export { MEMBER_VM_DELETE_STEPS, MEMBER_VM_STEPS } from "../db";
export type { MemberVm, MemberVmDeleteStep, MemberVmStep } from "../db";

export type MemberRef = { workspaceId: string; userId: string };

export function getMemberVm(store: Db, id: string): Promise<MemberVm | null> {
  return store.run((q) => memberVmByIdSteps(q, id));
}

export class MemberVmDeleteDenied extends Error {
  constructor() {
    super("Only the VM's owner or a workspace admin can delete this VM.");
    this.name = "MemberVmDeleteDenied";
  }
}

export class MemberVmMissing extends Error {
  constructor() {
    super("This VM no longer exists.");
    this.name = "MemberVmMissing";
  }
}

export function* mayDeleteMemberVmSteps(q: Q, row: MemberVm, requester: MemberRef): Steps<boolean> {
  if (row.workspaceId !== requester.workspaceId) return false;
  const member = yield* memberAccessSteps(q, requester);
  if (!workspaceMemberUsable(member)) return false;
  return row.userId === requester.userId || isWorkspaceAdmin(member.role);
}

export function listDeletableMemberVms(store: Db, requester: MemberRef): Promise<MemberVm[]> {
  return store.run(function* (q) {
    const deletable: MemberVm[] = [];
    for (const row of yield* workspaceMemberVmsSteps(q, requester.workspaceId))
      if (yield* mayDeleteMemberVmSteps(q, row, requester)) deletable.push(row);
    return deletable;
  });
}

export async function startMemberVmDelete(
  store: Db,
  input: MemberRef & { id: string; force?: boolean; now?: number },
): Promise<MemberVm> {
  const now = input.now ?? Date.now();
  const force = input.force === true ? 1 : 0;
  const { vm, enqueued: jobAdded } = await store.transaction(function* (q) {
    const row = yield* memberVmByIdSteps(q, input.id);
    if (row === null || row.workspaceId !== input.workspaceId) throw new MemberVmMissing();
    if (!(yield* mayDeleteMemberVmSteps(q, row, input))) throw new MemberVmDeleteDenied();
    if (row.deleteStep === null) {
      yield* beginMemberVmDeleteSteps(q, { id: row.id, requestedBy: input.userId, force, now });
      yield* cancelMemberVmJobsSteps(q, {
        queue: MEMBER_VM_QUEUE,
        memberVmId: row.id,
        statuses: ["pending"],
        now,
      });
    } else if (row.deleteFailure !== null || force > row.deleteForce) {
      yield* retryMemberVmDeleteSteps(q, row.id, force, now);
    }
    const enqueued = yield* ensureDeleteJobSteps(q, row.id, now);
    return { vm: (yield* memberVmByIdSteps(q, row.id))!, enqueued };
  });
  if (jobAdded) emitJobReady(store);
  return vm;
}

function* ensureDeleteJobSteps(q: Q, id: string, now: number): Steps<boolean> {
  if (yield* openMemberVmJobSteps(q, MEMBER_VM_DELETE_QUEUE, id)) return false;
  yield* enqueueJobSteps(q, { queue: MEMBER_VM_DELETE_QUEUE, payload: { memberVmId: id }, now });
  return true;
}

function memberAccessSteps(q: Q, member: MemberRef) {
  return workspaceMemberSteps(q, member.workspaceId, member.userId);
}
