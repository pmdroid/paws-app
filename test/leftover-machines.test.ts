import { expect, test } from "bun:test";
import { leftoverMachinesSteps } from "../src/db";
import { seed, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const runner = (
  id: string,
  patch: { isolation?: "none" | "issue_vm"; revokedAt?: number } = {},
) => ({
  id,
  workspaceId: "acme",
  ownerUserId: "owner",
  name: `${id}-name`,
  status: patch.revokedAt ? "revoked" : "active",
  createdAt: 0,
  ...patch,
});

test("startup names member VMs and personal runners that are left, and cancels their jobs", async () => {
  const { db, close } = await tempStore();
  try {
    await withoutForeignKeys(db);
    await seed(
      db,
      (q) =>
        q.orm
          .insert(q.t.runner)
          .values([
            runner("personal"),
            runner("host"),
            runner("member-vm"),
            runner("issue-vm", { isolation: "issue_vm" }),
            runner("gone", { revokedAt: 1 }),
          ]),
      (q) =>
        q.orm.insert(q.t.vmHost).values({ runnerId: "host", updatedAt: 0, updatedBy: "owner" }),
      (q) =>
        q.orm.insert(q.t.memberVm).values(
          [
            { id: "vm-1", vmName: "ada-paws", runnerId: "member-vm", provider: "boat" },
            { id: "vm-2", vmName: "bo-paws", runnerId: null, provider: "exe-dev" },
          ].map((vm) => ({
            ...vm,
            workspaceId: "acme",
            userId: vm.id,
            step: "ready",
            stepStartedAt: 0,
            createdAt: 0,
            updatedAt: 0,
          })),
        ),
      (q) =>
        q.orm.insert(q.t.job).values(
          [
            "member_vm.provision",
            "member_vm.delete",
            "parent.delegations",
            "issue_vm.provision",
          ].map((queue) => ({
            queue,
            runAt: 0,
            createdAt: 0,
          })),
        ),
    );
    const left = await db.run((q) => leftoverMachinesSteps(q, 5));
    expect(left).toEqual({
      vms: ["ada-paws (boat)", "bo-paws (exe-dev)"],
      runners: [{ id: "personal", name: "personal-name" }],
    });
    const jobs = await db.run((q) =>
      q.all(q.orm.select({ queue: q.t.job.queue, status: q.t.job.status }).from(q.t.job)),
    );
    expect(jobs.toSorted((a, b) => a.queue.localeCompare(b.queue))).toEqual([
      { queue: "issue_vm.provision", status: "pending" },
      { queue: "member_vm.delete", status: "cancelled" },
      { queue: "member_vm.provision", status: "cancelled" },
      { queue: "parent.delegations", status: "cancelled" },
    ]);
    const kept = await db.run((q) =>
      q.all(q.orm.select({ id: q.t.memberVm.id }).from(q.t.memberVm)),
    );
    expect(kept).toHaveLength(2);
  } finally {
    await close();
  }
});
