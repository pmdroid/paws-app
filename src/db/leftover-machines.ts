import { and, eq, inArray, isNull, ne, notInArray } from "drizzle-orm";
import type { Q, Steps } from "./db";

const RETIRED_QUEUES = [
  "member_vm.provision",
  "member_vm.delete",
  "linear.redelegation",
  "parent.delegations",
  "workspace.assignment",
  "workspace.assignment.expire",
];

export type LeftoverMachines = { vms: string[]; runners: { id: string; name: string }[] };

// Why: Paws no longer lists member VMs or personal runners. A VM can still cost money and a machine can still be connected, so startup names what is left. Their rows stay.
export function* leftoverMachinesSteps(q: Q, now: number): Steps<LeftoverMachines> {
  const { job, memberVm, runner, vmHost } = q.t;
  yield* q.exec(
    q.orm
      .update(job)
      .set({
        status: "cancelled",
        finishedAt: now,
        lockedBy: null,
        lockedUntil: null,
        lastError: "Paws no longer has this kind of job",
      })
      .where(and(inArray(job.queue, RETIRED_QUEUES), inArray(job.status, ["pending", "running"]))),
  );
  const vms = yield* q.all(
    q.orm
      .select({ name: memberVm.vmName, provider: memberVm.provider })
      .from(memberVm)
      .orderBy(memberVm.createdAt, memberVm.id),
  );
  const vmRunners = q.orm
    .select({ id: memberVm.runnerId })
    .from(memberVm)
    .where(ne(memberVm.runnerId, ""));
  const runners = yield* q.all(
    q.orm
      .select({ id: runner.id, name: runner.name })
      .from(runner)
      .where(
        and(
          eq(runner.isolation, "none"),
          isNull(runner.revokedAt),
          ne(runner.status, "revoked"),
          notInArray(runner.id, q.orm.select({ id: vmHost.runnerId }).from(vmHost)),
          notInArray(runner.id, vmRunners),
        ),
      )
      .orderBy(runner.createdAt, runner.id),
  );
  return {
    vms: vms.map(({ name, provider }) => `${name} (${provider})`),
    runners,
  };
}
