import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { loadSettings, memberVmProvider, useSettingsStore } from "../src/config";
import { FakeClock } from "../src/core";
import {
  consumeWorkspaceBootstrap,
  getRunner,
  JobLoop,
  listJobs,
  putWorkspaceUser,
  recordMemberVmEnrollmentSteps,
  syncWorkspaceMember,
  vmProviderCheckSteps,
  type Db,
} from "../src/db";
import {
  createMemberVmProvisioning,
  findMemberVm,
  getMemberVm,
  MEMBER_VM_CLOSE_INBOUND_QUEUE,
  MEMBER_VM_POLL_MS,
  memberVmView,
  MEMBER_VM_QUEUE,
  registerMemberVmJob,
  retryMemberVm,
  startMemberVm,
  type MemberVm,
} from "../src/member-vm";
import {
  BootstrapError,
  createExeDev,
  createFakeBoat,
  createFakeBootstrap,
  createFakeExeDev,
  type ExeDev,
  type FakeBootstrap,
  type FakeExeDev,
  type JoinTailnetResult,
  ProvisioningError,
  type VmState,
} from "../src/provisioning";
import { RUNNER_FAILURE } from "../src/runner-cli";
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
import { sectionSettings, seedSettings } from "./saved-settings";
import { waitFor } from "./wait-for";

const EXE_DEV_TOKEN = "fake_exe_dev_token_for_tests_ABCDEFGHIJKLMNOP";
const LEASE_MS = 60_000;
const MIGRATION = join(import.meta.dir, "../src/db/drizzle-pg/0134_close_ready_boat_inbound.sql");

const roots: string[] = [];
const stores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of stores.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(
  input: { exeDev?: ExeDev; installPolls?: number; tailnet?: JoinTailnetResult } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "paws-member-vm-"));
  roots.push(root);
  const clock = new FakeClock(Date.UTC(2026, 9, 25));
  const { db, close } = await tempStore();
  stores.push(close);
  const authorityRoot = join(root, "issuer");
  const authority = await initializeRunnerAuthority(authorityRoot);
  const ownerUserId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "vm-owner",
    name: "Workspace Owner",
    email: "owner@example.invalid",
  });
  const issued = await issueWorkspaceBootstrap(db, "vm-org", clock.now());
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "vm-org",
    name: "vm-org",
    userId: ownerUserId,
    tokenHash: workspaceTokenHash(issued),
    now: clock.now(),
  });
  const principal = (userId: string, role: WorkspacePrincipal["role"]): WorkspacePrincipal => ({
    workspaceId: workspace.id,
    userId,
    role,
    authenticatedAt: clock.now(),
    teamIds: [],
  });
  const person = async (name: string, email: string, active = true) => {
    const userId = await putWorkspaceUser(db, {
      id: workspaceId(),
      linearUserId: `vm-${email}`,
      name,
      email,
    });
    await syncWorkspaceMember(db, {
      workspaceId: workspace.id,
      userId,
      role: "member",
      active,
      teamIds: [],
      now: clock.now(),
    });
    return principal(userId, "member");
  };
  const member = await person("Ada Lovelace", "ada@example.invalid");
  const admin = principal(ownerUserId, "admin");
  const control = createRunnerControl({
    store: db,
    authority,
    disconnect: () => {},
    now: () => clock.now(),
  });
  let hosts = 0;
  const exeDev = createFakeExeDev();
  const bootstrap = createFakeBootstrap({
    installPolls: input.installPolls ?? 2,
    ...(input.tailnet === undefined ? {} : { tailnet: input.tailnet }),
    async enroll(vm, token) {
      hosts += 1;
      const key = await createRunnerKey(join(root, `host-${hosts}`));
      const identity = await control.enroll({ token, name: vm, csr: key.csr });
      return { runnerId: identity.runnerId, workspaceId: identity.workspaceId };
    },
  });
  const jobs = (exe: ExeDev = input.exeDev ?? exeDev, boot: FakeBootstrap = bootstrap) => {
    const loop = new JobLoop(db, clock, { leaseMs: LEASE_MS });
    registerMemberVmJob(loop, {
      provider: exe,
      bootstrap: boot,
      mintEnrollment: (ref, request) =>
        control.createEnrollment(principal(ref.userId, "member"), request),
      secrets: () => [EXE_DEV_TOKEN],
      now: () => clock.now(),
    });
    return loop;
  };
  return { root, db, clock, workspace, member, admin, control, exeDev, bootstrap, person, jobs };
}

async function drive(f: Fixture, loop: JobLoop, until: (row: MemberVm) => boolean, limit = 2_000) {
  for (let index = 0; index < limit; index++) {
    const row = (await findMemberVm(f.db, f.member))!;
    if (until(row)) return row;
    const job = await loop.tick();
    if (job === null) f.clock.advance(MEMBER_VM_POLL_MS);
  }
  throw new Error(
    `member VM did not settle: ${JSON.stringify(await findMemberVm(f.db, f.member))}`,
  );
}

const settled = (row: MemberVm) => row.step === "ready" || row.failure !== null;

async function openJobs(db: Db) {
  return (await listJobs(db)).filter(
    (job) =>
      job.queue === MEMBER_VM_QUEUE && (job.status === "pending" || job.status === "running"),
  );
}

function heartbeat(db: Db, runnerId: string, at: number) {
  return seed(db, (q) =>
    q.orm.update(q.t.runner).set({ lastSeenAt: at }).where(eq(q.t.runner.id, runnerId)),
  );
}

describe("member VM", () => {
  test("each startMemberVm inserts a new row at create and enqueues its job", async () => {
    const f = await fixture();
    const first = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    expect(first.step).toBe("create");
    expect(first.vmName).toBe("ada-lovelace-paws");
    const again = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    expect(again.id).not.toBe(first.id);
    expect(again.vmName).toBe("ada-lovelace-paws-2");
    expect(await openJobs(f.db)).toHaveLength(2);
    const inactive = await f.person("Watcher", "watch@example.invalid", false);
    await expect(startMemberVm(f.db, inactive)).rejects.toThrow(/Active workspace membership/);
    const namesake = await f.person("Ada Lovelace", "ada2@example.invalid");
    expect((await startMemberVm(f.db, namesake)).vmName).toBe("ada-lovelace-paws-3");
  });

  test("the whole chain creates, installs, enrolls and turns ready on the first heartbeat", async () => {
    const f = await fixture();
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const loop = f.jobs();
    const health = await drive(f, loop, (row) => row.step === "health" || row.failure !== null);
    expect(health.failure).toBeNull();
    expect(health.runnerId).not.toBeNull();
    const runner = (await getRunner(f.db, health.runnerId!))!;
    expect(runner.ownerUserId).toBe(f.member.userId);
    expect(runner.workspaceId).toBe(f.workspace.id);
    expect(runner.name).toBe("ada-lovelace-paws");
    expect(runner.status).toBe("active");
    expect(f.bootstrap.calls.map((call) => call.step)).toEqual([
      "startInstall",
      "installStatus",
      "installStatus",
      "installStatus",
      "joinTailnet",
      "enroll",
      "startRunner",
    ]);
    expect(f.exeDev.calls.filter((call) => call.operation === "createVm")).toEqual([
      { operation: "createVm", vm: "ada-lovelace-paws", command: "new --name=ada-lovelace-paws" },
    ]);

    f.clock.advance(MEMBER_VM_POLL_MS);
    await loop.tick();
    expect((await findMemberVm(f.db, f.member))!.step).toBe("health");
    await heartbeat(f.db, health.runnerId!, f.clock.now());
    const ready = await drive(f, loop, settled);
    expect(ready.step).toBe("ready");
    expect(ready.failure).toBeNull();
    expect(await openJobs(f.db)).toHaveLength(0);
    expect((await retryMemberVm(f.db, { ...f.member, id: ready.id })).step).toBe("ready");
    expect(await openJobs(f.db)).toHaveLength(0);
  });

  test.each(["failed", "deleted", "other owner"])(
    "enrollment stays paused when the member VM link is %s",
    async (state) => {
      const f = await fixture();
      const vm = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
      const owner = state === "other owner" ? f.admin : f.member;
      const { token } = await f.control.createEnrollment(owner, { name: vm.vmName });
      if (state === "failed")
        await seed(f.db, (q) => q.orm.update(q.t.memberVm).set({ failure: "Setup failed" }));
      const memberVmId = state === "deleted" ? "deleted-vm" : vm.id;
      const link = { tokenHash: workspaceTokenHash(token), memberVmId, now: f.clock.now() };
      await f.db.run((q) => recordMemberVmEnrollmentSteps(q, link));
      await f.bootstrap.stageToken(vm.vmName, token);
      const { runnerId } = await f.bootstrap.enroll(vm.vmName);
      expect((await getRunner(f.db, runnerId))?.status).toBe("paused");
    },
  );

  test("a restart mid-step resumes the recorded step without a second VM", async () => {
    const f = await fixture();
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const dying: ExeDev = {
      ...f.exeDev,
      async createVm(name) {
        await f.exeDev.createVm(name);
        return new Promise(() => {});
      },
    };
    void f.jobs(dying).tick();
    await waitFor(() => f.exeDev.vms.size === 1, { what: "the VM create request" });
    expect((await findMemberVm(f.db, f.member))!.step).toBe("create");

    f.clock.advance(LEASE_MS + 1);
    const restarted = f.jobs();
    const row = await drive(f, restarted, (value) => value.step === "health" || !!value.failure);
    expect(row.failure).toBeNull();
    expect(f.exeDev.vms.size).toBe(1);
    expect(f.exeDev.calls.filter((call) => call.operation === "createVm")).toHaveLength(2);
    expect(f.bootstrap.calls.filter((call) => call.step === "startInstall")).toHaveLength(1);
  });

  test("create stores the provider's VM id and waits in create until the VM runs", async () => {
    const f = await fixture();
    const states: VmState[] = ["starting", "starting"];
    const keys: (string | undefined)[] = [];
    const provider: ExeDev = {
      ...f.exeDev,
      async createVm(name, size, request) {
        keys.push(request?.key);
        return { ...(await f.exeDev.createVm(name, size)), id: `vm-id-${name}` };
      },
      async getVm(name) {
        return { ...(await f.exeDev.getVm(name)), state: states.shift() ?? "running" };
      },
    };
    const started = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const loop = f.jobs(provider);
    const seen: { step: string; providerVmId: string | null }[] = [];
    for (let tick = 0; tick < 3; tick++) {
      if ((await loop.tick()) === null) {
        f.clock.advance(MEMBER_VM_POLL_MS);
        await loop.tick();
      }
      const row = (await findMemberVm(f.db, f.member))!;
      seen.push({ step: row.step, providerVmId: row.providerVmId });
    }
    expect(seen).toEqual([
      { step: "create", providerVmId: "vm-id-ada-lovelace-paws" },
      { step: "create", providerVmId: "vm-id-ada-lovelace-paws" },
      { step: "install", providerVmId: "vm-id-ada-lovelace-paws" },
    ]);
    expect(keys).toEqual([started.id]);
    expect(f.exeDev.calls.filter((call) => call.operation === "getVm")).toHaveLength(3);
  });

  test("a VM that does not start within ten minutes fails the create step", async () => {
    const f = await fixture();
    const provider: ExeDev = {
      ...f.exeDev,
      async getVm(name) {
        return { ...(await f.exeDev.getVm(name)), state: "starting" };
      },
    };
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const row = await drive(f, f.jobs(provider), settled);
    expect(row.step).toBe("create");
    expect(row.failure).toBe("ada-lovelace-paws: the VM did not start within ten minutes.");
    expect(f.exeDev.calls.filter((call) => call.operation === "createVm")).toHaveLength(1);
  });

  test("a row on a provider without a client fails its step and never reaches exe.dev", async () => {
    const f = await fixture();
    const vm = await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    await seed(f.db, (q) =>
      q.orm.update(q.t.memberVm).set({ provider: "boat" }).where(eq(q.t.memberVm.id, vm.id)),
    );
    const row = await drive(f, f.jobs(), settled);
    expect(row.step).toBe("create");
    expect(row.failure).toBe('Create VM does not support the provider "boat" yet.');
    expect(f.exeDev.calls).toHaveLength(0);
    const view = memberVmView(row, f.clock.now());
    expect(view.provider).toBe("boat");
  });

  test("the one-off job closes inbound once per ready boat VM and records a refusal on the row", async () => {
    const f = await fixture();
    const refusal = "boat refused to close inbound access for x: the plan has no network controls.";
    const boat = createFakeBoat({
      closeInbound: (vm) => {
        if (vm === refused)
          throw new ProvisioningError("closeInbound", "unauthorized", refusal, 403);
      },
    });
    const ready = async (provider: "boat" | "exe-dev" | "instabox", state = "ready") => {
      const vm = await startMemberVm(f.db, { ...f.member, provider, now: f.clock.now() });
      if (provider === "boat") {
        await boat.createVm(vm.vmName);
        boat.setState(vm.vmName, state);
      }
      await seed(f.db, (q) =>
        q.orm.update(q.t.memberVm).set({ step: "ready" }).where(eq(q.t.memberVm.id, vm.id)),
      );
      return vm;
    };
    const open = await ready("boat");
    const stopped = await ready("boat", "archived");
    const blocked = await ready("boat");
    const refused = blocked.vmName;
    const others = [await ready("exe-dev"), await ready("instabox")];
    await seed(f.db, (q) => q.orm.delete(q.t.job).where(eq(q.t.job.queue, MEMBER_VM_QUEUE)));
    const loop = new JobLoop(f.db, f.clock, { leaseMs: LEASE_MS });
    registerMemberVmJob(loop, {
      provision: (id) => {
        if (id !== "boat") throw new Error(`no ${id} provider in this test`);
        return {
          provider: boat,
          bootstrap: f.bootstrap,
          mintEnrollment: () => ({ token: "", expiresAt: 0 }),
        };
      },
      now: () => f.clock.now(),
    });
    const closes = () => boat.calls.filter((call) => call.operation === "closeInbound");
    const migration = readFileSync(MIGRATION, "utf8");
    await seed(f.db, (q) => q.orm.execute(sql.raw(migration)));
    await seed(f.db, (q) => q.orm.execute(sql.raw(migration)));
    expect(
      (await listJobs(f.db)).filter((job) => job.queue === MEMBER_VM_CLOSE_INBOUND_QUEUE),
    ).toHaveLength(1);
    await seed(f.db, (q) => q.orm.update(q.t.job).set({ runAt: f.clock.now() }));
    while ((await loop.tick()) !== null);
    expect(
      closes()
        .map((call) => call.vm)
        .sort(),
    ).toEqual([open.vmName, stopped.vmName, refused].sort());
    for (const vm of [open, stopped, ...others])
      expect(await getMemberVm(f.db, vm.id)).toMatchObject({ step: "ready", failure: null });
    const row = (await getMemberVm(f.db, blocked.id))!;
    expect(row).toMatchObject({ step: "ready", failure: refusal, deleteStep: null });
    expect(boat.sandboxes.has(refused)).toBe(true);
    expect(boat.calls.filter((call) => call.operation === "deleteVm")).toHaveLength(0);

    await retryMemberVm(f.db, { ...f.member, id: blocked.id, now: f.clock.now() });
    while ((await loop.tick()) !== null);
    expect(closes()).toHaveLength(4);
    expect(closes().at(-1)?.vm).toBe(refused);
    expect((await getMemberVm(f.db, blocked.id))!.failure).toBe(refusal);
  });

  test("Create VM uses the boat default with a legacy boat size in Settings", async () => {
    const f = await fixture();
    await seedSettings(
      f.db,
      '[vm_sizes]\nprovider = "boat"\n\n[vm_sizes.boat]\ncpu = 8\nmemory_gb = 16\n',
    );
    const settings = await useSettingsStore(f.root, sectionSettings(f.db));
    const provider = memberVmProvider(loadSettings(f.root).vmSizes);
    settings.release();
    await startMemberVm(f.db, { ...f.member, provider, now: f.clock.now() });
    const boat = createFakeBoat();
    const loop = new JobLoop(f.db, f.clock, { leaseMs: LEASE_MS });
    registerMemberVmJob(loop, {
      provision: createMemberVmProvisioning({
        readToken: () => null,
        publicUrl: "https://paws.example.invalid",
        installer: () => null,
        latestRelease: async () => null,
        exeDev: f.exeDev,
        providers: [boat],
        bootstrap: f.bootstrap,
        runnerControl: async () => ({
          port: 8788,
          serverVersion: null,
          mintEnrollment: (ref, request) =>
            f.control.createEnrollment({ ...f.member, userId: ref.userId }, request),
        }),
      }),
      now: () => f.clock.now(),
    });
    const health = await drive(f, loop, (row) => row.step === "health" || row.failure !== null);
    expect(health.failure).toBeNull();
    expect(health.provider).toBe("boat");
    expect(boat.sandboxes.get(health.vmName)?.size).toBeNull();
    expect(f.bootstrap.calls.map((call) => call.step)).toContain("startInstall");
    await heartbeat(f.db, health.runnerId!, f.clock.now());
    const ready = await drive(f, loop, settled);
    expect(ready.step).toBe("ready");
    expect(ready.failure).toBeNull();
  });

  test.each([
    ["boat", null],
    ["boat", "boat refused to close inbound access for x: the plan has no network controls."],
    ["exe-dev", null],
  ] as const)(
    "a %s runner VM closes inbound access only on boat, after the first heartbeat (%s)",
    async (provider, refusal) => {
      const f = await fixture();
      await startMemberVm(f.db, { ...f.member, provider, now: f.clock.now() });
      const boat = createFakeBoat({
        closeInbound: () => {
          if (refusal !== null)
            throw new ProvisioningError("closeInbound", "unauthorized", refusal, 403);
        },
      });
      const loop = new JobLoop(f.db, f.clock, { leaseMs: LEASE_MS });
      registerMemberVmJob(loop, {
        provision: (id) => ({
          provider: id === "boat" ? boat : f.exeDev,
          bootstrap: f.bootstrap,
          mintEnrollment: (ref, request) =>
            f.control.createEnrollment({ ...f.member, userId: ref.userId }, request),
        }),
        now: () => f.clock.now(),
      });
      const closes = () => boat.calls.filter((call) => call.operation === "closeInbound");
      const health = await drive(f, loop, (row) => row.step === "health" || row.failure !== null);
      expect(health.failure).toBeNull();
      f.clock.advance(MEMBER_VM_POLL_MS);
      await loop.tick();
      expect(closes()).toHaveLength(0);
      await heartbeat(f.db, health.runnerId!, f.clock.now());
      const row = await drive(f, loop, settled);
      if (provider === "exe-dev") {
        expect(row.step).toBe("ready");
        expect(boat.calls).toHaveLength(0);
        return;
      }
      expect(closes()).toEqual([{ operation: "closeInbound", vm: health.vmName }]);
      expect(row.step).toBe(refusal === null ? "ready" : "health");
      expect(row.failure).toBe(refusal);
    },
  );

  test("the create step refuses a size the row's provider can't give, before calling it", async () => {
    const f = await fixture();
    await startMemberVm(f.db, { ...f.member, provider: "boat", now: f.clock.now() });
    const loop = new JobLoop(f.db, f.clock, { leaseMs: LEASE_MS });
    registerMemberVmJob(loop, {
      provider: { ...f.exeDev, id: "boat" },
      bootstrap: f.bootstrap,
      size: { cpu: 6, memoryGb: 12 },
      mintEnrollment: (ref, request) =>
        f.control.createEnrollment({ ...f.member, userId: ref.userId }, request),
      now: () => f.clock.now(),
    });
    const row = await drive(f, loop, settled);
    expect(row.step).toBe("create");
    expect(row.provider).toBe("boat");
    expect(row.failure).toBe("boat has no 6 vCPU / 12 GB size. Use 2/4, 4/8, 8/16 or 16/32.");
    expect(f.exeDev.calls).toHaveLength(0);
  });

  test("a row on instabox creates, installs and turns ready through the instabox provider", async () => {
    const f = await fixture();
    const started = await startMemberVm(f.db, {
      ...f.member,
      provider: "instabox",
      now: f.clock.now(),
    });
    const keys: (string | undefined)[] = [];
    const loop = new JobLoop(f.db, f.clock, { leaseMs: LEASE_MS });
    registerMemberVmJob(loop, {
      provision: () => ({
        provider: {
          ...f.exeDev,
          id: "instabox",
          async createVm(name, size, request) {
            keys.push(request?.key);
            return { ...(await f.exeDev.createVm(name, size)), id: "m_01k0000000000000000000000a" };
          },
        },
        bootstrap: f.bootstrap,
        size: { cpu: 4, memoryGb: 8 },
        mintEnrollment: (ref, request) =>
          f.control.createEnrollment({ ...f.member, userId: ref.userId }, request),
      }),
      now: () => f.clock.now(),
    });
    const health = await drive(f, loop, (row) => row.step === "health" || row.failure !== null);
    expect(health.failure).toBeNull();
    expect(health.provider).toBe("instabox");
    expect(health.providerVmId).toBe("m_01k0000000000000000000000a");
    expect(keys).toEqual([started.id]);
    expect(f.bootstrap.calls.map((call) => call.step)).toContain("startInstall");
    await heartbeat(f.db, health.runnerId!, f.clock.now());
    const ready = await drive(f, loop, settled);
    expect(ready.step).toBe("ready");
    expect(ready.failure).toBeNull();
  });

  test("a conflict on a name Paws never asked for is a failure", async () => {
    const f = await fixture();
    f.exeDev.addVm("ada-lovelace-paws");
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const loop = f.jobs();
    const row = await drive(f, loop, settled);
    expect(row.step).toBe("create");
    expect(row.failure).toMatch(/conflict/);
    expect(row.createRequestedAt).toBeNull();
    await retryMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const again = await drive(f, loop, settled);
    expect(again.step).toBe("create");
    expect(again.failure).toMatch(/did not create/);
    expect(f.bootstrap.calls).toHaveLength(0);
    expect(f.bootstrap.tokens).toHaveLength(0);
  });

  test("a name exe.dev holds for another account moves Create VM to the next name", async () => {
    const exeDev = createFakeExeDev();
    exeDev.fail("createVm", "name_unavailable", { vm: "ada-lovelace-paws" });
    const f = await fixture({ exeDev });
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const row = await drive(f, f.jobs(), (value) => value.step !== "create" || !!value.failure);
    expect(row.failure).toBeNull();
    expect(row.step).toBe("install");
    expect(row.vmName).toBe("ada-lovelace-paws-2");
    expect([...exeDev.vms.keys()]).toEqual(["ada-lovelace-paws-2"]);
    expect(
      exeDev.calls.filter((call) => call.operation === "createVm").map((call) => call.vm),
    ).toEqual(["ada-lovelace-paws", "ada-lovelace-paws-2"]);
  });

  test("a rejected first request does not make a later conflict look like Paws' own VM", async () => {
    const exeDev = createFakeExeDev();
    exeDev.addVm("ada-lovelace-paws");
    exeDev.fail("createVm", "rate_limited");
    const f = await fixture({ exeDev });
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const loop = f.jobs();
    const limited = await drive(f, loop, settled);
    expect(limited.failure).toMatch(/rate_limited/);
    expect(limited.createRequestedAt).toBeNull();
    await retryMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const refused = await drive(f, loop, settled);
    expect(refused.step).toBe("create");
    expect(refused.failure).toMatch(/did not create/);
    expect(f.bootstrap.calls).toHaveLength(0);
  });

  test("an ambiguous create error keeps the marker, so the retry's conflict is Paws' own VM", async () => {
    const exeDev = createFakeExeDev();
    const f = await fixture({
      exeDev: {
        ...exeDev,
        async createVm(name) {
          if (!exeDev.vms.has(name)) {
            exeDev.addVm(name);
            throw new ProvisioningError("createVm", "timeout", "exe.dev createVm timed out.");
          }
          return exeDev.createVm(name);
        },
      },
    });
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const loop = f.jobs();
    const timedOut = await drive(f, loop, settled);
    expect(timedOut.failure).toMatch(/timed out/);
    expect(timedOut.createRequestedAt).not.toBeNull();
    await retryMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const row = await drive(f, loop, (value) => value.step === "install" || !!value.failure);
    expect(row.failure).toBeNull();
  });

  test("provisioning resolved per claim drives the chain, and a missing prerequisite fails the step", async () => {
    const f = await fixture();
    let ready = false;
    const loop = new JobLoop(f.db, f.clock, { leaseMs: LEASE_MS });
    registerMemberVmJob(loop, {
      provision: () => {
        if (!ready) throw new Error("Create VM needs runner control to be configured.");
        return {
          provider: f.exeDev,
          bootstrap: f.bootstrap,
          mintEnrollment: (ref, request) =>
            f.control.createEnrollment({ ...f.member, userId: ref.userId }, request),
        };
      },
      secrets: async () => [EXE_DEV_TOKEN],
      now: () => f.clock.now(),
    });
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const failed = await drive(f, loop, settled);
    expect(failed.step).toBe("create");
    expect(failed.failure).toMatch(/runner control/);
    expect(f.exeDev.calls).toHaveLength(0);
    ready = true;
    await retryMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const row = await drive(f, loop, (value) => value.step === "health" || !!value.failure);
    expect(row.failure).toBeNull();
    expect((await getRunner(f.db, row.runnerId!))!.ownerUserId).toBe(f.member.userId);
  });

  test("the runner's enroll cause reaches the Runners page", async () => {
    const f = await fixture();
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const loop = f.jobs();
    const cause = "Cause: DNS lookup failed for paws.example.com (ENOTFOUND).";
    f.bootstrap.enroll = async (vm) => {
      throw new BootstrapError(
        "enroll",
        `${vm}: enrollment failed (exit 1): ${RUNNER_FAILURE} ${cause}`,
      );
    };
    const failed = await drive(f, loop, settled);
    expect(failed.step).toBe("enroll");
    expect(failed.failure).toContain(cause);
    const view = memberVmView(failed, f.clock.now());
    expect(view.failure).toContain(cause);
    expect(view.steps.find((step) => step.step === "enroll")?.state).toBe("failed");
  });

  test("a failed step keeps the row and VM, hides secrets, and retry reruns it", async () => {
    const f = await fixture();
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const loop = f.jobs();
    let leaked = "";
    const original = f.bootstrap.startInstall;
    f.bootstrap.startInstall = async (_vm, token) => {
      leaked = token;
      throw new Error(`install broke with ${token} and ${EXE_DEV_TOKEN}`);
    };
    const failed = await drive(f, loop, settled);
    expect(failed.step).toBe("install");
    expect(failed.failure).toContain("install broke");
    expect(failed.failure).not.toContain(leaked);
    expect(failed.failure).not.toContain(EXE_DEV_TOKEN);
    expect(f.exeDev.vms.has(failed.vmName)).toBe(true);
    expect(await openJobs(f.db)).toHaveLength(0);

    f.bootstrap.startInstall = original;
    const retried = await retryMemberVm(f.db, { ...f.member, now: f.clock.now() });
    expect(retried.failure).toBeNull();
    expect(retried.step).toBe("install");
    const health = await drive(f, loop, (row) => row.step === "health" || !!row.failure);
    expect(health.failure).toBeNull();
    expect(f.exeDev.calls.filter((call) => call.operation === "createVm")).toHaveLength(1);
  });

  test("a token that expired during a long install is replaced by staging only", async () => {
    const f = await fixture({ installPolls: 200 });
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const row = await drive(f, f.jobs(), (value) => value.step === "health" || !!value.failure);
    expect(row.failure).toBeNull();
    const steps = f.bootstrap.calls.map((call) => call.step);
    expect(steps.filter((step) => step === "startInstall")).toHaveLength(1);
    expect(steps.filter((step) => step === "stageToken")).toHaveLength(1);
    expect(steps.indexOf("stageToken")).toBeLessThan(steps.indexOf("enroll"));
    expect(f.bootstrap.tokens).toHaveLength(2);
    expect((await getRunner(f.db, row.runnerId!))!.ownerUserId).toBe(f.member.userId);
  });

  test("a VM that cannot join the tailnet fails before enrollment with a tailnet message", async () => {
    const f = await fixture();
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const loop = f.jobs();
    f.bootstrap.fail("joinTailnet", "tailnet: the VM cannot reach this Paws (exit 2)");
    const failed = await drive(f, loop, settled);
    expect(failed.step).toBe("enroll");
    expect(failed.failure).toContain("tailnet: the VM cannot reach this Paws");
    const steps = f.bootstrap.calls.map((call) => call.step);
    expect(steps.at(-1)).toBe("joinTailnet");
    expect(steps).not.toContain("enroll");
    await retryMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const row = await drive(f, loop, (value) => value.step === "health" || !!value.failure);
    expect(row.failure).toBeNull();
    expect(f.bootstrap.calls.filter((call) => call.step === "startInstall")).toHaveLength(1);
  });

  test("a tailnet join records the Tailscale key as working", async () => {
    const f = await fixture({ tailnet: "joined" });
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    await drive(f, f.jobs(), (value) => value.step === "health" || !!value.failure);
    const check = await f.db.run((q) => vmProviderCheckSteps(q, "tailscale"));
    expect(check?.state).toBe("working");
    expect(check?.facts).toEqual([
      { name: "join", text: expect.stringContaining("ada-lovelace-paws joined at"), level: "ok" },
    ]);
    expect(check?.lastWorkingAt).toBe(check!.checkedAt);
  });

  test("a join that waits for approval is limited and an expired key is rejected", async () => {
    const f = await fixture();
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const loop = f.jobs();
    const check = () => f.db.run((q) => vmProviderCheckSteps(q, "tailscale"));
    f.bootstrap.fail("joinTailnet", "tailnet: the VM is waiting for approval", 1, "unapproved");
    await drive(f, loop, settled);
    const limited = await check();
    expect(limited?.state).toBe("limited");
    expect(limited?.facts).toEqual([
      {
        name: "join",
        text: expect.stringMatching(/^ada-lovelace-paws waited .* UTC$/),
        level: "warn",
      },
    ]);
    expect(JSON.stringify(limited)).not.toContain("tskey");
    f.bootstrap.fail("joinTailnet", "tailnet: the key is expired or revoked", 1, "rejected");
    await retryMemberVm(f.db, { ...f.member, now: f.clock.now() });
    await drive(f, loop, settled);
    expect((await check())?.state).toBe("rejected");
    expect((await check())?.lastWorkingAt).toBe(limited!.checkedAt);
    f.bootstrap.fail("joinTailnet", "tailnet: tailscale up failed (exit 1)", 1, "failed");
    await retryMemberVm(f.db, { ...f.member, now: f.clock.now() });
    await drive(f, loop, settled);
    expect((await check())?.state).toBe("unreachable");
  });

  test("a failed enroll restages a fresh token on retry", async () => {
    const f = await fixture();
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const loop = f.jobs();
    f.bootstrap.fail("enroll", "enrollment failed (exit 1)");
    const failed = await drive(f, loop, settled);
    expect(failed.step).toBe("enroll");
    expect(failed.tokenExpiresAt).toBeNull();
    await retryMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const row = await drive(f, loop, (value) => value.step === "health" || !!value.failure);
    expect(row.failure).toBeNull();
    expect(f.bootstrap.calls.filter((call) => call.step === "stageToken")).toHaveLength(1);
  });

  test("health fails after ten minutes without a heartbeat, and retry waits again", async () => {
    const f = await fixture();
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const loop = f.jobs();
    const health = await drive(f, loop, (row) => row.step === "health");
    const failed = await drive(f, loop, settled);
    expect(failed.step).toBe("health");
    expect(failed.failure).toMatch(/no heartbeat within ten minutes/);
    expect(f.clock.now() - health.stepStartedAt).toBeGreaterThanOrEqual(10 * 60_000);
    await retryMemberVm(f.db, { ...f.member, now: f.clock.now() });
    await heartbeat(f.db, failed.runnerId!, f.clock.now());
    expect((await drive(f, loop, settled)).step).toBe("ready");
  });

  test("removing the runner clears runner_id and Retry enrolls the same VM", async () => {
    const f = await fixture();
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const loop = f.jobs();
    const health = await drive(f, loop, (row) => row.step === "health");
    await heartbeat(f.db, health.runnerId!, f.clock.now());
    const ready = await drive(f, loop, settled);
    expect(ready.step).toBe("ready");

    await f.control.setStatus(f.admin, ready.runnerId!, "revoked");
    expect((await findMemberVm(f.db, f.member))!.runnerId).toBeNull();

    const stale = await retryMemberVm(f.db, { ...f.member, id: ready.id, now: f.clock.now() });
    expect(stale.step).toBe("enroll");
    const before = f.bootstrap.calls.length;
    const again = await drive(f, loop, (row) => row.step === "health" || !!row.failure);
    expect(again.failure).toBeNull();
    expect(again.runnerId).not.toBe(ready.runnerId);
    expect((await getRunner(f.db, again.runnerId!))!.ownerUserId).toBe(f.member.userId);
    expect(f.exeDev.calls.filter((call) => call.operation === "createVm")).toHaveLength(1);
    expect(f.bootstrap.calls.filter((call) => call.step === "startInstall")).toHaveLength(1);
    expect(f.bootstrap.calls.slice(before).map((call) => call.step)).toEqual([
      "joinTailnet",
      "stageToken",
      "enroll",
      "resetIdentity",
      "stageToken",
      "enroll",
      "startRunner",
    ]);
  });

  test("a VM that keeps a removed runner's identity after a reset fails the enroll step", async () => {
    const f = await fixture();
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const loop = f.jobs();
    const health = await drive(f, loop, (row) => row.step === "health");
    await heartbeat(f.db, health.runnerId!, f.clock.now());
    await drive(f, loop, settled);
    await f.control.setStatus(f.admin, health.runnerId!, "revoked");
    f.bootstrap.resetIdentity = async () => {};
    await retryMemberVm(f.db, { ...f.member, id: health.id, now: f.clock.now() });
    const failed = await drive(f, loop, settled);
    expect(failed.step).toBe("enroll");
    expect(failed.failure).toMatch(/kept the identity of a removed runner/);
    expect(failed.runnerId).toBeNull();
  });

  test("Create VM sends the [member_vm] size, and exe.dev's refusal reaches the Runners page", async () => {
    const f = await fixture();
    let exeDev: ExeDev = createExeDev({
      readToken: () => EXE_DEV_TOKEN,
      fetch: async () =>
        Response.json({ error: "cpu 64 exceeds your plan limit of 16" }, { status: 422 }),
    });
    const loop = new JobLoop(f.db, f.clock, { leaseMs: LEASE_MS });
    registerMemberVmJob(loop, {
      provision: () => ({
        provider: exeDev,
        bootstrap: f.bootstrap,
        mintEnrollment: (ref, request) =>
          f.control.createEnrollment({ ...f.member, userId: ref.userId }, request),
        size: { cpu: 64, memoryGb: 16 },
      }),
      secrets: () => [EXE_DEV_TOKEN],
      now: () => f.clock.now(),
    });
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const failed = await drive(f, loop, settled);
    expect(failed.step).toBe("create");
    expect(failed.failure).toBe(
      "exe.dev refused Create VM for ada-lovelace-paws with --cpu=64 --memory=16GB: cpu 64 exceeds your plan limit of 16. Change the VM size in Settings.",
    );
    exeDev = f.exeDev;
    await retryMemberVm(f.db, { ...f.member, now: f.clock.now() });
    expect((await drive(f, loop, (row) => row.step !== "create")).step).toBe("install");
    expect(f.exeDev.calls).toContainEqual({
      operation: "createVm",
      vm: "ada-lovelace-paws",
      command: "new --name=ada-lovelace-paws --cpu=64 --memory=16GB",
    });
  });

  test("a failure that a fake exe.dev raises is stored without the exe.dev token", async () => {
    const exeDev: FakeExeDev = createFakeExeDev();
    exeDev.fail("createVm", "rate_limited");
    const f = await fixture({ exeDev });
    await startMemberVm(f.db, { ...f.member, now: f.clock.now() });
    const row = await drive(f, f.jobs(), settled);
    expect(row.step).toBe("create");
    expect(row.failure).toMatch(/rate_limited/);
    await retryMemberVm(f.db, { ...f.member, now: f.clock.now() });
    expect((await drive(f, f.jobs(), (value) => value.step !== "create")).step).toBe("install");
  });
});
