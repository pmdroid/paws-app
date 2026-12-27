import { fakeBoatAdapter } from "./fake-boat-plugin";
import { createExeDevVmPlugin } from "../packages/plugin-exe-dev/src/plugin";
import { testOwnVms } from "./vm-providers";
import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { activeIssueVmProviderHoldsSteps, vmProviderCheckSteps, type IssueVm } from "../src/db";
import {
  createIssueVmDrivers,
  createIssueVmSweep,
  issueVmAdmissionSteps,
  issueVmPlacementSteps,
} from "../src/issue-vm";
import { createFakeBoat, createFakeBootstrap, type TailnetJoinFailure } from "../src/provisioning";
import { createFakeExeDev } from "./fake-exe-dev";
import { handleRunnerVmKeysSettingsRequest } from "../src/settings";
import { tempHome } from "./helpers";
import { insertWorkItem, seed, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const REFUSED = "tailnet: the Tailscale auth key is expired or revoked.";

async function world(forgetTailnetDevice?: (vmId: string) => Promise<unknown>) {
  const { db, close } = await tempStore();
  closers.push(close);
  await withoutForeignKeys(db);
  await insertWorkItem(db, "PAS-1");
  await insertWorkItem(db, "PAS-2");
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: "owner",
        linearUserId: "owner",
        name: "Owner",
        email: "o@example.invalid",
      }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "ws",
        userId: "owner",
        role: "member",
        source: "linear",
        active: 1,
        checkedAt: 0,
      }),
  );
  const bootstrap = createFakeBootstrap({ tailnet: "joined" });
  const boat = createFakeBoat();
  const { boat: driver } = createIssueVmDrivers(db, undefined, {
    ...testOwnVms({
      exeDev: createExeDevVmPlugin(createFakeExeDev(), () => false).adapter,
      boat: fakeBoatAdapter(boat),
    }),

    readToken: () => "fake-key",
    bootstrap: async () => bootstrap,
    clock: { now: Date.now, sleep: async () => undefined },
    ...(forgetTailnetDevice ? { forgetTailnetDevice } : {}),
  });
  const sweep = createIssueVmSweep(db, { drivers: { boat: driver! } });
  const place = (itemId: string) =>
    db.transaction((q) =>
      issueVmPlacementSteps(q, {
        workspaceId: "ws",
        memberUserId: "owner",
        itemId,
        repository: { kind: "none" },
        providers: ["boat"],
        now: Date.now(),
      }),
    );
  const vms = () =>
    db.run((q) => q.all(q.orm.select().from(q.t.issueVm).orderBy(q.t.issueVm.id))) as Promise<
      IssueVm[]
    >;
  const holds = () => db.run((q) => activeIssueVmProviderHoldsSteps(q, "ws", Date.now()));
  const check = async () => (await db.run((q) => vmProviderCheckSteps(q, "tailscale")))?.state;
  const refuse = (join: TailnetJoinFailure = "rejected") =>
    bootstrap.fail("joinTailnet", REFUSED, 1, join);
  return { db, boat, driver: driver!, sweep, place, vms, holds, check, refuse };
}

test("a refused tailnet join holds the provider, so another item waits without a new VM", async () => {
  const w = await world();
  w.refuse();
  await w.place("PAS-1");
  await w.sweep();
  expect(await w.holds()).toEqual([
    expect.objectContaining({
      provider: "boat",
      status: 0,
      message: expect.stringContaining("expired or revoked"),
    }),
  ]);
  const admission = await w.db.transaction((q) =>
    issueVmAdmissionSteps(q, {
      workspaceId: "ws",
      memberUserId: "owner",
      provider: "boat",
      at: Date.now(),
    }),
  );
  expect(admission).toMatchObject({ ok: false, reason: "provider_hold" });
  expect(await w.place("PAS-2")).toEqual({
    wait: "Waiting for an issue VM: boat refused to create VMs. Paws tries again within 30 minutes",
  });
  await w.sweep();
  expect(await w.vms()).toEqual([expect.objectContaining({ itemId: "PAS-1", state: "failed" })]);
  expect(w.boat.sandboxes.size).toBe(0);
});

test("the Tailscale check reads rejected after a refused join and working after a join", async () => {
  const w = await world();
  w.refuse();
  await w.place("PAS-1");
  await w.sweep();
  expect(await w.check()).toBe("rejected");
  await w.place("PAS-2");
  expect(await w.vms()).toHaveLength(1);
  await w.db.run((q) => q.exec(q.orm.delete(q.t.issueVmProviderHold)));
  await w.place("PAS-2");
  await w.sweep();
  expect(await w.check()).toBe("working");
});

test("saving a Tailscale auth key clears the hold, so the waiting item gets a new VM", async () => {
  const w = await world();
  w.refuse();
  await w.place("PAS-1");
  await w.sweep();
  await w.sweep();
  expect(await w.vms()).toHaveLength(1);
  const home = tempHome();
  closers.push(() => rmSync(home, { recursive: true, force: true }));
  const saved = await handleRunnerVmKeysSettingsRequest(
    new Request("http://127.0.0.1:8787/api/settings/runner-vm-keys", {
      method: "PUT",
      headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
      body: JSON.stringify({ tailscale: "tskey-auth-new" }),
    }),
    { home, csrfToken: "csrf", role: "admin", store: w.db, audit: async () => undefined },
  );
  expect(saved?.status).toBe(200);
  expect(await w.holds()).toEqual([]);
  await w.place("PAS-1");
  await w.sweep();
  const vms = await w.vms();
  expect(vms).toHaveLength(2);
  expect(vms[1]).toMatchObject({ itemId: "PAS-1", state: "awake" });
});

test.each(["unapproved", "failed"] as const)("a %s tailnet join records no hold", async (join) => {
  const w = await world();
  w.refuse(join);
  await w.place("PAS-1");
  await w.sweep();
  expect(await w.holds()).toEqual([]);
});

test("three start attempts while the key is refused create one issue VM", async () => {
  const w = await world();
  w.refuse();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await w.place("PAS-1");
    await w.sweep();
  }
  expect(await w.vms()).toHaveLength(1);
  expect(w.boat.calls.filter(({ operation }) => operation === "createVm")).toHaveLength(1);
});

test("deleting an issue VM removes its tailnet device, and a tailnet error does not undo the delete", async () => {
  const forgotten: string[] = [];
  let fail = false;
  const w = await world(async (vmId) => {
    forgotten.push(vmId);
    if (fail) throw new Error("tailnet unreachable");
  });
  await w.place("PAS-1");
  await w.sweep();
  const [vm] = await w.vms();
  expect(vm).toMatchObject({ state: "awake" });
  const call = { generation: vm!.generation, signal: new AbortController().signal };
  await w.driver.delete(vm!.id, call);
  expect(forgotten).toEqual([vm!.id]);
  expect(w.boat.sandboxes.size).toBe(0);
  fail = true;
  await w.place("PAS-2");
  await w.sweep();
  const second = (await w.vms()).find((row) => row.itemId === "PAS-2")!;
  await w.driver.delete(second.id, { generation: second.generation, signal: call.signal });
  expect(forgotten).toEqual([vm!.id, second.id]);
});
