import { releaseNetworkIssueVmHoldsSteps } from "../src/db";
import { testNetwork } from "./network-fixture";
import { readAlerts } from "../src/alerts";
import { networkSchema, type NetworkAddressState } from "../src/network";
import { tailscalePlugin } from "./network-fixture";
import { createVmProviderChecks, vmPluginPageChecks } from "../src/vm-provider-checks";
import { fakeBoatAdapter } from "./fake-boat-plugin";
import { createExeDevVmPlugin } from "../packages/plugin-exe-dev/src/plugin";
import { listing, testOwnVms } from "./vm-providers";
import { afterEach, expect, test } from "bun:test";
import { activeIssueVmProviderHoldsSteps, vmProviderCheckSteps, type IssueVm } from "../src/db";
import {
  createIssueVmDrivers,
  createIssueVmNetworkCheck,
  createIssueVmSweep,
  issueVmAdmissionSteps,
  issueVmPlacementSteps,
} from "../src/issue-vm";
import { createFakeBoat, createFakeBootstrap, type NetworkJoinFailure } from "../src/provisioning";
import { createFakeExeDev } from "./fake-exe-dev";
import { insertWorkItem, seed, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const REFUSED = "tailnet: the Tailscale auth key is expired or revoked.";

type WorldOptions = {
  forgetNetworkMachine?: (vmId: string) => Promise<unknown>;
  checkNetwork?: (provider: string) => Promise<void>;
  network?: string;
};

async function world({ forgetNetworkMachine, checkNetwork, network }: WorldOptions = {}) {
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
    ...(forgetNetworkMachine ? { forgetNetworkMachine } : {}),
    checkNetwork: (provider) => (checkNetwork ? checkNetwork(provider) : Promise.resolve()),
  });
  const sweep = createIssueVmSweep(db, { drivers: { boat: driver! } });
  const place = (itemId: string) =>
    db.transaction((q) =>
      issueVmPlacementSteps(q, {
        workspaceId: "ws",
        memberUserId: "owner",
        itemId,
        repository: listing("boat"),
        providers: ["boat"],
        now: Date.now(),
      }),
    );
  const vms = () =>
    db.run((q) => q.all(q.orm.select().from(q.t.issueVm).orderBy(q.t.issueVm.id))) as Promise<
      IssueVm[]
    >;
  const holds = () => db.run((q) => activeIssueVmProviderHoldsSteps(q, "ws", Date.now()));
  testNetwork(db, "test-network", network);
  const check = async () =>
    (await db.run((q) => vmProviderCheckSteps(q, "network:tailscale")))?.state;
  const creates = () => boat.calls.filter(({ operation }) => operation === "createVm").length;
  const refuse = (join: NetworkJoinFailure | "unreachable" = "rejected") =>
    bootstrap.fail("joinNetwork", REFUSED, 1, join);
  return { db, boat, driver: driver!, sweep, place, vms, holds, check, refuse, creates };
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
    wait: expect.stringMatching(
      /^Waiting for an issue VM: \.agents\/paws\.yaml allows only Boat\. VMs at Boat can't reach this Paws\. Tailscale network: paws-\w+: tailnet: the Tailscale auth key is expired or revoked\. Paws tries again within 30 minutes$/,
    ),
    why: { code: "listed_providers" },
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

test("releasing a network provider hold lets placement resume, so the waiting item gets a new VM", async () => {
  const w = await world();
  w.refuse();
  await w.place("PAS-1");
  await w.sweep();
  await w.sweep();
  expect(await w.vms()).toHaveLength(1);
  await w.db.run((q) => releaseNetworkIssueVmHoldsSteps(q));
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
  const w = await world({
    async forgetNetworkMachine(vmId) {
      forgotten.push(vmId);
      if (fail) throw new Error("tailnet unreachable");
    },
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

test("one VM that can't reach Paws pauses its provider, and the alert names the network and the reason", async () => {
  const w = await world();
  w.refuse("unreachable");
  await w.place("PAS-1");
  await w.sweep();
  await w.place("PAS-2");
  await w.sweep();
  expect(w.creates()).toBe(1);
  const alerts = await readAlerts(w.db, Date.now(), undefined, "ws");
  expect(alerts.find(({ id }) => id === "issue_vm_provider_refused:boat")).toMatchObject({
    title: "VMs at boat can't reach this Paws",
    detail: expect.stringMatching(
      /^Tailscale network: .*revoked\. Paws creates no boat VMs until /,
    ),
  });
  expect(
    await w.db.transaction((q) =>
      issueVmAdmissionSteps(q, {
        ...{ workspaceId: "ws", memberUserId: "owner", provider: "host", at: Date.now() },
      }),
    ),
  ).toEqual({ ok: true });
});

type Row = { state: "working" | "limited" | "rejected" | "unreachable"; message: string } | null;

/* Why: The same check as in Paws, on a network whose answers the test sets. */
async function checkedWorld(
  options: {
    url?: string;
    listed?: string[];
    plugin?: boolean;
    resolve?: (host: string) => Promise<readonly string[]>;
  } = {},
) {
  let address: NetworkAddressState = {
    ...{ ready: true, url: "http://paws.example.ts.net:8791", message: null },
  };
  let key: Row = { state: "working", message: "Tailscale accepted the key." };
  let asked = 0;
  let clock = Date.now();
  const w = await world({
    checkNetwork: (provider) => check(provider),
    network: options.plugin === false ? "direct" : "tailscale",
  });
  const checks = createVmProviderChecks({
    ...{ db: w.db, home: "unused", now: () => clock },
    networkRevision: async () => "saved",
    checks: {
      "network:tailscale": async () => {
        asked += 1;
        return key && { ...key, facts: [{ name: "key", text: key.message, level: "ok" as const }] };
      },
    },
  });
  const network = { ...tailscalePlugin(() => "tskey-auth-fake"), check: async () => null };
  const check = createIssueVmNetworkCheck({
    store: w.db,
    source: {
      publicUrl: options.url ?? "https://paws.example.com",
      ...(options.plugin === false ? {} : { network, networkAddress: () => address }),
    },
    direct: networkSchema.parse({ direct: { private: options.listed ?? [] } }).direct,
    checks,
    now: () => clock,
    resolve: options.resolve ?? (async () => ["203.0.113.10"]),
  });
  const start = async (itemId = "PAS-1") => {
    await w.place(itemId);
    await w.sweep();
  };
  const [[, checkNow] = []] = vmPluginPageChecks(checks, w.db);
  return {
    ...w,
    start,
    check,
    checkNow: () => checkNow!("ws", new AbortController().signal),
    asked: () => asked,
    tick: (ms: number) => (clock += ms),
    stop: (message: string) => (address = { ready: false, url: null, message }),
    answer: (row: Row) => (key = row),
  };
}

test("with Tailscale stopped, Paws asks for no VM and the item says what to fix", async () => {
  const w = await checkedWorld();
  w.stop("Tailscale isn't running on this computer. Run `tailscale up`.");
  await w.start();
  await w.start();
  expect(w.creates()).toBe(0);
  expect(await w.vms()).toEqual([
    expect.objectContaining({ state: "failed", deletedAt: expect.any(Number), runnerId: null }),
  ]);
  expect(await w.place("PAS-2")).toEqual({
    wait: "Waiting for an issue VM: .agents/paws.yaml allows only Boat. VMs at Boat can't reach this Paws. Tailscale network: Tailscale isn't running on this computer. Run `tailscale up`. Paws tries again within 30 minutes",
    why: { code: "listed_providers" },
  });
});

test("a refused key creates no VM, and a passing Check now ends the pause", async () => {
  const w = await checkedWorld();
  w.answer({ state: "rejected", message: "Tailscale refused the key." });
  await w.start();
  expect(w.creates()).toBe(0);
  expect(await w.holds()).toEqual([
    expect.objectContaining({
      status: 0,
      message: "Tailscale network: Tailscale refused the key.",
    }),
  ]);
  w.tick(31_000);
  await w.checkNow();
  expect(await w.holds()).toHaveLength(1);
  w.answer({ state: "limited", message: "Tailscale accepted the key." });
  w.tick(31_000);
  await w.checkNow();
  expect(await w.holds()).toEqual([]);
  await w.start();
  expect(w.creates()).toBe(1);
});

test("a good key is asked for once in 10 minutes, and VMs created together share the answer", async () => {
  const w = await checkedWorld();
  await Promise.all([w.check("boat"), w.check("boat")]);
  await w.check("boat");
  expect(w.asked()).toBe(1);
  w.tick(10 * 60_000);
  await w.check("boat");
  expect(w.asked()).toBe(2);
});

test("a key that only a VM's join can test creates a VM", async () => {
  const w = await checkedWorld();
  w.answer(null);
  await w.start();
  expect(w.creates()).toBe(1);
});

test("waking a VM doesn't check the network", async () => {
  const w = await checkedWorld();
  await w.start();
  const [vm] = await w.vms();
  const call = { generation: vm!.generation, signal: new AbortController().signal };
  await w.driver.sleep(vm!.id, call);
  w.stop("Tailscale isn't running on this computer.");
  await w.driver.wake(vm!.id, call);
  await expect(w.driver.create(vm!.id, call)).rejects.toThrow("isn't running");
});

const HOME = "https://paws.home.example";
test.each([
  ["a public address", { url: "https://203.0.113.7" }, true],
  ["a public name", { url: HOME }, true],
  ["a private address", { url: "http://192.168.1.5:8789" }, false],
  ["a private IPv6 address", { url: "http://[fd12::5]:8789" }, false],
  ["a VPN address", { url: "http://100.70.1.5:8789" }, false],
  ["this computer's own address", { url: "http://127.0.0.1:8787" }, false],
  ["a listed private address", { url: "http://10.8.0.5:8789", listed: ["10.8.0.0/24"] }, true],
  ["a listed name", { url: "http://paws.wg.example", listed: ["*.wg.example"] }, true],
  ["a name with only private addresses", { url: HOME, resolve: async () => ["10.1.2.3"] }, false],
  [
    "a name in a listed network",
    { url: HOME, listed: ["10.1.0.0/16"], resolve: async () => ["10.1.2.3"] },
    true,
  ],
  [
    "a name with a public address too",
    { url: HOME, resolve: async () => ["10.1.2.3", "203.0.113.7"] },
    true,
  ],
  [
    "a name this computer can't look up",
    { url: HOME, resolve: () => Promise.reject(new Error("ENOTFOUND")) },
    true,
  ],
] as const)("Direct with %s", async (_name, options, works) => {
  const w = await checkedWorld({
    ...options,
    listed: "listed" in options ? [...options.listed] : [],
    plugin: false,
  });
  await w.start();
  expect(w.creates()).toBe(works ? 1 : 0);
  if (!works)
    expect((await w.holds())[0]?.message).toStartWith(
      "Direct network: PAWS_PUBLIC_URL has the private address ",
    );
});
