import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { readMemberVmSizes, type EnvSource } from "../src/config";
import { FakeClock } from "../src/core";
import {
  consumeWorkspaceBootstrap,
  JobLoop,
  listRunnerOverview,
  listWorkspaceAudit,
  putVmProviderCheckSteps,
  putWorkspaceUser,
  recordRunnerHostStatusSteps,
  syncWorkspaceMember,
} from "../src/db";
import {
  chooseVmProvider,
  createMemberVmHttp,
  createMemberVmProvisioning,
  findMemberVm,
  MEMBER_VM_POLL_MS,
  registerMemberVmJob,
  usableVmProvider,
  type MemberVm,
  type MemberVmResponse,
  type MemberVmView,
} from "../src/member-vm";
import {
  createFakeBootstrap,
  createFakeExeDev,
  type ExeDevVmSize,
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

const roots: string[] = [];
const stores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of stores.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture(options: { size?: ExeDevVmSize; env?: EnvSource; choose?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "paws-member-vm-http-"));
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
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "vm-org",
    name: "vm-org",
    userId: ownerUserId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "vm-org", clock.now())),
    now: clock.now(),
  });
  const person = async (name: string, active = true): Promise<WorkspacePrincipal> => {
    const userId = await putWorkspaceUser(db, {
      id: workspaceId(),
      linearUserId: `vm-${name}`,
      name,
      email: `${name.toLowerCase().replaceAll(" ", ".")}@example.invalid`,
    });
    await syncWorkspaceMember(db, {
      workspaceId: workspace.id,
      userId,
      role: "member",
      active,
      teamIds: [],
      now: clock.now(),
    });
    return {
      workspaceId: workspace.id,
      userId,
      role: "member",
      authenticatedAt: clock.now(),
      teamIds: [],
    };
  };
  const member = await person("Ada Lovelace");
  const admin: WorkspacePrincipal = { ...member, userId: ownerUserId, role: "admin" };
  const inactive = await person("Watcher", false);
  const control = createRunnerControl({
    store: db,
    authority,
    disconnect: () => {},
    now: () => clock.now(),
  });
  const bootstrap = createFakeBootstrap({
    installPolls: 1,
    async enroll(vm, token) {
      const key = await createRunnerKey(join(root, `host-${vm}`));
      const identity = await control.enroll({ token, name: vm, csr: key.csr });
      return { runnerId: identity.runnerId, workspaceId: identity.workspaceId };
    },
  });
  const loop = new JobLoop(db, clock, { leaseMs: 60_000 });
  const exeDev = createFakeExeDev();
  const sizes = readMemberVmSizes(options.env ?? {});
  if (options.size !== undefined) sizes["exe-dev"] = options.size;
  registerMemberVmJob(loop, {
    provision: createMemberVmProvisioning({
      installer: () => null,
      publicUrl: "https://paws.test",
      latestRelease: async () => null,
      runnerControl: async () => ({
        port: 8788,
        serverVersion: null,
        mintEnrollment: (ref, request) =>
          control.createEnrollment({ ...member, userId: ref.userId }, request),
      }),
      exeDev,
      bootstrap,
      sizes,
    }),
    now: () => clock.now(),
  });
  let available = true;
  let pluginEnabled = true;
  let provider: VmProviderId | undefined = options.choose ? undefined : "exe-dev";
  let off: VmProviderId[] = [];
  let keys: VmProviderId[] = ["exe-dev", "boat"];
  const source = {
    store: db,
    keySaved: (id: VmProviderId) => keys.includes(id),
    offProviders: () => off,
  };
  const http = createMemberVmHttp({
    store: db,
    available: () => available,
    provider: async () => (await chooseVmProvider(provider, source)).provider,
    usable: (id) => usableVmProvider(id, source),
    creationProvider: async () => {
      const selected = await chooseVmProvider(provider, source);
      if (!pluginEnabled || !selected.usability.usable) return null;
      return { id: selected.provider, label: selected.provider === "boat" ? "Boat" : "exe.dev" };
    },
    exeDev,
    ...(options.size === undefined ? {} : { size: () => options.size! }),
    now: () => clock.now(),
  });
  const call = async (
    principal: WorkspacePrincipal,
    method: string,
    path = "/api/runners/vm",
    body?: unknown,
  ) => {
    const response = await http(
      new Request(`https://paws.test${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }),
      principal,
    );
    if (response === null) throw new Error(`${path} was not handled`);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const create = async (who: WorkspacePrincipal, extra: Record<string, unknown> = {}) => {
    const answer = await call(admin, "POST", "/api/runners/vm", {
      memberUserId: who.userId,
      provider: (await chooseVmProvider(provider, source)).provider,
      ...extra,
    });
    const row = await findMemberVm(db, who);
    const vm = vmsOf(answer.body ?? {})?.find((view) => view.id === row?.id);
    return { ...answer, vm: vm! };
  };
  const drive = async (until: (row: MemberVm) => boolean, who = member) => {
    for (let index = 0; index < 500; index++) {
      const row = (await findMemberVm(db, who))!;
      if (until(row)) return row;
      if ((await loop.tick()) === null) clock.advance(MEMBER_VM_POLL_MS);
    }
    throw new Error("member VM did not settle");
  };
  return {
    db,
    clock,
    workspace,
    member,
    admin,
    inactive,
    create,
    person,
    bootstrap,
    exeDev,
    call,
    drive,
    setAvailable: (value: boolean) => (available = value),
    setPluginEnabled: (value: boolean) => (pluginEnabled = value),
    setProvider: (value: VmProviderId) => (provider = value),
    setOff: (value: VmProviderId[]) => (off = value),
    setKeys: (value: VmProviderId[]) => (keys = value),
    check: (name: VmProviderId, state: "rejected" | "working") =>
      db.run((q) =>
        putVmProviderCheckSteps(q, {
          name,
          state,
          message: "",
          facts: [],
          checkedAt: Date.UTC(2026, 10, 24, 4, 12),
          lastWorkingAt: null,
        }),
      ),
  };
}

const vmOf = (body: Record<string, unknown>) =>
  (body as Extract<MemberVmResponse, { available: true }>).vm as MemberVmView;
const vmsOf = (body: Record<string, unknown>) =>
  (body as Extract<MemberVmResponse, { available: true }>).vms;
const states = (vm: MemberVmView) => vm.steps.map((entry) => `${entry.step}:${entry.state}`);

describe("member VM routes", () => {
  test("plugin choice is private to admins and rejected when it no longer matches admission", async () => {
    const f = await fixture();
    expect(
      (await f.call(f.admin, "POST", "/api/runners/vm", { memberUserId: f.member.userId })).status,
    ).toBe(400);
    f.setPluginEnabled(false);
    expect((await f.call(f.admin, "GET")).body).not.toHaveProperty("creationProvider");
    expect((await f.create(f.member, { provider: "exe-dev" })).status).toBe(409);

    f.setPluginEnabled(true);
    expect((await f.call(f.admin, "GET")).body.creationProvider).toEqual({
      id: "exe-dev",
      label: "exe.dev",
    });
    expect((await f.call(f.member, "GET")).body).not.toHaveProperty("creationProvider");
    f.setProvider("boat");
    expect((await f.create(f.member, { provider: "exe-dev" })).status).toBe(409);
    expect((await f.create(f.member, { provider: "boat", pool: "team" })).status).toBe(400);
    expect(await findMemberVm(f.db, f.member)).toBeNull();
    expect((await f.create(f.member, { provider: "boat" })).vm.provider).toBe("boat");
  });

  test("the pool route cannot move a Boat VM through exe.dev", async () => {
    const f = await fixture();
    f.setProvider("boat");
    const { vm } = await f.create(f.member);
    const answer = await f.call(f.admin, "POST", "/api/runners/vm/pool", {
      id: vm.id,
      pool: "team",
    });
    expect(answer).toEqual({
      status: 400,
      body: { error: "Only the exe.dev plugin supports named pools." },
    });
    expect(f.exeDev.calls.some((call) => call.operation === "adoptVm")).toBe(false);
  });

  test.each([
    { env: {}, flags: "" },
    {
      env: { PAWS_MEMBER_VM_EXE_DEV_CPU: "4", PAWS_MEMBER_VM_EXE_DEV_MEMORY_GB: "8" },
      flags: " --cpu=4 --memory=8GB",
    },
  ])("Create VM forwards exe.dev size flags '$flags'", async ({ env, flags }) => {
    const f = await fixture({ env });
    const { vm } = await f.create(f.member);
    await f.drive((row) => row.step === "install" || row.failure !== null);
    expect(f.exeDev.calls).toContainEqual({
      operation: "createVm",
      vm: vm.vmName,
      command: `new --name=${vm.vmName}${flags}`,
    });
  });

  test("without an exe.dev token every route answers available false and starts nothing", async () => {
    const f = await fixture();
    f.setAvailable(false);
    expect(await f.call(f.member, "GET")).toEqual({ status: 200, body: { available: false } });
    expect(await f.create(f.member)).toMatchObject({ status: 200, body: { available: false } });
    expect(await findMemberVm(f.db, f.member)).toBeNull();
  });

  test("inactive members are refused on every route", async () => {
    const f = await fixture();
    for (const [method, path] of [
      ["GET", "/api/runners/vm"],
      ["POST", "/api/runners/vm"],
      ["POST", "/api/runners/vm/retry"],
    ] as const)
      expect((await f.call(f.inactive, method, path)).status).toBe(403);
    expect(await findMemberVm(f.db, f.inactive)).toBeNull();
  });

  test("other paths fall through and wrong methods answer 405", async () => {
    const f = await fixture();
    const http = createMemberVmHttp({ store: f.db, available: () => true });
    expect(await http(new Request("https://paws.test/api/runners"), f.member)).toBeNull();
    expect((await f.call(f.member, "DELETE")).status).toBe(405);
    expect((await f.call(f.member, "GET", "/api/runners/vm/retry")).status).toBe(405);
  });

  test("GET names the [member_vm] size Create VM will ask for, and hides it when config.toml fails", async () => {
    const f = await fixture();
    let size: () => { cpu?: number; memoryGb?: number } = () => ({ cpu: 8, memoryGb: 16 });
    const http = createMemberVmHttp({
      store: f.db,
      available: () => true,
      size: () => size(),
    });
    const get = async () =>
      (await (await http(new Request("https://paws.test/api/runners/vm"), f.member))!.json()) as {
        size?: unknown;
      };
    expect((await get()).size).toEqual({ cpu: 8, memoryGb: 16 });
    size = () => ({});
    expect((await get()).size).toEqual({});
    size = () => {
      throw new Error("Saved settings line 3 member_vm.cpu must be a whole number from 1 to 512");
    };
    expect((await get()).size).toBeUndefined();
  });

  test("Create VM writes the configured provider into the row, and a later change leaves it", async () => {
    const f = await fixture();
    f.setProvider("boat");
    expect((await f.create(f.member)).status).toBe(200);
    const row = (await findMemberVm(f.db, f.member))!;
    expect(row.provider).toBe("boat");
    f.setProvider("exe-dev");
    expect((await f.call(f.member, "GET")).status).toBe(200);
    expect((await findMemberVm(f.db, f.member))!.provider).toBe("boat");
  });

  test("Create VM refuses a provider that is turned off and creates nothing", async () => {
    const f = await fixture();
    f.setProvider("boat");
    f.setOff(["boat"]);
    expect(await f.create(f.member)).toMatchObject({
      status: 409,
      body: { error: "boat is turned off on Settings › Runner VMs." },
    });
    expect(await findMemberVm(f.db, f.member)).toBeNull();
    expect(f.exeDev.calls).toEqual([]);
  });

  test("Create VM refuses a rejected key, and goes ahead when unreachable or unchecked", async () => {
    const f = await fixture();
    const check = (state: "rejected" | "unreachable") =>
      f.db.run((q) =>
        putVmProviderCheckSteps(q, {
          name: "exe-dev",
          state,
          message: "",
          facts: [],
          checkedAt: Date.UTC(2026, 10, 24, 4, 12),
          lastWorkingAt: null,
        }),
      );
    await check("rejected");
    expect(await f.create(f.member)).toMatchObject({
      status: 409,
      body: {
        error: "exe.dev rejected its key at 04:12 UTC; replace it on Settings › Runner VMs.",
      },
    });
    expect(await findMemberVm(f.db, f.member)).toBeNull();
    await check("unreachable");
    expect((await f.create(f.member)).status).toBe(200);
    expect((await findMemberVm(f.db, f.member))!.provider).toBe("exe-dev");
    f.setProvider("boat");
    const other = await f.person("Grace Hopper");
    expect((await f.create(other)).status).toBe(200);
    expect((await findMemberVm(f.db, other))!.provider).toBe("boat");
  });

  test("a configured pool becomes --pool on new, and no pool is a bare new", async () => {
    const pooled = await fixture({ size: { cpu: 4, pool: "build" } });
    pooled.exeDev.addPool("build");
    await pooled.create(pooled.member);
    expect((await pooled.drive((row) => row.step !== "create")).failure).toBeNull();
    expect(pooled.exeDev.calls.find((call) => call.operation === "createVm")).toEqual({
      operation: "createVm",
      vm: "ada-lovelace-paws",
      command: "new --name=ada-lovelace-paws --cpu=4 --pool=build",
    });

    const bare = await fixture();
    await bare.create(bare.member);
    await bare.drive((row) => row.step !== "create");
    expect(bare.exeDev.calls.find((call) => call.operation === "createVm")).toEqual({
      operation: "createVm",
      vm: "ada-lovelace-paws",
      command: "new --name=ada-lovelace-paws",
    });
  });

  test("a pool chosen in Create VM wins over [member_vm] pool for that VM", async () => {
    const f = await fixture({ size: { pool: "build" } });
    f.exeDev.addPool("build");
    f.exeDev.addPool("gpu", { region: "nyc" });
    const pools = await f.call(f.member, "GET", "/api/runners/vm/pools");
    expect(pools).toEqual({
      status: 200,
      body: {
        available: true,
        pools: [
          { name: "build", region: null, status: "active" },
          { name: "gpu", region: "nyc", status: "active" },
        ],
      },
    });
    expect((await f.create(f.member, { pool: "a b" })).status).toBe(400);
    expect(await findMemberVm(f.db, f.member)).toBeNull();
    const started = (await f.create(f.member, { pool: "gpu" })).vm;
    expect(started.pool).toBe("gpu");
    await f.drive((row) => row.step !== "create");
    expect(f.exeDev.placement.get("ada-lovelace-paws")).toBe("gpu");
  });

  test("an unknown pool fails Create VM with exe.dev's words on the Runners page", async () => {
    const f = await fixture({ size: { pool: "gone" } });
    await f.create(f.member);
    const failed = await f.drive((row) => row.failure !== null);
    expect(failed.step).toBe("create");
    const shown = vmOf((await f.call(f.member, "GET")).body);
    expect(shown.failure).toBe(
      'exe.dev refused Create VM for ada-lovelace-paws with --pool=gone: pool "gone" does not exist. Change the VM size in Settings or choose another pool.',
    );
    expect(states(shown)[0]).toBe("create:failed");
  });

  test("Move to pool runs pool adopt for an admin and shows exe.dev's refusal", async () => {
    const f = await fixture();
    f.exeDev.addPool("build");
    const { id } = (await f.create(f.member)).vm;
    await f.drive((row) => row.step !== "create");
    const moved = await f.call(f.admin, "POST", "/api/runners/vm/pool", { id, pool: "build" });
    expect(moved.status).toBe(200);
    expect(vmsOf(moved.body).find((vm) => vm.id === id)?.pool).toBe("build");
    expect(f.exeDev.calls).toContainEqual({
      operation: "adoptVm",
      vm: "ada-lovelace-paws",
      command: "pool adopt --vm=ada-lovelace-paws --pool=build",
    });

    f.exeDev.fail("adoptVm", "unauthorized", { status: 403 });
    const denied = await f.call(f.admin, "POST", "/api/runners/vm/pool", { id, pool: "build" });
    expect(denied.status).toBe(403);
    const unknown = await f.call(f.admin, "POST", "/api/runners/vm/pool", { id, pool: "gpu" });
    expect(unknown).toEqual({
      status: 502,
      body: {
        error: 'exe.dev refused moving ada-lovelace-paws to pool gpu: pool "gpu" does not exist.',
      },
    });
    expect(
      (await f.call(f.inactive, "POST", "/api/runners/vm/pool", { id, pool: "build" })).status,
    ).toBe(403);
    expect(
      (await f.call(f.admin, "POST", "/api/runners/vm/pool", { id: "nope", pool: "build" })).status,
    ).toBe(404);
    expect((await f.call(f.admin, "POST", "/api/runners/vm/pool", { id })).status).toBe(400);
    expect((await f.call(f.member, "POST", "/api/runners/vm/pools")).status).toBe(405);
  });

  test("create, fail, retry and ready, with each step's state and elapsed time", async () => {
    const f = await fixture();
    expect(await f.call(f.member, "GET")).toEqual({
      status: 200,
      body: { available: true, vm: null, vms: [] },
    });

    const started = (await f.create(f.member)).vm;
    expect(started.vmName).toBe("ada-lovelace-paws");
    expect(states(started)).toEqual([
      "create:running",
      "install:pending",
      "enroll:pending",
      "health:pending",
    ]);
    expect(started.steps[0]!.elapsedMs).toBe(0);
    expect(started.steps[1]!.elapsedMs).toBeNull();
    f.clock.advance(7_000);
    expect(vmOf((await f.call(f.member, "GET")).body).steps[0]!.elapsedMs).toBe(7_000);

    f.bootstrap.fail("startInstall", "the installer could not be copied");
    await f.drive((row) => row.failure !== null);
    const failed = vmOf((await f.call(f.member, "GET")).body);
    expect(states(failed)).toEqual([
      "create:done",
      "install:failed",
      "enroll:pending",
      "health:pending",
    ]);
    expect(failed.steps[0]!.elapsedMs).toBe(7_000);
    expect(failed.failure).toContain("the installer could not be copied");

    f.clock.advance(3_000);
    expect(
      (await f.call(f.admin, "POST", "/api/runners/vm/retry", { id: started.id })).status,
    ).toBe(200);
    const retried = vmOf((await f.call(f.member, "GET")).body);
    expect(retried.failure).toBeNull();
    expect(states(retried)).toEqual([
      "create:done",
      "install:running",
      "enroll:pending",
      "health:pending",
    ]);
    expect(retried.steps[1]!.elapsedMs).toBe(0);

    const health = await f.drive((row) => row.step === "health" || row.failure !== null);
    expect(health.failure).toBeNull();
    const before = (await f.call(f.member, "GET")).body;
    expect(vmOf(before).size).toBeNull();
    expect(vmsOf(before)[0]?.size).toBeNull();
    const gib = 1024 ** 3;
    await f.db.run((q) =>
      recordRunnerHostStatusSteps(
        q,
        health.runnerId!,
        { cpuCount: 4, memoryTotalBytes: 8 * gib, diskTotalBytes: 49.75 * gib },
        f.clock.now(),
      ),
    );
    const size = { vcpus: 4, memoryGb: 8, diskGb: 50 };
    expect(vmOf((await f.call(f.member, "GET")).body).size).toEqual(size);
    await seed(f.db, (q) =>
      q.orm
        .update(q.t.runner)
        .set({ lastSeenAt: f.clock.now() })
        .where(eq(q.t.runner.id, health.runnerId!)),
    );
    await f.drive((row) => row.step === "ready");
    const answer = (await f.call(f.member, "GET")).body;
    expect(answer.vm).toBeNull();
    const [ready] = vmsOf(answer);
    if (ready === undefined) throw new Error("no ready VM");
    expect(ready.step).toBe("ready");
    expect(ready.size).toEqual(size);
    expect(states(ready)).toEqual(["create:done", "install:done", "enroll:done", "health:done"]);
    for (const entry of ready.steps) expect(entry.elapsedMs).not.toBeNull();

    const [runner] = await listRunnerOverview(f.db, f.workspace.id, f.clock.now());
    expect(runner).toMatchObject({
      id: ready.runnerId,
      ownerUserId: f.member.userId,
      ownerName: "Ada Lovelace",
    });
  });

  test("a second Create VM after the first is Ready provisions pascal-paws-2", async () => {
    const f = await fixture();
    const pascal = await f.person("Pascal");
    const ready = async () => {
      const health = await f.drive((row) => row.step === "health" || row.failure !== null, pascal);
      expect(health.failure).toBeNull();
      await seed(f.db, (q) =>
        q.orm
          .update(q.t.runner)
          .set({ lastSeenAt: f.clock.now() })
          .where(eq(q.t.runner.id, health.runnerId!)),
      );
      return f.drive((row) => row.step === "ready", pascal);
    };
    expect((await f.create(pascal)).vm.vmName).toBe("pascal-paws");
    const first = await ready();
    expect((await f.call(pascal, "GET")).body.vm).toBeNull();

    const second = (await f.create(pascal)).vm;
    expect(second.vmName).toBe("pascal-paws-2");
    expect(vmOf((await f.call(pascal, "GET")).body).id).toBe(second.id);
    const other = await ready();
    expect(other.runnerId).not.toBe(first.runnerId);

    const listed = (await f.call(pascal, "GET")).body;
    expect(listed.vm).toBeNull();
    expect(vmsOf(listed).map(({ vmName, runnerId }) => ({ vmName, runnerId }))).toEqual([
      { vmName: "pascal-paws", runnerId: first.runnerId },
      { vmName: "pascal-paws-2", runnerId: other.runnerId },
    ]);
    expect(f.exeDev.vms.has("pascal-paws-2")).toBe(true);
  });

  test("retry takes a VM id, defaults to the newest unfinished VM, and the sixth VM is refused", async () => {
    const f = await fixture();
    const older = (await f.create(f.admin)).vm;
    f.clock.advance(1);
    const newer = (await f.create(f.admin)).vm;
    await seed(f.db, (q) =>
      q.orm
        .update(q.t.memberVm)
        .set({ failure: "exe.dev broke" })
        .where(eq(q.t.memberVm.step, "create")),
    );
    const failures = (body: Record<string, unknown>) =>
      Object.fromEntries(vmsOf(body).map((vm) => [vm.id, vm.failure]));

    const byDefault = (await f.call(f.admin, "POST", "/api/runners/vm/retry")).body;
    expect(vmOf(byDefault).id).toBe(newer.id);
    expect(failures(byDefault)).toEqual({ [older.id]: "exe.dev broke", [newer.id]: null });

    await seed(f.db, (q) =>
      q.orm
        .update(q.t.memberVm)
        .set({ failure: "exe.dev broke" })
        .where(eq(q.t.memberVm.step, "create")),
    );
    const byId = await f.call(f.admin, "POST", "/api/runners/vm/retry", { id: older.id });
    expect(failures(byId.body)).toEqual({ [older.id]: null, [newer.id]: "exe.dev broke" });
    const missing = await f.call(f.admin, "POST", "/api/runners/vm/retry", { id: "nope" });
    expect(missing.status).toBe(404);
    expect((await f.call(f.admin, "POST", "/api/runners/vm/retry", { id: 7 })).status).toBe(400);

    for (let index = 0; index < 3; index++) await f.create(f.admin);
    expect(await f.create(f.admin)).toMatchObject({
      status: 403,
      body: { error: "You already have 5 VMs. Delete one on its runner page first." },
    });
  });

  test("an admin creates a VM for a chosen member, and every member POST is refused with an audit row", async () => {
    const f = await fixture();
    const missing = await f.call(f.admin, "POST", "/api/runners/vm", {});
    expect(missing.status).toBe(400);
    const gone = await f.call(f.admin, "POST", "/api/runners/vm", {
      memberUserId: f.inactive.userId,
      provider: "exe-dev",
    });
    expect(gone).toEqual({
      status: 400,
      body: { error: "memberUserId must name an active workspace member." },
    });
    expect(await findMemberVm(f.db, f.inactive)).toBeNull();
    const { vm } = await f.create(f.member);
    expect(vm.userId).toBe(f.member.userId);
    expect(await findMemberVm(f.db, f.admin)).toBeNull();
    expect(vmsOf((await f.call(f.member, "GET")).body).map((view) => view.id)).toEqual([vm.id]);
    for (const [path, body] of [
      ["/api/runners/vm", { memberUserId: f.member.userId }],
      ["/api/runners/vm/pool", { id: vm.id, pool: "build" }],
      ["/api/runners/vm/retry", { id: vm.id }],
      ["/api/runners/vm/delete", { id: vm.id }],
    ] as const)
      expect(await f.call(f.member, "POST", path, body)).toEqual({
        status: 403,
        body: { error: "Only workspace admins create or change runner VMs" },
      });
    const audit = (await listWorkspaceAudit(f.db, f.workspace.id, Number.MAX_SAFE_INTEGER)).entries
      .filter((row) => row.action === "member_vm.refused")
      .reverse()
      .map((row) => ({ userId: row.actorId, subject: row.subject }));
    expect(audit.map((row) => row.subject)).toEqual([
      "Refused /api/runners/vm for a non-admin",
      "Refused /api/runners/vm/pool for a non-admin",
      "Refused /api/runners/vm/retry for a non-admin",
      "Refused /api/runners/vm/delete for a non-admin",
    ]);
    expect(new Set(audit.map((row) => row.userId))).toEqual(new Set([f.member.userId]));
    expect((await findMemberVm(f.db, f.member))!.deleteStep).toBeNull();
  });

  test("retry without a VM is refused", async () => {
    const f = await fixture();
    const response = await f.call(f.admin, "POST", "/api/runners/vm/retry");
    expect(response.status).toBe(409);
    expect(response.body.error).toBe("This member has no VM to retry.");
  });
});

describe("member VM provider choice without vm_sizes.provider", () => {
  test("exe.dev turned off and boat working: Create VM goes to boat", async () => {
    const f = await fixture({ choose: true });
    f.setOff(["exe-dev"]);
    await f.check("boat", "working");
    expect((await f.create(f.member)).status).toBe(200);
    expect((await findMemberVm(f.db, f.member))!.provider).toBe("boat");
  });

  test("exe.dev's key rejected but not off: Create VM goes to boat", async () => {
    const f = await fixture({ choose: true });
    await f.check("exe-dev", "rejected");
    await f.check("boat", "working");
    expect((await f.create(f.member)).status).toBe(200);
    expect((await findMemberVm(f.db, f.member))!.provider).toBe("boat");
  });

  test("a set provider wins over the first usable one, and is refused when off", async () => {
    const f = await fixture({ choose: true });
    f.setProvider("exe-dev");
    f.setOff(["exe-dev"]);
    expect(await f.create(f.member)).toMatchObject({
      status: 409,
      body: { error: "exe.dev is turned off on Settings › Runner VMs." },
    });
    f.setOff([]);
    expect((await f.create(f.member)).status).toBe(200);
    expect((await findMemberVm(f.db, f.member))!.provider).toBe("exe-dev");
  });

  test("no usable provider answers 409 with the first provider's reason", async () => {
    const f = await fixture({ choose: true });
    f.setKeys(["boat"]);
    f.setOff(["boat"]);
    expect(await f.create(f.member)).toMatchObject({
      status: 409,
      body: { error: "exe.dev has no saved key; save one on Settings › Runner VMs." },
    });
    expect(await findMemberVm(f.db, f.member)).toBeNull();
  });

  test("the pools route answers available false for boat without asking exe.dev", async () => {
    const f = await fixture({ choose: true });
    f.setOff(["exe-dev"]);
    expect(await f.call(f.admin, "GET", "/api/runners/vm/pools")).toEqual({
      status: 200,
      body: { available: false },
    });
    expect(f.exeDev.calls.filter((call) => call.operation === "listPools")).toEqual([]);
  });
});
