import { afterEach, expect, test } from "bun:test";
import {
  insertIssueVmSteps,
  listWorkspaceAuditSteps,
  recordRunnerHostStatusSteps,
  type Db,
} from "../src/db";
import {
  handleVmHostRequest,
  MICROVM_SIZES,
  vmHostFits,
  vmHostRoom,
  type VmHostView,
} from "../src/vm-hosts";
import { hostIssueVmSize } from "../src/vm-hosts/slots";
import type { WorkspacePrincipal } from "../src/workspace";
import { withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const GIB = 1024 ** 3;
const GOLDBOX = { cpuCount: 20, memoryTotalBytes: 121 * GIB };
const RUNNER = "01JRRNNER0000000000000000A";
const url = `http://127.0.0.1:8787/api/runners/${RUNNER}/vm-host`;

test.each([
  [3, 5, 4, 8],
  [2, 4, 2, 4],
  [3, 14, 4, 16],
  [4, 16, 4, 16],
  [20, 40, 32, 64],
  [32, 100, 32, 128],
])("%i vCPU and %i GB round independently to %i vCPU and %i GB", (vcpus, memoryGb, cpu, memory) => {
  expect(hostIssueVmSize({ vcpus, memoryGb, diskGb: 30.5 })).toEqual({
    vcpus: cpu,
    memoryGb: memory,
    diskGb: 31,
  });
});

test("a repository that asks for no disk gets 30 GB, and a small request at least 10 GB", () => {
  const spec = { vcpus: 2, memoryGb: 4, packages: [] };
  expect(hostIssueVmSize({ ...spec, diskGb: null })?.diskGb).toBe(30);
  expect(hostIssueVmSize({ ...spec, diskGb: 3 })?.diskGb).toBe(10);
});

test("requests beyond the standard CPU, memory or disk limits do not fit", () => {
  const host = { cpuCount: 128, memoryTotalBytes: 512 * GIB };
  const largest = { vcpus: 32, memoryGb: 128, diskGb: 500, packages: [] };
  expect(MICROVM_SIZES.vcpus.at(-1)).toBe(32);
  expect(MICROVM_SIZES.memoryGb.at(-1)).toBe(128);
  expect(vmHostFits(host, largest, [])).toBe(true);
  for (const spec of [
    { ...largest, vcpus: 33, memoryGb: 8 },
    { ...largest, vcpus: 8, memoryGb: 129 },
    { ...largest, diskGb: 500.1 },
  ]) {
    expect(vmHostFits(host, spec, [])).toBe(false);
  }
});

test("host capacity counts rounded resources for both requested and live VMs", () => {
  const host = { cpuCount: 11, memoryTotalBytes: 23 * GIB };
  const spec = { vcpus: 3, memoryGb: 5, diskGb: null, packages: [] };
  expect(vmHostFits(host, spec, [])).toBe(true);
  expect(vmHostFits(host, spec, [{ spec }])).toBe(false);
});

test("a host keeps 4 vCPUs and 8 GB, and runs nothing until it reports its machine", () => {
  const spec = { vcpus: 16, memoryGb: 64, diskGb: null, packages: [] };
  const machine = { cpuCount: 20, memoryTotalBytes: 72 * GIB };
  expect(vmHostRoom(machine)).toEqual({ vcpus: 16, memoryGb: 64 });
  expect(vmHostFits(machine, spec, [])).toBe(true);
  expect(vmHostFits({ ...machine, cpuCount: 19 }, spec, [])).toBe(false);
  expect(vmHostFits({ ...machine, memoryTotalBytes: 72 * GIB - 1 }, spec, [])).toBe(false);
  expect(vmHostFits({ ...machine, cpuCount: null }, spec, [])).toBe(false);
  expect(vmHostFits({ ...machine, memoryTotalBytes: null }, spec, [])).toBe(false);
});

test("a host runs at most 254 VMs, one for each subnet", () => {
  const host = { cpuCount: 1_024, memoryTotalBytes: 4_096 * GIB };
  const spec = { vcpus: 2, memoryGb: 4, diskGb: null, packages: [] };
  const live = (count: number) => Array.from({ length: count }, () => ({ spec: null }));
  expect(vmHostFits(host, spec, live(253))).toBe(true);
  expect(vmHostFits(host, spec, live(254))).toBe(false);
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function store(): Promise<Db> {
  const { db, close } = await tempStore();
  cleanups.push(close);
  await withoutForeignKeys(db);
  await db.run((q) =>
    q.exec(
      q.orm.insert(q.t.runner).values({
        id: RUNNER,
        workspaceId: "acme",
        ownerUserId: "ada",
        name: "goldbox",
        status: "active",
        createdAt: 0,
      }),
    ),
  );
  return db;
}

const principal = (role: string, workspaceId = "acme", userId = "ada") =>
  ({ workspaceId, userId, role, authenticatedAt: 0, teamIds: [] }) as WorkspacePrincipal;

function call(db: Db, method: string, role = "admin", workspaceId = "acme", userId = "ada") {
  return handleVmHostRequest(new Request(url, { method }), {
    db,
    principal: principal(role, workspaceId, userId),
    now: () => 5,
  }) as Promise<Response>;
}

test("an admin sets up a VM host, reads its machine and removes it", async () => {
  const db = await store();
  const before = (await (await call(db, "GET")).json()) as VmHostView;
  expect(before).toMatchObject({ vmHost: false, cpuCount: null });

  await db.run((q) => recordRunnerHostStatusSteps(q, RUNNER, GOLDBOX, 1));
  const saved = await call(db, "PUT");
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({
    runnerId: RUNNER,
    vmHost: true,
    cpuCount: 20,
    memoryTotalBytes: 121 * GIB,
  });

  const removed = (await (await call(db, "DELETE")).json()) as VmHostView;
  expect(removed).toMatchObject({ vmHost: false });
  const audit = await db.run((q) => listWorkspaceAuditSteps(q, "acme", Number.MAX_SAFE_INTEGER));
  expect(JSON.stringify(audit)).toContain(`Removed VM host ${RUNNER}`);
  expect(JSON.stringify(audit)).toContain(`Set VM host ${RUNNER}`);
});

test("members are refused and other workspaces see nothing", async () => {
  const db = await store();
  for (const method of ["GET", "PUT", "DELETE"])
    expect((await call(db, method, "member")).status).toBe(403);
  expect((await call(db, "GET")).status).toBe(200);
  expect((await call(db, "GET", "admin", "other")).status).toBe(404);
  expect((await call(db, "POST")).status).toBe(405);
});

test("only an admin's own idle runner becomes a VM host, and doing it twice changes nothing", async () => {
  const db = await store();
  const refused = await call(db, "PUT", "admin", "acme", "grace");
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "Only your own idle runner can become a VM host" });
  expect(((await (await call(db, "GET")).json()) as VmHostView).vmHost).toBe(false);

  await db.run((q) =>
    q.exec(
      q.orm.insert(q.t.runnerWork).values({
        runId: "run-1",
        runnerId: RUNNER,
        workspaceId: "acme",
        generation: 1,
        runnerFence: 0,
        commandId: "command-1",
        leaseUntil: Number.MAX_SAFE_INTEGER,
      }),
    ),
  );
  const busy = await call(db, "PUT");
  expect(busy.status).toBe(409);
  expect(await busy.json()).toEqual({
    error: "Wait for this runner's work to finish, or drain it first",
  });
  await db.run((q) => q.exec(q.orm.update(q.t.runnerWork).set({ endedAt: 1 })));

  expect((await call(db, "PUT")).status).toBe(200);
  const again = await call(db, "PUT", "admin", "acme", "grace");
  expect(again.status).toBe(200);
  expect(((await again.json()) as VmHostView).vmHost).toBe(true);

  await db.run((q) =>
    insertIssueVmSteps(q, {
      workspaceId: "acme",
      itemId: "item-1",
      memberUserId: "ada",
      provider: "host",
      hostRunnerId: RUNNER,
      now: 1,
    }),
  );
  expect((await call(db, "DELETE")).status).toBe(409);
  expect(((await (await call(db, "GET")).json()) as VmHostView).vmHost).toBe(true);

  const audit = JSON.stringify(
    await db.run((q) => listWorkspaceAuditSteps(q, "acme", Number.MAX_SAFE_INTEGER)),
  );
  expect(audit.split(`Set VM host ${RUNNER}`)).toHaveLength(2);
  expect(audit).toContain(`Refused VM host ${RUNNER}: Only your own idle runner`);
  expect(audit).toContain(`Refused VM host ${RUNNER}: Wait for this runner's work`);
  expect(audit).toContain(`Refused VM host ${RUNNER}: Delete this host's issue VMs`);
});
