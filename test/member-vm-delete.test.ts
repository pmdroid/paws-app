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
  insertRun,
  JobLoop,
  listJobs,
  putWorkspaceUser,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import {
  createMemberVmHttp,
  findMemberVm,
  getMemberVm,
  MEMBER_VM_DELETE_POLL_MS,
  MEMBER_VM_DELETE_QUEUE,
  MEMBER_VM_POLL_MS,
  MEMBER_VM_QUEUE,
  MEMBER_VM_TAILNET_LOGOUT,
  registerMemberVmDeleteJob,
  registerMemberVmJob,
  startMemberVm,
  usableVmProvider,
  type MemberVm,
  type MemberVmResponse,
  type MemberVmView,
} from "../src/member-vm";
import {
  createFakeBootstrap,
  createFakeExeDev,
  type ExeDev,
  type VmProviderId,
} from "../src/provisioning";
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
import { waitFor } from "./wait-for";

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

type Fixture = Awaited<ReturnType<typeof fixture>>;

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
  const hold: {
    create: Promise<void> | null;
    createCalls: number;
    enroll: Promise<void> | null;
    enrollDies: boolean;
    stalled: string | null;
    enrollStalls: boolean;
  } = {
    create: null,
    createCalls: 0,
    enroll: null,
    enrollDies: false,
    stalled: null,
    enrollStalls: false,
  };
  const provisioningExeDev: ExeDev = {
    ...exeDev,
    async createVm(name) {
      hold.createCalls += 1;
      await hold.create;
      return exeDev.createVm(name);
    },
  };
  const bootstrap = createFakeBootstrap({
    installPolls: 1,
    async enroll(vm, token) {
      if (hold.enrollStalls) {
        hold.stalled = token;
        throw new Error("Paws stopped before the VM enrolled.");
      }
      hosts += 1;
      const key = await createRunnerKey(join(root, `host-${hosts}`));
      const identity = await control.enroll({ token, name: vm, csr: key.csr });
      await hold.enroll;
      if (hold.enrollDies) throw new Error("Paws stopped before it recorded the runner.");
      return { runnerId: identity.runnerId, workspaceId: identity.workspaceId };
    },
  });
  const stopped: string[] = [];
  const loop = new JobLoop(db, clock, { leaseMs: 60_000 });
  registerMemberVmJob(loop, {
    provider: provisioningExeDev,
    bootstrap,
    mintEnrollment: (ref, request) =>
      control.createEnrollment(principal(ref.userId, "member"), request),
    now: () => clock.now(),
  });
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
  let off: VmProviderId[] = [];
  const http = createMemberVmHttp({
    store: db,
    available: () => true,
    provider: () => "exe-dev",
    creationProvider: async () =>
      off.includes("exe-dev") ? null : { id: "exe-dev", label: "exe.dev" },
    usable: (id) =>
      usableVmProvider(id, { store: db, keySaved: () => true, offProviders: () => off }),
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

  const ready = async (): Promise<MemberVm> => {
    await startMemberVm(db, { ...member, now: clock.now() });
    for (let index = 0; index < 500; index++) {
      const row = (await findMemberVm(db, member))!;
      if (row.failure !== null) throw new Error(row.failure);
      if (row.step === "health" && row.runnerId)
        await seed(db, (q) =>
          q.orm
            .update(q.t.runner)
            .set({ lastSeenAt: clock.now() })
            .where(eq(q.t.runner.id, row.runnerId!)),
        );
      if (row.step === "ready") return row;
      if ((await loop.tick()) === null) clock.advance(MEMBER_VM_POLL_MS);
    }
    throw new Error("member VM did not turn ready");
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
    hold,
    control,
    principal,
    workspace,
    member,
    colleague,
    admin,
    inactive,
    exeDev,
    bootstrap,
    loop,
    stopped,
    disconnected,
    call,
    remove,
    ready,
    settle,
    task,
    setOff: (value: VmProviderId[]) => (off = value),
  };
}

const viewOf = (body: Record<string, unknown>) => {
  const answer = body as Extract<MemberVmResponse, { available: true }>;
  return (answer.vm ?? answer.vms[0]) as MemberVmView;
};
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
      body: { available: true, vm: null, vms: [] },
    });
  });

  test("a VM on a provider that is turned off is still read and deleted", async () => {
    const f = await fixture();
    const vm = await f.ready();
    f.setOff(["exe-dev"]);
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

    const listed = (body: Record<string, unknown>) =>
      (body as Extract<MemberVmResponse, { available: true }>).vms.map((entry) => entry.id);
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

  test("Create VM after a delete reuses the name and provisions a new runner", async () => {
    const f = await fixture();
    const vm = await f.ready();
    await f.remove(f.admin, vm.id);
    await f.settle();
    expect(await getMemberVm(f.db, vm.id)).toBeNull();

    const created = await f.call(f.admin, "/api/runners/vm", {
      memberUserId: f.member.userId,
      provider: "exe-dev",
    });
    expect(created.status).toBe(200);
    const again = viewOf((await f.call(f.member, "/api/runners/vm")).body);
    expect(again.vmName).toBe(vm.vmName);
    expect(again.id).not.toBe(vm.id);
    const recreated = await f.ready();
    expect(recreated.runnerId).not.toBe(vm.runnerId);
    expect((await getRunner(f.db, recreated.runnerId!))!.status).toBe("active");
    expect(f.exeDev.vms.has(vm.vmName)).toBe(true);
  });

  test("deleting before exe.dev was asked to create stops provisioning and touches nothing", async () => {
    const f = await fixture();
    f.exeDev.addVm("ada-lovelace-paws");
    const row = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    expect(await openJobs(f.db, MEMBER_VM_QUEUE)).toHaveLength(1);
    await f.remove(f.admin, row.id);
    expect(await openJobs(f.db, MEMBER_VM_QUEUE)).toHaveLength(0);
    await f.settle();
    expect(await getMemberVm(f.db, row.id)).toBeNull();
    expect(f.exeDev.calls).toEqual([]);
    expect(f.exeDev.vms.has("ada-lovelace-paws")).toBe(true);
  });

  test("Retry leaves a VM that is being deleted alone and Create VM makes another", async () => {
    const f = await fixture();
    const vm = await f.ready();
    await f.remove(f.admin, vm.id);
    expect((await f.call(f.admin, "/api/runners/vm/retry", { id: vm.id })).status).toBe(409);
    expect((await f.call(f.admin, "/api/runners/vm/retry", {})).status).toBe(409);
    await f.call(f.admin, "/api/runners/vm", {
      memberUserId: f.member.userId,
      provider: "exe-dev",
    });
    const answer = (await f.call(f.member, "/api/runners/vm")).body as Extract<
      MemberVmResponse,
      { available: true }
    >;
    expect(answer.vm!.vmName).toBe("ada-lovelace-paws-2");
    expect(answer.vms.find((entry) => entry.id === vm.id)!.deleting!.step).toBe("drain");
    expect(await openJobs(f.db, MEMBER_VM_QUEUE)).toHaveLength(1);
  });
});

test("an admin sees and deletes another member's VM that never got a runner", async () => {
  const f = await fixture();
  const row = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
  f.exeDev.fail("createVm", "rate_limited");
  await f.settle();
  expect((await getMemberVm(f.db, row.id))!.failure).toContain("rate_limited");
  expect((await getMemberVm(f.db, row.id))!.runnerId).toBeNull();

  const seen = (await f.call(f.admin, "/api/runners/vm")).body as Extract<
    MemberVmResponse,
    { available: true }
  >;
  expect(seen.vm).toBeNull();
  expect(seen.vms.map((entry) => [entry.id, entry.ownerName, entry.runnerId])).toEqual([
    [row.id, "Ada Lovelace", null],
  ]);
  expect((await f.remove(f.admin, row.id)).status).toBe(200);
  await f.settle();
  expect(await getMemberVm(f.db, row.id)).toBeNull();
});

describe("Delete VM while a provisioning step is still running", () => {
  const gate = () => {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
  };
  const pump = async (f: Fixture, limit = 20) => {
    for (let index = 0; index < limit; index++)
      if ((await f.loop.tick()) === null) f.clock.advance(MEMBER_VM_DELETE_POLL_MS);
  };

  test("waits for an outstanding create and leaves a VM exe.dev refused as taken", async () => {
    const f = await fixture();
    f.exeDev.addVm("ada-lovelace-paws");
    const row = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const held = gate();
    f.hold.create = held.promise;
    const creating = f.loop.tick();
    await waitFor(() => f.hold.createCalls > 0, { what: "the VM create request" });
    expect((await getMemberVm(f.db, row.id))!.createRequestedAt).not.toBeNull();

    expect((await f.remove(f.admin, row.id)).status).toBe(200);
    await pump(f, 3);
    expect((await getMemberVm(f.db, row.id))!.deleteStep).toBe("drain");
    expect(f.exeDev.calls.filter((call) => call.operation !== "createVm")).toEqual([]);

    held.open();
    await creating;
    expect((await getMemberVm(f.db, row.id))!.createRequestedAt).toBeNull();
    await pump(f);
    expect(await getMemberVm(f.db, row.id)).toBeNull();
    expect(f.exeDev.calls.map((call) => call.operation)).toEqual(["createVm"]);
    expect(f.exeDev.vms.has("ada-lovelace-paws")).toBe(true);
  });

  test("waits for an outstanding create that succeeds, then destroys the VM", async () => {
    const f = await fixture();
    const row = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const held = gate();
    f.hold.create = held.promise;
    const creating = f.loop.tick();
    await waitFor(() => f.hold.createCalls > 0, { what: "the VM create request" });
    await f.remove(f.admin, row.id);
    await pump(f, 3);
    expect((await getMemberVm(f.db, row.id))!.deleteStep).toBe("drain");
    held.open();
    await creating;
    await pump(f);
    expect(await getMemberVm(f.db, row.id)).toBeNull();
    expect(f.exeDev.vms.has("ada-lovelace-paws")).toBe(false);
    expect(f.exeDev.calls.at(-1)).toEqual({ operation: "deleteVm", vm: "ada-lovelace-paws" });
    expect(await openJobs(f.db, MEMBER_VM_QUEUE)).toHaveLength(0);
  });

  test("revokes a runner whose enrollment finishes after the delete was confirmed", async () => {
    const f = await fixture();
    const row = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    for (
      let index = 0;
      index < 100 && (await getMemberVm(f.db, row.id))!.step !== "enroll";
      index++
    )
      if ((await f.loop.tick()) === null) f.clock.advance(MEMBER_VM_POLL_MS);
    expect((await getMemberVm(f.db, row.id))!.step).toBe("enroll");
    const held = gate();
    f.hold.enroll = held.promise;
    const enrolling = f.loop.tick();
    await waitFor(async () => !!(await runnerNamed(f.db, "ada-lovelace-paws")), {
      what: "the runner enrollment",
    });
    const runner = (await runnerNamed(f.db, "ada-lovelace-paws"))!;
    expect((await getMemberVm(f.db, row.id))!.runnerId).toBeNull();

    await f.remove(f.admin, row.id);
    expect((await getMemberVm(f.db, row.id))!.deleteRunnerId).toBeNull();
    await pump(f, 3);
    expect((await getMemberVm(f.db, row.id))!.deleteStep).toBe("drain");

    held.open();
    await enrolling;
    await pump(f);
    expect(await getMemberVm(f.db, row.id)).toBeNull();
    expect((await getRunner(f.db, runner.id))!.status).toBe("revoked");
    const live = (await f.db.run((q) =>
      q.one(
        q.orm
          .select({ n: count() })
          .from(q.t.runnerCertificate)
          .where(
            and(
              eq(q.t.runnerCertificate.runnerId, runner.id),
              isNull(q.t.runnerCertificate.revokedAt),
            ),
          ),
      ),
    ))!.n;
    expect(live).toBe(0);
  });

  test("drains, blocks on and revokes a runner the VM enrolled that the row never recorded", async () => {
    const f = await fixture();
    const row = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    f.hold.enrollDies = true;
    for (let index = 0; index < 100 && (await getMemberVm(f.db, row.id))!.failure === null; index++)
      if ((await f.loop.tick()) === null) f.clock.advance(MEMBER_VM_POLL_MS);
    const stuck = (await getMemberVm(f.db, row.id))!;
    expect(stuck.step).toBe("enroll");
    expect(stuck.runnerId).toBeNull();
    const orphan = (await runnerNamed(f.db, "ada-lovelace-paws", true))!;
    expect((await getRunner(f.db, orphan.id))!.status).toBe("active");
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
    const row = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    f.hold.enrollStalls = true;
    for (let index = 0; index < 100 && (await getMemberVm(f.db, row.id))!.failure === null; index++)
      if ((await f.loop.tick()) === null) f.clock.advance(MEMBER_VM_POLL_MS);
    const token = f.hold.stalled!;
    expect(token).toBeTruthy();
    expect((await getMemberVm(f.db, row.id))!.step).toBe("enroll");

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
    const row = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    f.hold.enrollDies = true;
    for (let index = 0; index < 100 && (await getMemberVm(f.db, row.id))!.failure === null; index++)
      if ((await f.loop.tick()) === null) f.clock.advance(MEMBER_VM_POLL_MS);
    const orphan = (await runnerNamed(f.db, "ada-lovelace-paws", true))!;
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
    const row = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    await seed(
      f.db,
      (q) =>
        q.orm
          .update(q.t.memberVm)
          .set({ createRequestedAt: f.clock.now() })
          .where(eq(q.t.memberVm.id, row.id)),
      (q) =>
        q.orm
          .update(q.t.job)
          .set({ status: "cancelled" })
          .where(eq(q.t.job.queue, MEMBER_VM_QUEUE)),
    );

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
