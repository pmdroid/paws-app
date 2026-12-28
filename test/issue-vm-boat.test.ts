import { describe, expect, test } from "bun:test";
import { BOAT_PREPARE_COMMAND, boatVmDefinition } from "../packages/plugin-boat/src/plugin";
import { fakeBoatAdapter } from "./fake-boat-plugin";
import {
  IssueVmLifecycleError,
  createPreparedIssueVms,
  createStartQueue,
  ISSUE_VM_SLEEP_CHECK,
} from "../src/issue-vm";
import {
  ACCOUNT_HOMES_TMPFS_COMMAND,
  ISSUE_SWAP_COMMAND,
  createFakeBoat,
  createFakeBootstrap,
  ProvisioningError,
  type FakeBoatOptions,
} from "../src/provisioning";

const SIZE = { cpu: 8, memoryGb: 16 };

function setup(
  boatOptions: FakeBoatOptions = {},
  startsPerMinute = 10,
  maxWaitMs?: number,
  verifyInbound?: (name: string) => Promise<void>,
) {
  let now = 1_000_000;
  const clock = {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
  const ids = new Map<string, string>();
  const boat = createFakeBoat({
    now: clock.now,
    lookup: (name) => ids.get(name) ?? null,
    ...boatOptions,
  });
  const bootstrap = createFakeBootstrap();
  const queue = createStartQueue({
    startsPerMinute,
    clock,
    ...(maxWaitMs === undefined ? {} : { maxWaitMs }),
  });
  const vms = createPreparedIssueVms({
    provider: "boat",
    deletedOnStop: boatVmDefinition.vm?.deletedOnStop,
    adapter: fakeBoatAdapter(boat, verifyInbound),
    bootstrap,
    queue,
    readToken: () => "boat_fake-key",
    rememberedId: async (name) => ids.get(name) ?? null,
    remember: (name, id) => {
      ids.set(name, id);
    },
    clock,
  });
  const minted: number[] = [];
  const mintToken = async () => `token-${minted.push(now)}`;
  const create = (name: string, snapshot: string | null = "paws-issue-vm") =>
    vms.create({ name, key: `key-${name}`, snapshot, size: SIZE, mintToken });
  return { boat, bootstrap, queue, vms, create, minted, now: () => now };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

describe("boat issue VMs", () => {
  test("without a snapshot, the VM starts from boat's base image and installs the runner", async () => {
    const { boat, bootstrap, create } = setup();
    expect(await create("pas-1-vm", null)).toMatchObject({ runnerId: "runner-pas-1-vm" });
    expect(boat.sandboxes.get("pas-1-vm")).toMatchObject({ from: null, state: "ready" });
    expect(bootstrap.calls.map((call) => call.step)).toEqual([
      "startInstall",
      "installStatus",
      "installStatus",
      "stageToken",
      "joinNetwork",
      "enroll",
      "startRunner",
    ]);
  });

  test.each([
    null,
    "boat refused to close inbound access for pas-1-vm: the plan has no network controls.",
  ])(
    "create closes inbound access before guest setup and after starting the runner (refusal: %s)",
    async (refusal) => {
      const seen: string[][] = [];
      const { boat, bootstrap, create } = setup({
        closeInbound: () => {
          seen.push(bootstrap.calls.map((call) => call.step));
          if (refusal !== null)
            throw new ProvisioningError("closeInbound", "unauthorized", refusal, 403);
        },
      });
      const created = await rejection(create("pas-1-vm"));
      expect(seen[0]).toEqual([]);
      const closeCalls = boat.calls.filter((call) => call.operation === "closeInbound");
      if (refusal === null) {
        expect(seen).toHaveLength(2);
        expect(seen[1]?.at(-1)).toBe("startRunner");
        expect(closeCalls).toHaveLength(2);
      } else {
        expect(seen).toHaveLength(1);
        expect(closeCalls).toHaveLength(1);
      }
      if (refusal === null) expect(created).toBeNull();
      else expect((created as Error).message).toBe(refusal);
    },
  );

  test("the plugin does not install or mint enrollment when inbound protection is refused", async () => {
    const world = setup({
      closeInbound: () => {
        throw new ProvisioningError("closeInbound", "unauthorized", "Firewall denied.", 403);
      },
    });
    await expect(world.create("pas-1-vm")).rejects.toThrow("Firewall denied.");
    expect(world.bootstrap.calls).toEqual([]);
    expect(world.minted).toEqual([]);
  });

  test("the issue driver invokes the Boat plugin bootstrap with host-owned installer callbacks", async () => {
    const world = setup();
    const stages: string[] = [];
    const result = await world.vms.create({
      name: "boat-plugin-issue",
      key: "boat-plugin-issue-key",
      snapshot: null,
      size: SIZE,
      mintToken: async () => "fixture",
      reporter: { report: async (event) => void stages.push(event.stage) },
    });
    expect(result.runnerId).toBe("runner-boat-plugin-issue");
    expect(stages).toContain("installing_runner");
    expect(stages.at(-1)).toBe("waiting_for_runner");
    expect(stages).not.toContain("ready");
    expect(world.bootstrap.calls.map((call) => call.step)).toEqual([
      "startInstall",
      "installStatus",
      "installStatus",
      "stageToken",
      "joinNetwork",
      "enroll",
      "startRunner",
    ]);
  });

  test("an issue gets a VM from the snapshot, sleeps, wakes and is deleted", async () => {
    const { boat, bootstrap, vms, create } = setup();
    const vm = await create("pas-1-vm");
    expect(vm).toEqual({
      name: "pas-1-vm",
      id: boat.lookup("pas-1-vm") ?? "",
      runnerId: "runner-pas-1-vm",
      workspaceId: "workspace",
    });
    expect(boat.sandboxes.get("pas-1-vm")).toMatchObject({
      from: "paws-issue-vm",
      size: { cpu: 8, memoryGb: 16 },
      state: "ready",
    });
    expect(boat.calls.find((call) => call.operation === "execVm")?.command).toBe(
      BOAT_PREPARE_COMMAND,
    );
    expect(boat.calls.map((call) => call.operation)).toContain("stopVm");
    expect(bootstrap.calls.map((call) => call.step)).toEqual([
      "startInstall",
      "installStatus",
      "installStatus",
      "stageToken",
      "joinNetwork",
      "enroll",
      "startRunner",
    ]);

    await vms.sleep("pas-1-vm");
    expect(boat.sandboxes.get("pas-1-vm")?.state).toBe("archived");
    await vms.sleep("pas-1-vm");
    expect(boat.calls.filter((call) => call.operation === "stopVm")).toHaveLength(2);

    await vms.wake("pas-1-vm");
    expect(boat.sandboxes.get("pas-1-vm")?.state).toBe("ready");
    await vms.wake("pas-1-vm");
    expect(boat.calls.filter((call) => call.operation === "resumeVm")).toHaveLength(2);

    expect(await vms.remove("pas-1-vm")).toBe("deleted");
    expect(boat.lookup("pas-1-vm")).toBeNull();
    expect(await vms.remove("pas-1-vm")).toBe("missing");
  });

  test("a create repeated with the same key reuses the sandbox, even one left asleep", async () => {
    const { boat, vms, create } = setup();
    await create("pas-1-vm");
    await vms.sleep("pas-1-vm");
    const again = await create("pas-1-vm");
    expect(again.id).toBe(boat.lookup("pas-1-vm") ?? "");
    expect(boat.sandboxes.size).toBe(1);
    expect(boat.calls.filter((call) => call.operation === "createVm")).toHaveLength(1);
    expect(boat.sandboxes.get("pas-1-vm")?.state).toBe("ready");
  });

  test.each(["installStatus", "enroll", "startRunner"] as const)(
    "policy drift after %s blocks the next bootstrap step",
    async (step) => {
      const world = setup({}, 10, undefined, async () => {
        if (world.bootstrap.calls.at(-1)?.step === step) throw new Error("Boat policy changed");
      });
      await expect(world.create("pas-1-vm")).rejects.toThrow("Boat policy changed");
      expect(world.bootstrap.calls.at(-1)?.step).toBe(step);
      expect(world.minted).toHaveLength(step === "installStatus" ? 1 : 2);
    },
  );

  test("the prepare step turns off the desktop services and sets overcommit and .local", () => {
    expect(BOAT_PREPARE_COMMAND).toStartWith(
      "{ sudo env DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a || true; } && sudo chown root:root /opt && ",
    );
    expect(BOAT_PREPARE_COMMAND).toContain("--global mask wireplumber.service");
    expect(BOAT_PREPARE_COMMAND).toContain("'vm.overcommit_memory = 1'");
    expect(BOAT_PREPARE_COMMAND).toContain(
      "sudo install -d -m 0700 -o paws-runner -g paws-runner /var/lib/paws-agent/.local ",
    );
    expect(BOAT_PREPARE_COMMAND).not.toContain("169.254.169.254");
  });

  test("a burst over boat's start limit queues on Retry-After instead of failing", async () => {
    const { boat, create, minted, now } = setup({ startsPerMinute: 3, retryAfterSeconds: 20 }, 100);
    const started = now();
    const names = ["pas-1-vm", "pas-2-vm", "pas-3-vm", "pas-4-vm", "pas-5-vm"];
    const vms = await Promise.all(names.map((name) => create(name)));
    expect(vms.map((vm) => vm.name)).toEqual(names);
    expect(boat.sandboxes.size).toBe(5);
    expect(boat.calls.filter((call) => call.operation === "createVm").length).toBeGreaterThan(5);
    expect(now() - started).toBeGreaterThanOrEqual(20_000);
    expect(Math.min(...minted)).toBeGreaterThan(started);
  });

  test("the queue paces starts to its own minute limit without a 429", async () => {
    const { boat, create, now } = setup({}, 2);
    const started = now();
    await Promise.all(["pas-1-vm", "pas-2-vm", "pas-3-vm"].map((name) => create(name)));
    expect(boat.calls.filter((call) => call.operation === "createVm")).toHaveLength(3);
    expect(now() - started).toBeGreaterThanOrEqual(60_000);
  });

  test("starts on one key wait in order; another key has its own lane", async () => {
    const queue = createStartQueue({ startsPerMinute: 2 });
    const order: string[] = [];
    const first = queue.start("a", async () => order.push("a1"));
    const second = queue.start("a", async () => order.push("a2"));
    await Promise.all([first, second, queue.start("b", async () => order.push("b1"))]);
    expect(order).toEqual(["a1", "b1", "a2"]);
  });

  test("a start held past the wait limit fails as rate_limited and creates nothing", async () => {
    const { boat, create } = setup({ startsPerMinute: 0, retryAfterSeconds: 3600 }, 10, 60_000);
    const error = await rejection(create("pas-1-vm"));
    expect(error).toBeInstanceOf(ProvisioningError);
    expect((error as ProvisioningError).code).toBe("rate_limited");
    expect(boat.sandboxes.size).toBe(0);
  });

  test("Retry-After: 0 still waits and gives up at the wait limit", async () => {
    const { boat, create, now } = setup({ startsPerMinute: 0, retryAfterSeconds: 0 }, 10, 30_000);
    const started = now();
    const error = await rejection(create("pas-1-vm"));
    expect((error as ProvisioningError).code).toBe("rate_limited");
    expect(now() - started).toBeLessThanOrEqual(30_000);
    expect(boat.calls.filter((call) => call.operation === "createVm").length).toBeLessThan(40);
  });

  test("zero data retention stops the create with a clear message", async () => {
    const { bootstrap, create } = setup({ zeroDataRetention: true });
    const error = await rejection(create("pas-1-vm"));
    expect(error).toBeInstanceOf(IssueVmLifecycleError);
    expect((error as IssueVmLifecycleError).code).toBe("retention");
    expect((error as Error).message).toContain("Turn zero data retention off");
    expect(bootstrap.calls).toHaveLength(0);
  });

  test("a wake retry rechecks the network even when the sandbox is already running", async () => {
    const checks: string[] = [];
    let inboundVerified = true;
    const { boat, vms, create } = setup({}, 10, undefined, async (name) => {
      checks.push(name);
      if (!inboundVerified) throw new Error("Inbound is not verified");
    });
    await create("pas-1-vm");
    checks.length = 0;
    const mounts = () =>
      boat.calls.filter(
        (c) => c.operation === "execVm" && c.command === ACCOUNT_HOMES_TMPFS_COMMAND,
      ).length;
    const before = mounts();
    inboundVerified = false;
    await expect(vms.wake("pas-1-vm")).rejects.toThrow("Inbound is not verified");
    expect(mounts()).toBe(before);
    const resumes = boat.calls.filter(({ operation }) => operation === "resumeVm").length;
    inboundVerified = true;
    await vms.wake("pas-1-vm");
    expect(checks).toEqual(["pas-1-vm", "pas-1-vm"]);
    expect(mounts()).toBe(before + 1);
    expect(boat.calls.filter((c) => c.operation === "execVm").at(-1)).toMatchObject({
      command: ISSUE_SWAP_COMMAND,
    });
    boat.execVm = async () => ({ exitCode: 1, stderr: "mount refused", stdout: "" });
    expect(await rejection(vms.wake("pas-1-vm"))).toMatchObject({
      code: "failed",
      message: "pas-1-vm woke without its account homes on a tmpfs: mount refused",
    });
    expect(boat.calls.filter(({ operation }) => operation === "resumeVm")).toHaveLength(resumes);
  });

  test("a VM boat no longer lists after sleeping is lost, not awake", async () => {
    const { boat, vms, create } = setup();
    await create("pas-1-vm");
    await vms.sleep("pas-1-vm");
    boat.sandboxes.delete("pas-1-vm");
    const error = await rejection(vms.wake("pas-1-vm"));
    expect((error as IssueVmLifecycleError).code).toBe("lost");
  });

  test("a wake that doesn't reach running in time times out", async () => {
    const { boat, vms, create } = setup();
    await create("pas-1-vm");
    await vms.sleep("pas-1-vm");
    const resume = boat.resumeVm;
    boat.resumeVm = async (name) => {
      await resume(name);
      boat.setState(name, "cloning");
    };
    const error = await rejection(vms.wake("pas-1-vm"));
    expect((error as IssueVmLifecycleError).code).toBe("timeout");
  });
});

test("a boat VM sleeps only after its sign-in check passes", async () => {
  const { boat, vms, create } = setup();
  await create("pas-1-vm");
  const execVm = boat.execVm;
  boat.execVm = async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "Agent sign-ins remain: binding-1",
  });
  const refused = await rejection(vms.sleep("pas-1-vm"));
  expect(refused).toBeInstanceOf(IssueVmLifecycleError);
  expect(String(refused)).toContain("Agent sign-ins remain: binding-1");
  expect(boat.sandboxes.get("pas-1-vm")?.state).toBe("ready");
  boat.execVm = async () => {
    throw new ProvisioningError("execVm", "timeout", "exec timed out");
  };
  expect(await rejection(vms.sleep("pas-1-vm"))).toBeInstanceOf(ProvisioningError);
  expect(boat.sandboxes.get("pas-1-vm")?.state).toBe("ready");
  boat.execVm = execVm;
  const stops = () => boat.calls.filter((call) => call.operation === "stopVm").length;
  const stopped = stops();
  const getVm = boat.getVm;
  boat.getVm = async (name) => ({ ...(await getVm(name)), state: "starting" });
  expect(await rejection(vms.sleep("pas-1-vm"))).toBeInstanceOf(IssueVmLifecycleError);
  boat.getVm = getVm;
  expect(stops()).toBe(stopped);
  await vms.sleep("pas-1-vm");
  expect(boat.calls.filter((call) => call.operation === "execVm").at(-1)?.command).toBe(
    ISSUE_VM_SLEEP_CHECK,
  );
  expect(boat.sandboxes.get("pas-1-vm")?.state).not.toBe("ready");
});
