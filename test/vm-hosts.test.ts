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
  vmHostSlots,
  type VmHostView,
} from "../src/vm-hosts";
import { hostIssueVmSize } from "../src/vm-hosts/slots";
import type { WorkspacePrincipal } from "../src/workspace";
import { withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const GIB = 1024 ** 3;
const GOLDBOX = { cpuCount: 20, memoryTotalBytes: 121 * GIB };
const DEFAULTS = {
  vmVcpus: 2,
  vmMemoryGb: 4,
  vmDiskGb: 30,
  reserveVcpus: 4,
  reserveMemoryGb: 8,
  slotCap: null,
};
const RUNNER = "01JRRNNER0000000000000000A";
const url = `http://127.0.0.1:8787/api/runners/${RUNNER}/vm-host`;

test("goldbox with the default size runs 8 issue VMs, decided by CPUs", () => {
  expect(vmHostSlots(GOLDBOX, DEFAULTS)).toEqual({ slots: 8, reason: "cpu" });
  expect(vmHostSlots(GOLDBOX, { ...DEFAULTS, vmVcpus: 4, vmMemoryGb: 8 })).toEqual({
    slots: 4,
    reason: "cpu",
  });
});

test("memory, the cap and missing metrics decide the slots", () => {
  expect(vmHostSlots(GOLDBOX, { ...DEFAULTS, vmMemoryGb: 32 })).toEqual({
    slots: 3,
    reason: "memory",
  });
  expect(vmHostSlots(GOLDBOX, { ...DEFAULTS, slotCap: 3 })).toEqual({ slots: 3, reason: "cap" });
  expect(vmHostSlots({ cpuCount: 2, memoryTotalBytes: 4 * GIB }, DEFAULTS)).toEqual({
    slots: 0,
    reason: "cpu",
  });
  expect(vmHostSlots({ cpuCount: null, memoryTotalBytes: null }, DEFAULTS)).toEqual({
    slots: 0,
    reason: "unknown",
  });
});

test("the thin pool limits slots to its size less 20%, counting each VM's memory snapshot", () => {
  expect(vmHostSlots({ ...GOLDBOX, poolBytes: 200 * GIB }, DEFAULTS)).toEqual({
    slots: 4,
    reason: "disk",
  });
  expect(vmHostSlots({ ...GOLDBOX, poolBytes: 340 * GIB }, DEFAULTS)).toEqual({
    slots: 8,
    reason: "cpu",
  });
  expect(vmHostSlots({ ...GOLDBOX, poolBytes: 200 * GIB }, { ...DEFAULTS, slotCap: 2 })).toEqual({
    slots: 2,
    reason: "cap",
  });
  expect(vmHostSlots({ ...GOLDBOX, poolBytes: 20 * GIB }, DEFAULTS)).toEqual({
    slots: 0,
    reason: "disk",
  });
});

test.each([
  [3, 5, 4, 8],
  [2, 4, 2, 4],
  [3, 14, 4, 16],
  [4, 16, 4, 16],
  [20, 40, 32, 64],
  [32, 100, 32, 128],
])("%i vCPU and %i GB round independently to %i vCPU and %i GB", (vcpus, memoryGb, cpu, memory) => {
  expect(hostIssueVmSize({ vcpus, memoryGb, diskGb: 30.5, packages: [] }, DEFAULTS)).toEqual({
    vcpus: cpu,
    memoryGb: memory,
    diskGb: 31,
  });
});

test("requests beyond the standard CPU, memory or disk limits do not fit", () => {
  const host = { cpuCount: 128, memoryTotalBytes: 512 * GIB };
  const largest = { vcpus: 32, memoryGb: 128, diskGb: 500, packages: [] };
  expect(MICROVM_SIZES.vcpus.at(-1)).toBe(largest.vcpus);
  expect(MICROVM_SIZES.memoryGb.at(-1)).toBe(largest.memoryGb);
  expect(vmHostFits(host, DEFAULTS, largest, [])).toBe(true);
  for (const spec of [
    { ...largest, vcpus: 33, memoryGb: 8 },
    { ...largest, vcpus: 8, memoryGb: 129 },
    { ...largest, diskGb: 500.1 },
  ]) {
    expect(vmHostFits(host, DEFAULTS, spec, [])).toBe(false);
  }
});

test("host capacity counts rounded resources for both requested and live VMs", () => {
  const host = { cpuCount: 11, memoryTotalBytes: 23 * GIB };
  const spec = { vcpus: 3, memoryGb: 5, diskGb: null, packages: [] };
  expect(vmHostFits(host, DEFAULTS, spec, [])).toBe(true);
  expect(vmHostFits(host, DEFAULTS, spec, [{ spec }])).toBe(false);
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

function call(
  db: Db,
  method: string,
  role = "admin",
  body?: unknown,
  workspaceId = "acme",
  userId = "ada",
) {
  return handleVmHostRequest(
    new Request(url, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }),
    { db, principal: principal(role, workspaceId, userId), now: () => 5 },
  ) as Promise<Response>;
}

test("an admin sets up a VM host, reads its slots and removes it", async () => {
  const db = await store();
  const before = (await (await call(db, "GET")).json()) as VmHostView;
  expect(before).toMatchObject({ vmHost: false, cpuCount: null, slots: { reason: "unknown" } });

  await db.run((q) => recordRunnerHostStatusSteps(q, RUNNER, GOLDBOX, 1));
  const saved = await call(db, "PUT", "admin", { vmVcpus: 4, vmMemoryGb: 8 });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({
    runnerId: RUNNER,
    vmHost: true,
    settings: { ...DEFAULTS, vmVcpus: 4, vmMemoryGb: 8 },
    cpuCount: 20,
    memoryTotalBytes: 121 * GIB,
    slots: { slots: 4, reason: "cpu" },
  });
  const capped = (await (await call(db, "PUT", "admin", { slotCap: 3 })).json()) as VmHostView;
  expect(capped.slots).toEqual({ slots: 3, reason: "cap" });

  const removed = (await (await call(db, "DELETE")).json()) as VmHostView;
  expect(removed).toMatchObject({ vmHost: false, settings: DEFAULTS });
  const audit = await db.run((q) => listWorkspaceAuditSteps(q, "acme", Number.MAX_SAFE_INTEGER));
  expect(JSON.stringify(audit)).toContain(`Removed VM host ${RUNNER}`);
  expect(JSON.stringify(audit)).toContain(`Set VM host ${RUNNER}: 4 vCPU, 8 GB memory`);
});

test("members are refused, out-of-range values are refused and other workspaces see nothing", async () => {
  const db = await store();
  for (const method of ["GET", "PUT", "DELETE"])
    expect((await call(db, method, "member", { vmVcpus: 2 })).status).toBe(403);
  for (const body of [
    { vmVcpus: 0 },
    { vmVcpus: 33 },
    { vmMemoryGb: 129 },
    { vmDiskGb: 9 },
    { reserveVcpus: -1 },
    { reserveMemoryGb: 257 },
    { slotCap: 0 },
    { slotCap: 65 },
    { vmVcpus: 2.5 },
    { vmVcpus: "4" },
    { cores: 4 },
    [],
  ]) {
    const response = await call(db, "PUT", "admin", body);
    expect(response.status).toBe(400);
  }
  expect((await call(db, "GET")).status).toBe(200);
  expect((await call(db, "GET", "admin", undefined, "other")).status).toBe(404);
  expect((await call(db, "POST")).status).toBe(405);
});

test("only an admin's own idle runner becomes a VM host; any admin resizes one", async () => {
  const db = await store();
  const refused = await call(db, "PUT", "admin", {}, "acme", "grace");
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
  const busy = await call(db, "PUT", "admin", {});
  expect(busy.status).toBe(409);
  expect(await busy.json()).toEqual({
    error: "Wait for this runner's work to finish, or drain it first",
  });
  await db.run((q) => q.exec(q.orm.update(q.t.runnerWork).set({ endedAt: 1 })));

  expect((await call(db, "PUT", "admin", {})).status).toBe(200);
  const resized = await call(db, "PUT", "admin", { vmVcpus: 4 }, "acme", "grace");
  expect(resized.status).toBe(200);
  expect(((await resized.json()) as VmHostView).settings.vmVcpus).toBe(4);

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
  expect(audit).toContain(`Refused VM host ${RUNNER}: Only your own idle runner`);
  expect(audit).toContain(`Refused VM host ${RUNNER}: Wait for this runner's work`);
  expect(audit).toContain(`Refused VM host ${RUNNER}: Delete this host's issue VMs`);
});
