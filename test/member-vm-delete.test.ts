import { afterEach, describe, expect, test } from "bun:test";
import { and, count, eq, isNull } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../src/core";
import {
  consumeWorkspaceBootstrap,
  enqueueJob,
  getRunner,
  insertMemberVmSteps,
  insertRun,
  JobLoop,
  listJobs,
  putWorkspaceUser,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import {
  createMemberVmHttp,
  getMemberVm,
  MEMBER_VM_DELETE_POLL_MS,
  MEMBER_VM_DELETE_QUEUE,
  MEMBER_VM_QUEUE,
  MEMBER_VM_TAILNET_LOGOUT,
  registerMemberVmDeleteJob,
  registerRetiredMemberVmJob,
  MEMBER_VM_RETIRED,
  type MemberVm,
  type MemberVmResponse,
  type MemberVmView,
} from "../src/member-vm";
import { createFakeExeDev } from "../src/provisioning";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import {
  issueWorkspaceBootstrap,
  workspaceId,
  workspaceTokenHash,
  type WorkspacePrincipal,
} from "../src/workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const VM = "ada-lovelace-paws";
const roots: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};

type Role = WorkspacePrincipal["role"];

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "paws-member-vm-delete-"));
  roots.push(root);
  const clock = new FakeClock(Date.UTC(2026, 9, 25));
  const { db, close } = await tempStore();
  closers.push(close);
  const authorityRoot = join(root, "issuer");
  const authority = await initializeRunnerAuthority(authorityRoot);
  const ownerUserId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "vm-owner",
    name: "Workspace Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "vm-org",
    name: "vm-org",
    userId: ownerUserId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "vm-org", clock.now())),
    now: clock.now(),
  });
  const principal = (userId: string, role: Role): WorkspacePrincipal => ({
    workspaceId: workspace.id,
    userId,
    role,
    authenticatedAt: clock.now(),
    teamIds: [],
  });
  const person = async (name: string, role: Role, active = true): Promise<WorkspacePrincipal> => {
    const userId = await putWorkspaceUser(db, {
      id: workspaceId(),
      linearUserId: `vm-${name}`,
      name,
      email: `${name.toLowerCase().replaceAll(" ", ".")}@example.invalid`,
    });
    await syncWorkspaceMember(db, {
      workspaceId: workspace.id,
      userId,
      role,
      active,
      teamIds: [],
      now: clock.now(),
    });
    return principal(userId, role);
  };
  const member = await person("Ada Lovelace", "member");
  const colleague = await person("Grace Hopper", "member");
  const admin = await person("Alan Turing", "admin");
  const inactive = await person("Watcher", "member", false);
  const disconnected: string[] = [];
  const control = createRunnerControl({
    store: db,
    authority,
    disconnect: () => {},
    now: () => clock.now(),
  });
  let hosts = 0;
  const exeDev = createFakeExeDev();
  const stopped: string[] = [];
  const loop = new JobLoop(db, clock, { leaseMs: 60_000 });
  registerRetiredMemberVmJob(loop, () => clock.now());
  registerMemberVmDeleteJob(loop, {
    providers: [exeDev],
    async stopTask(itemId) {
      stopped.push(itemId);
      await seed(db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ cancelRequested: 1, state: "cancelled" })
          .where(eq(q.t.workItem.id, itemId)),
      );
    },
    disconnect: (fingerprint) => disconnected.push(fingerprint),
    now: () => clock.now(),
    pollMs: MEMBER_VM_DELETE_POLL_MS,
  });
  const http = createMemberVmHttp({
    store: db,
    now: () => clock.now(),
  });
  const call = async (who: WorkspacePrincipal, path: string, body?: unknown) => {
    const response = await http(
      new Request(`https://paws.test${path}`, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }),
      who,
    );
    if (response === null) throw new Error(`${path} was not handled`);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const remove = (who: WorkspacePrincipal, id: string, force?: boolean) =>
    call(who, "/api/runners/vm/delete", force === undefined ? { id } : { id, force });

  const set = (id: string, fields: Partial<MemberVm>) =>
    seed(db, (q) => q.orm.update(q.t.memberVm).set(fields).where(eq(q.t.memberVm.id, id)));
  const row = async (fields: Partial<MemberVm> = {}): Promise<MemberVm> => {
    const id = workspaceId();
    await db.run((q) =>
      insertMemberVmSteps(q, {
        id,
        workspaceId: workspace.id,
        userId: member.userId,
        vmName: VM,
        pool: null,
        now: clock.now(),
      }),
    );
    if (Object.keys(fields).length) await set(id, fields);
    return (await getMemberVm(db, id))!;
  };
  const mint = async (vm: MemberVm) => {
    const { token } = await control.createEnrollment(principal(member.userId, "member"), {
      name: vm.vmName,
    });
    await seed(db, (q) =>
      q.orm.insert(q.t.memberVmEnrollment).values({
        tokenHash: workspaceTokenHash(token),
        memberVmId: vm.id,
        createdAt: clock.now(),
      }),
    );
    return token;
  };
  const enroll = async (vm: MemberVm) => {
    const key = await createRunnerKey(join(root, `host-${++hosts}`));
    const { runnerId } = await control.enroll({
      token: await mint(vm),
      name: vm.vmName,
      csr: key.csr,
    });
    await seed(db, (q) =>
      q.orm
        .update(q.t.runner)
        .set({ status: "active", lastSeenAt: clock.now() })
        .where(eq(q.t.runner.id, runnerId)),
    );
    return runnerId;
  };
  const ready = async (): Promise<MemberVm> => {
    const vm = await row();
    exeDev.addVm(vm.vmName);
    await set(vm.id, {
      step: "ready",
      createRequestedAt: clock.now(),
      runnerId: await enroll(vm),
    });
    return (await getMemberVm(db, vm.id))!;
  };
  const settle = async () => {
    for (let index = 0; index < 50; index++) if ((await loop.tick()) === null) return;
    throw new Error("delete job did not settle");
  };
  const task = async (runnerId: string, identifier: string) => {
    const itemId = `item-${identifier}`;
    await seed(db, (q) =>
      q.orm.insert(q.t.workItem).values({
        id: itemId,
        delegationId: `d-${identifier}`,
        linearIssueId: `i-${identifier}`,
        linearIdentifier: identifier,
        title: "Fix the login page",
        state: "running",
        branchName: `paws/${identifier}`,
        position: 0,
        createdAt: clock.now(),
      }),
    );
    const run = await insertRun(db, { itemId, now: clock.now(), status: "active" });
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId: run.id,
        runnerId,
        workspaceId: workspace.id,
        generation: 1,
        runnerFence: 0,
        commandId: `cmd-${identifier}`,
        leaseUntil: clock.now() + 600_000,
        lastSequence: 0,
      }),
    );
    return itemId;
  };
  return {
    db,
    clock,
    control,
    principal,
    workspace,
    member,
    colleague,
    admin,
    inactive,
    exeDev,
    loop,
    stopped,
    disconnected,
    call,
    remove,
    ready,
    settle,
    task,
    row,
    mint,
    enroll,
  };
}

const vmsOf = (body: Record<string, unknown>) => (body as MemberVmResponse).vms;
const viewOf = (body: Record<string, unknown>): MemberVmView => vmsOf(body)[0]!;
const deleteStates = (vm: MemberVmView) =>
  vm.deleting!.steps.map((entry) => `${entry.step}:${entry.state}`);
const audits = async (db: Db, action: string) =>
  (await db.run((q) =>
    q.one(
      q.orm
        .select({ n: count() })
        .from(q.t.workspaceAccessAudit)
        .where(eq(q.t.workspaceAccessAudit.action, action)),
    ),
  ))!.n;
const runnerNamed = (db: Db, name: string, live = false) =>
  db.run((q) =>
    q.one(
      q.orm
        .select({ id: q.t.runner.id })
        .from(q.t.runner)
        .where(and(eq(q.t.runner.name, name), live ? isNull(q.t.runner.revokedAt) : undefined)),
    ),
  );
const enrollmentsOf = (db: Db, memberVmId: string) =>
  db.run((q) =>
    q.all(
      q.orm
        .select()
        .from(q.t.memberVmEnrollment)
        .where(eq(q.t.memberVmEnrollment.memberVmId, memberVmId)),
    ),
  );
const untrackEnrollments = (db: Db, memberVmId: string) =>
  seed(
    db,
    (q) =>
      q.orm.delete(q.t.memberVmEnrollment).where(eq(q.t.memberVmEnrollment.memberVmId, memberVmId)),
    (q) =>
      q.orm
        .update(q.t.memberVm)
        .set({ enrollmentsTracked: 0 })
        .where(eq(q.t.memberVm.id, memberVmId)),
  );
const setDeleteStep = (db: Db, id: string, deleteStep: string) =>
  seed(db, (q) => q.orm.update(q.t.memberVm).set({ deleteStep }).where(eq(q.t.memberVm.id, id)));
const openJobs = async (db: Db, queue: string) =>
  (await listJobs(db)).filter(
    (job) => job.queue === queue && (job.status === "pending" || job.status === "running"),
  );

describe("Delete VM", () => {
  test("drains, leaves the tailnet, revokes, destroys and clears, in that order", async () => {
    const f = await fixture();
    const vm = await f.ready();
    const runnerId = vm.runnerId!;
    f.exeDev.calls.length = 0;

    const started = await f.remove(f.admin, vm.id);
    expect(started.status).toBe(200);
    expect(deleteStates(viewOf(started.body))).toEqual([
      "drain:running",
      "tailnet:pending",
      "revoke:pending",
      "destroy:pending",
      "clear:pending",
    ]);

    await f.loop.tick();
    expect((await getMemberVm(f.db, vm.id))!.deleteStep).toBe("tailnet");
    expect((await getRunner(f.db, runnerId))!.status).toBe("draining");
    expect(f.exeDev.calls).toEqual([]);

    await f.loop.tick();
    expect((await getMemberVm(f.db, vm.id))!.deleteStep).toBe("revoke");
    expect(f.exeDev.calls).toEqual([
      { operation: "execVm", vm: vm.vmName, command: MEMBER_VM_TAILNET_LOGOUT, timeoutMs: 60_000 },
    ]);
    expect((await getRunner(f.db, runnerId))!.status).toBe("draining");

    await f.loop.tick();
    expect((await getMemberVm(f.db, vm.id))!.deleteStep).toBe("destroy");
    expect((await getRunner(f.db, runnerId))!.status).toBe("revoked");
    expect(f.disconnected.length).toBeGreaterThan(0);
    expect(f.exeDev.vms.has(vm.vmName)).toBe(true);

    const midway = viewOf((await f.call(f.member, "/api/runners/vm")).body);
    expect(deleteStates(midway)).toEqual([
      "drain:done",
      "tailnet:done",
      "revoke:done",
      "destroy:running",
      "clear:pending",
    ]);
    expect(midway.runnerId).toBe(runnerId);

    await f.loop.tick();
    expect((await getMemberVm(f.db, vm.id))!.deleteStep).toBe("clear");
    expect(f.exeDev.calls.at(-1)).toEqual({ operation: "deleteVm", vm: vm.vmName });
    expect(f.exeDev.vms.has(vm.vmName)).toBe(false);

    await f.settle();
    expect(await getMemberVm(f.db, vm.id)).toBeNull();
    expect(f.exeDev.calls.map((entry) => entry.operation)).toEqual(["execVm", "deleteVm"]);
    expect(await audits(f.db, "member_vm.deleted")).toBe(1);
    expect(await f.call(f.member, "/api/runners/vm")).toEqual({
      status: 200,
      body: { vms: [] },
    });
  });

  test("its owner still sees the VM an admin deletes", async () => {
    const f = await fixture();
    const vm = await f.ready();
    expect(viewOf((await f.call(f.member, "/api/runners/vm")).body).id).toBe(vm.id);
    expect((await f.remove(f.admin, vm.id)).status).toBe(200);
    await f.settle();
    expect(await getMemberVm(f.db, vm.id)).toBeNull();
    expect(f.exeDev.vms.has(vm.vmName)).toBe(false);
  });

  test("a running task blocks the delete and is named, until the delete is forced", async () => {
    const f = await fixture();
    const vm = await f.ready();
    const itemId = await f.task(vm.runnerId!, "PAS-901");

    await f.remove(f.admin, vm.id);
    await f.settle();
    const blocked = viewOf((await f.call(f.member, "/api/runners/vm")).body);
    expect(blocked.deleting!.step).toBe("drain");
    expect(blocked.deleting!.failure).toContain("PAS-901 is running on ada-lovelace-paws");
    expect(blocked.deleting!.blocked).toEqual([
      { itemId, identifier: "PAS-901", title: "Fix the login page" },
    ]);
    expect(deleteStates(blocked)[0]).toBe("drain:failed");
    expect((await getRunner(f.db, vm.runnerId!))!.status).toBe("draining");
    expect(f.stopped).toEqual([]);
    expect(f.exeDev.vms.has(vm.vmName)).toBe(true);

    await f.remove(f.admin, vm.id);
    await f.settle();
    expect((await getMemberVm(f.db, vm.id))!.deleteFailure).toContain("PAS-901");
    expect(f.stopped).toEqual([]);

    const forced = await f.remove(f.admin, vm.id, true);
    expect(viewOf(forced.body).deleting!.force).toBe(true);
    expect(viewOf(forced.body).deleting!.failure).toBeNull();
    await f.settle();
    expect(f.stopped).toEqual([itemId]);
    expect(await audits(f.db, "member_vm.delete.stop_task")).toBe(1);
    expect(await getMemberVm(f.db, vm.id)).toBeNull();
    expect((await getRunner(f.db, vm.runnerId!))!.status).toBe("revoked");
    expect(f.exeDev.vms.has(vm.vmName)).toBe(false);
  });

  test("a task whose stop was asked for still blocks while it runs on the VM", async () => {
    const f = await fixture();
    const vm = await f.ready();
    const itemId = await f.task(vm.runnerId!, "PAS-903");
    await seed(f.db, (q) =>
      q.orm.update(q.t.workItem).set({ cancelRequested: 1 }).where(eq(q.t.workItem.id, itemId)),
    );

    await f.remove(f.admin, vm.id);
    await f.settle();
    const blocked = (await getMemberVm(f.db, vm.id))!;
    expect(blocked.deleteStep).toBe("drain");
    expect(blocked.deleteFailure).toContain("PAS-903");
    expect(f.exeDev.vms.has(vm.vmName)).toBe(true);

    await seed(
      f.db,
      (q) =>
        q.orm
          .update(q.t.runnerWork)
          .set({ endedAt: f.clock.now() })
          .where(eq(q.t.runnerWork.commandId, "cmd-PAS-903")),
      (q) => q.orm.update(q.t.run).set({ status: "lost" }).where(eq(q.t.run.itemId, itemId)),
    );
    await f.remove(f.admin, vm.id);
    await f.settle();
    expect(await getMemberVm(f.db, vm.id)).toBeNull();
    expect(f.stopped).toEqual([]);
  });

  test("a forced delete asks Stop once and goes on while the stopped task winds down", async () => {
    const f = await fixture();
    const vm = await f.ready();
    const itemId = await f.task(vm.runnerId!, "PAS-904");
    await f.remove(f.admin, vm.id, true);
    await f.loop.tick();
    expect(f.stopped).toEqual([itemId]);
    expect((await getMemberVm(f.db, vm.id))!.deleteStep).toBe("tailnet");
    await setDeleteStep(f.db, vm.id, "drain");
    await enqueueJob(f.db, {
      queue: MEMBER_VM_DELETE_QUEUE,
      payload: { memberVmId: vm.id },
      now: f.clock.now(),
    });
    await f.settle();
    expect(f.stopped).toEqual([itemId]);
    expect(await getMemberVm(f.db, vm.id)).toBeNull();
  });

  test("a VM exe.dev no longer has counts as destroyed", async () => {
    const f = await fixture();
    const vm = await f.ready();
    f.exeDev.vms.delete(vm.vmName);
    await f.remove(f.admin, vm.id);
    await f.settle();
    expect(await getMemberVm(f.db, vm.id)).toBeNull();
    expect(f.exeDev.calls.at(-1)).toEqual({ operation: "deleteVm", vm: vm.vmName });

    const g = await fixture();
    const other = await g.ready();
    g.exeDev.fail("deleteVm", "missing", { vm: other.vmName });
    await g.remove(g.admin, other.id);
    await g.settle();
    expect(await getMemberVm(g.db, other.id)).toBeNull();
  });

  test("a failed tailnet logout does not block the delete", async () => {
    const f = await fixture();
    const vm = await f.ready();
    f.exeDev.fail("execVm", "timeout", { command: MEMBER_VM_TAILNET_LOGOUT });
    await f.remove(f.admin, vm.id);
    await f.settle();
    expect(await getMemberVm(f.db, vm.id)).toBeNull();
  });

  test("a failed destroy is shown and Retry resumes at that step", async () => {
    const f = await fixture();
    const vm = await f.ready();
    f.exeDev.fail("deleteVm", "rate_limited");
    await f.remove(f.admin, vm.id);
    await f.settle();
    const failed = viewOf((await f.call(f.member, "/api/runners/vm")).body);
    expect(failed.deleting!.step).toBe("destroy");
    expect(failed.deleting!.failure).toContain("rate_limited");
    expect(deleteStates(failed)).toEqual([
      "drain:done",
      "tailnet:done",
      "revoke:done",
      "destroy:failed",
      "clear:pending",
    ]);
    const logouts = f.exeDev.calls.filter((entry) => entry.operation === "execVm").length;

    await f.remove(f.admin, vm.id);
    await f.settle();
    expect(await getMemberVm(f.db, vm.id)).toBeNull();
    expect(f.exeDev.calls.filter((entry) => entry.operation === "execVm")).toHaveLength(logouts);
    expect(await audits(f.db, "runner.revoked")).toBe(1);
  });

  test("only the VM's owner or a workspace admin may delete it", async () => {
    const f = await fixture();
    const vm = await f.ready();
    for (const who of [f.colleague, f.inactive]) {
      const refused = await f.remove(who, vm.id);
      expect(refused.status).toBe(403);
    }
    expect((await getMemberVm(f.db, vm.id))!.deleteStep).toBeNull();
    expect(await openJobs(f.db, MEMBER_VM_DELETE_QUEUE)).toHaveLength(0);
    expect((await f.remove(f.admin, "01NOSUCHVM0000000000000000")).status).toBe(404);
    expect((await f.call(f.admin, "/api/runners/vm/delete", { id: 7 })).status).toBe(400);

    const listed = (body: Record<string, unknown>) => vmsOf(body).map((entry) => entry.id);
    expect(listed((await f.call(f.admin, "/api/runners/vm")).body)).toEqual([vm.id]);
    expect(listed((await f.call(f.colleague, "/api/runners/vm")).body)).toEqual([]);
    expect(listed((await f.call(f.member, "/api/runners/vm")).body)).toEqual([vm.id]);

    expect((await f.remove(f.admin, vm.id)).status).toBe(200);
    await f.settle();
    expect(await getMemberVm(f.db, vm.id)).toBeNull();
  });

  test("re-running any step after it finished changes nothing more", async () => {
    const f = await fixture();
    const vm = await f.ready();
    await f.remove(f.admin, vm.id);
    await f.remove(f.admin, vm.id);
    expect(await openJobs(f.db, MEMBER_VM_DELETE_QUEUE)).toHaveLength(1);

    const steps = ["drain", "tailnet", "revoke", "destroy"] as const;
    for (const [index, step] of steps.entries()) {
      await f.loop.tick();
      const next = index === steps.length - 1 ? "clear" : steps[index + 1]!;
      expect((await getMemberVm(f.db, vm.id))!.deleteStep).toBe(next);
      await setDeleteStep(f.db, vm.id, step);
      await enqueueJob(f.db, {
        queue: MEMBER_VM_DELETE_QUEUE,
        payload: { memberVmId: vm.id },
        now: f.clock.now(),
      });
      await f.loop.tick();
      const row = (await getMemberVm(f.db, vm.id))!;
      expect(row.deleteFailure).toBeNull();
      expect(row.deleteStep).toBe(next);
    }
    expect(await audits(f.db, "runner.draining")).toBe(1);
    expect(await audits(f.db, "runner.revoked")).toBe(1);
    expect(f.exeDev.calls.filter((entry) => entry.operation === "deleteVm")).toHaveLength(2);

    await f.settle();
    expect(await getMemberVm(f.db, vm.id)).toBeNull();
    await enqueueJob(f.db, {
      queue: MEMBER_VM_DELETE_QUEUE,
      payload: { memberVmId: vm.id },
      now: f.clock.now(),
    });
    const before = f.exeDev.calls.length;
    await f.settle();
    expect(f.exeDev.calls).toHaveLength(before);
    expect(await audits(f.db, "member_vm.deleted")).toBe(1);
  });
});

test("a setup that was waiting during the update ends, and an admin sees and deletes the VM", async () => {
  const f = await fixture();
  f.exeDev.addVm(VM);
  const row = await f.row();
  const requeue = () =>
    enqueueJob(f.db, {
      queue: MEMBER_VM_QUEUE,
      payload: { memberVmId: row.id },
      now: f.clock.now(),
    });
  await requeue();
  await f.settle();
  expect((await getMemberVm(f.db, row.id))!.failure).toBe(MEMBER_VM_RETIRED);
  expect(await openJobs(f.db, MEMBER_VM_QUEUE)).toHaveLength(0);
  expect(f.exeDev.calls).toEqual([]);

  expect(
    vmsOf((await f.call(f.admin, "/api/runners/vm")).body).map((entry) => [
      entry.id,
      entry.ownerName,
      entry.failure,
    ]),
  ).toEqual([[row.id, "Ada Lovelace", MEMBER_VM_RETIRED]]);
  expect((await f.remove(f.admin, row.id)).status).toBe(200);
  await requeue();
  await f.settle();
  expect(await getMemberVm(f.db, row.id)).toBeNull();
  expect(f.exeDev.calls).toEqual([]);
  expect(f.exeDev.vms.has(VM)).toBe(true);
});

test("a leftover setup job changes nothing on a ready VM", async () => {
  const f = await fixture();
  const vm = await f.ready();
  await enqueueJob(f.db, {
    queue: MEMBER_VM_QUEUE,
    payload: { memberVmId: vm.id },
    now: f.clock.now(),
  });
  await f.settle();
  expect(await getMemberVm(f.db, vm.id)).toEqual(vm);
});

test("creating, retrying and moving VMs are gone, and a member's delete is refused with an audit row", async () => {
  const f = await fixture();
  const vm = await f.ready();
  for (const path of ["/api/runners/vm/retry", "/api/runners/vm/pool", "/api/runners/vm/pools"])
    await expect(f.call(f.admin, path, { id: vm.id })).rejects.toThrow("was not handled");
  expect((await f.call(f.admin, "/api/runners/vm", {})).status).toBe(405);
  expect((await f.call(f.inactive, "/api/runners/vm")).status).toBe(403);
  expect(await f.remove(f.member, vm.id)).toEqual({
    status: 403,
    body: { error: "Ask a workspace admin to delete this VM." },
  });
  expect(await audits(f.db, "member_vm.refused")).toBe(1);
  expect((await getMemberVm(f.db, vm.id))!.deleteStep).toBeNull();
});

test("the provider's VM id is for admins only", async () => {
  const f = await fixture();
  await f.row({
    provider: "absent" as MemberVm["provider"],
    providerVmId: "server-123",
    failure: "No driver",
  });
  const seen = async (who: WorkspacePrincipal) =>
    viewOf((await f.call(who, "/api/runners/vm")).body);
  expect(await seen(f.member)).not.toHaveProperty("providerVmId");
  expect(await seen(f.admin)).toMatchObject({ installed: false, providerVmId: "server-123" });
});

describe("Delete VM that was still being set up", () => {
  test("waits while an older Paws process still runs the setup, then destroys the VM", async () => {
    const f = await fixture();
    const row = await f.row({ createRequestedAt: 1, step: "install" });
    f.exeDev.addVm(VM);
    await enqueueJob(f.db, {
      queue: MEMBER_VM_QUEUE,
      payload: { memberVmId: row.id },
      now: f.clock.now(),
    });
    await seed(f.db, (q) =>
      q.orm
        .update(q.t.job)
        .set({ status: "running", lockedBy: "old", lockedUntil: f.clock.now() + 90_000 })
        .where(eq(q.t.job.queue, MEMBER_VM_QUEUE)),
    );
    await f.remove(f.admin, row.id);
    await f.settle();
    expect((await getMemberVm(f.db, row.id))!.deleteStep).toBe("drain");
    expect(f.exeDev.vms.has(VM)).toBe(true);

    f.clock.advance(91_000);
    await f.settle();
    expect(await getMemberVm(f.db, row.id)).toBeNull();
    expect(f.exeDev.vms.has(VM)).toBe(false);
    expect(await openJobs(f.db, MEMBER_VM_QUEUE)).toHaveLength(0);
  });

  test("drains, blocks on and revokes a runner the VM enrolled that the row never recorded", async () => {
    const f = await fixture();
    const row = await f.row({ createRequestedAt: 1, step: "enroll", failure: "stopped" });
    f.exeDev.addVm(VM);
    const orphan = { id: await f.enroll(row) };
    const itemId = await f.task(orphan.id, "PAS-902");

    const manual = await f.control.createEnrollment(f.principal(f.member.userId, "member"), {
      name: "ada-lovelace-paws",
    });
    const laptop = await f.control.enroll({
      token: manual.token,
      name: "ada-lovelace-paws",
      csr: (await createRunnerKey(temp("paws-same-name-host-"))).csr,
    });

    await f.remove(f.admin, row.id);
    await f.settle();
    const blocked = viewOf((await f.call(f.member, "/api/runners/vm")).body);
    expect(blocked.deleting!.step).toBe("drain");
    expect(blocked.deleting!.blocked.map((task) => task.identifier)).toEqual(["PAS-902"]);
    expect((await getRunner(f.db, orphan.id))!.status).toBe("draining");
    expect(f.stopped).toEqual([]);

    await f.remove(f.admin, row.id, true);
    await f.settle();
    expect(f.stopped).toEqual([itemId]);
    expect(await getMemberVm(f.db, row.id)).toBeNull();
    expect((await getRunner(f.db, orphan.id))!.status).toBe("revoked");
    expect((await getRunner(f.db, laptop.runnerId))!.status).toBe("paused");
    expect(await enrollmentsOf(f.db, row.id)).toEqual([]);
  });

  test("a token the VM still holds cannot enroll a runner once the delete has run", async () => {
    const f = await fixture();
    const row = await f.row({ createRequestedAt: 1, step: "enroll", failure: "stopped" });
    f.exeDev.addVm(VM);
    const token = await f.mint(row);

    await f.remove(f.admin, row.id);
    for (
      let index = 0;
      index < 20 && (await getMemberVm(f.db, row.id))!.deleteStep !== "destroy";
      index++
    )
      await f.loop.tick();
    expect((await getMemberVm(f.db, row.id))!.deleteStep).toBe("destroy");

    const key = await createRunnerKey(temp("paws-late-host-"));
    await expect(
      f.control.enroll({ token, name: "ada-lovelace-paws", csr: key.csr }),
    ).rejects.toThrow();
    await f.settle();
    expect(await getMemberVm(f.db, row.id)).toBeNull();
    expect(await runnerNamed(f.db, "ada-lovelace-paws", true)).toBeUndefined();
  });

  test("a VM made before tokens were recorded stops while an unrecorded runner of its name lives", async () => {
    const f = await fixture();
    const row = await f.row({ createRequestedAt: 1, step: "enroll", failure: "stopped" });
    f.exeDev.addVm(VM);
    const orphan = { id: await f.enroll(row) };
    await untrackEnrollments(f.db, row.id);

    await f.remove(f.admin, row.id);
    await f.settle();
    const stopped = (await getMemberVm(f.db, row.id))!;
    expect(stopped.deleteStep).toBe("drain");
    expect(stopped.deleteFailure).toContain(orphan.id);
    expect((await getRunner(f.db, orphan.id))!.status).toBe("active");
    expect(f.exeDev.vms.has("ada-lovelace-paws")).toBe(true);

    await f.control.setStatus(f.admin, orphan.id, "revoked");
    await f.remove(f.admin, row.id);
    await f.settle();
    expect(await getMemberVm(f.db, row.id)).toBeNull();
    expect(f.exeDev.vms.has("ada-lovelace-paws")).toBe(false);
  });

  test("a VM made before tokens were recorded waits out a valid token for its name", async () => {
    const f = await fixture();
    const vm = await f.ready();
    await untrackEnrollments(f.db, vm.id);
    await f.control.createEnrollment(f.principal(f.member.userId, "member"), { name: vm.vmName });

    await f.remove(f.admin, vm.id);
    await f.settle();
    expect((await getMemberVm(f.db, vm.id))!.deleteFailure).toContain("Retry after it expires");
    expect((await getRunner(f.db, vm.runnerId!))!.status).toBe("draining");

    f.clock.advance(11 * 60_000);
    await f.remove(f.admin, vm.id);
    await f.settle();
    expect(await getMemberVm(f.db, vm.id)).toBeNull();
    expect((await getRunner(f.db, vm.runnerId!))!.status).toBe("revoked");
  });

  test("a create cut off by a restart never removes a VM Paws cannot prove it made", async () => {
    const f = await fixture();
    f.exeDev.addVm("ada-lovelace-paws");
    const row = await f.row({ createRequestedAt: f.clock.now() });

    await f.remove(f.admin, row.id);
    await f.settle();
    const failed = (await getMemberVm(f.db, row.id))!;
    expect(failed.deleteStep).toBe("destroy");
    expect(failed.deleteFailure).toContain("Paws left it in place");
    expect(f.exeDev.vms.has("ada-lovelace-paws")).toBe(true);
    expect(f.exeDev.calls.map((call) => call.operation)).toEqual(["getVm"]);

    f.exeDev.vms.delete("ada-lovelace-paws");
    await f.remove(f.admin, row.id);
    await f.settle();
    expect(await getMemberVm(f.db, row.id)).toBeNull();
    expect(f.exeDev.calls.map((call) => call.operation)).toEqual(["getVm", "getVm"]);
  });
});
