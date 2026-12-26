import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  enrollRunnerSteps,
  issueVmByIdSteps,
  noteRunnerSeenSteps,
  recordRunnerHostStatusSteps,
} from "../src/db";
import {
  createFirstBootIssueVmDriver,
  createIssueVmSweep,
  recordIssueVmSteps,
} from "../src/issue-vm";
import { MINIMUM_RUNNER_VERSION } from "../src/runner-protocol";
import { workspaceId, workspaceTokenHash } from "../src/workspace";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

test("protected first boot waits for a runner check-in, then deletion needs verified absence", () =>
  checkBoot("fixed"));
test("first boot uses the quoted custom size instead of a smaller unpriced listing", () =>
  checkBoot("custom"));
test("first boot refuses an unverifiable quote before allocation", () => checkBoot("missing"));

async function checkBoot(mode: "fixed" | "custom" | "missing") {
  const { db, close } = await tempStore();
  try {
    const { queue, workspace, userId } = await workspaceWithRunners(db);
    await queue("PAS-1");
    const vmId = await db.transaction((q) =>
      recordIssueVmSteps(q, {
        workspaceId: workspace.id,
        memberUserId: userId,
        itemId: "PAS-1",
        provider: "hetzner",
        now: NOW,
      }),
    );
    await db.transaction((q) =>
      q.exec(
        q.orm
          .update(q.t.issueVm)
          .set({ operation: "create", deadlineAt: NOW + 90_000, generation: 1 })
          .where(eq(q.t.issueVm.id, vmId)),
      ),
    );
    const runnerVersion = MINIMUM_RUNNER_VERSION.join(".");
    const runnerId = workspaceId(NOW + 1);
    const calls: string[] = [];
    let phase: "stopped" | "running" | "missing" = "stopped";
    let clock = NOW;
    const chosen = { cpu: 6, memoryGb: 12, diskGb: 95, hourlyUsd: 0.125, stoppedHourlyUsd: 0 };
    const driver = createFirstBootIssueVmDriver({
      store: db,
      size:
        mode === "fixed"
          ? { vcpus: 4, memoryGb: 8, diskGb: 80 }
          : {
              billedWhile: "awake",
              pricesCheckedOn: null,
              sizes: () => [
                { cpu: 4, memoryGb: 8, diskGb: 80, hourlyUsd: null, stoppedHourlyUsd: 0 },
              ],
              smallest: () => chosen,
              price: ({ diskGb }) => (mode === "missing" || diskGb !== 95 ? null : chosen),
            },
      canCreate: () => true,
      runnerVersion,
      now: () => clock,
      bootstrap: {
        kind: "first-boot",
        plan: () => ({ image: "ubuntu-24.04", startPoweredOff: true }),
        render: (input) => input.enrollment.token,
      },
      adapter: {
        async createFirstBoot(name, spec, _operation, receipt) {
          await receipt.beforeAllocate();
          calls.push("allocate protected");
          const enroll = () =>
            db.transaction((q) =>
              enrollRunnerSteps(q, {
                tokenHash: workspaceTokenHash(spec.startupData),
                runnerId,
                name: `paws-vm-${vmId.toLowerCase()}`,
                now: clock,
                certificate: {
                  fingerprint: "fp",
                  serial: "1",
                  pem: "fixture",
                  notBefore: NOW,
                  notAfter: NOW + 100_000,
                },
              }),
            );
          await expect(enroll()).rejects.toThrow("no longer valid");
          await receipt.beforePowerOn({ name, id: "123" });
          calls.push("boot");
          phase = "running";
          await enroll();
          return { name, id: "123" };
        },
        async delete() {
          calls.push("delete requested");
          phase = "stopped";
          return "deleted";
        },
        status() {
          calls.push(`status=${phase}`);
          return Promise.resolve(phase);
        },
      },
      async wait(ms) {
        clock += ms;
        if (phase === "stopped") {
          phase = "missing";
          return;
        }
        calls.push("runner checked in");
        await db.transaction(function* (q) {
          yield* noteRunnerSeenSteps(q, runnerId, clock);
          yield* recordRunnerHostStatusSteps(q, runnerId, { runnerVersion }, clock);
        });
      },
    });
    const call = { generation: 1, signal: new AbortController().signal };
    if (mode === "missing") {
      await expect(driver.create(vmId, call)).rejects.toThrow("Cannot confirm the price");
      expect(calls).toEqual([]);
      return;
    }
    await driver.create(vmId, call);
    expect(calls).toEqual(["allocate protected", "boot", "runner checked in", "status=running"]);
    const vm = await db.run((q) => issueVmByIdSteps(q, vmId));
    expect(vm?.runnerId).toBe(runnerId);
    if (mode === "custom")
      expect(vm?.provisionedSize).toEqual({ vcpus: 6, memoryGb: 12, diskGb: 95 });
    await driver.delete(vmId, call);
    expect(calls.slice(-3)).toEqual(["delete requested", "status=stopped", "status=missing"]);
  } finally {
    await close();
  }
}

test("disabled admission after restart does not strand a failed powered-off server", async () => {
  const { db, close } = await tempStore();
  try {
    const { queue, workspace, userId } = await workspaceWithRunners(db);
    await queue("PAS-1");
    const vmId = await db.transaction((q) =>
      recordIssueVmSteps(q, {
        workspaceId: workspace.id,
        memberUserId: userId,
        itemId: "PAS-1",
        provider: "hetzner",
        now: NOW,
      }),
    );
    await db.transaction((q) =>
      q.exec(
        q.orm
          .update(q.t.issueVm)
          .set({
            operation: "create",
            providerVmId: "owned-provider-id",
            deadlineAt: NOW - 1,
            generation: 2,
            state: "unknown",
          })
          .where(eq(q.t.issueVm.id, vmId)),
      ),
    );
    const events: string[] = [];
    let exists = true;
    const driver = createFirstBootIssueVmDriver({
      store: db,
      size: { vcpus: 4, memoryGb: 8, diskGb: 80 },
      canCreate: () => false,
      runnerVersion: MINIMUM_RUNNER_VERSION.join("."),
      now: () => NOW,
      bootstrap: {
        kind: "first-boot",
        plan: () => ({ image: "ubuntu-24.04", startPoweredOff: true }),
        render() {
          throw new Error("must not render a new token");
        },
      },
      adapter: {
        createFirstBoot() {
          throw new Error("must not provision or power on");
        },
        async delete() {
          events.push("delete");
          exists = false;
          return "deleted";
        },
        status() {
          return Promise.resolve(exists ? "stopped" : "missing");
        },
      },
    });
    const sweep = createIssueVmSweep(db, { drivers: { hetzner: driver }, now: () => NOW });
    const record = () => db.run((q) => issueVmByIdSteps(q, vmId));
    const outstanding = async () => (await record())?.deletedAt === null;
    await expect(outstanding()).resolves.toBe(true);
    await sweep();
    expect((await record())?.state).toBe("deleting");
    await expect(outstanding()).resolves.toBe(true);
    await sweep();
    expect((await record())?.state).toBe("deleted");
    await expect(outstanding()).resolves.toBe(false);
    expect(events).toEqual(["delete"]);
  } finally {
    await close();
  }
});
