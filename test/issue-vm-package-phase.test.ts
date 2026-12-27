import { createExeDevVmPlugin } from "../packages/plugin-exe-dev/src/plugin";
import { fakeBoatAdapter } from "./fake-boat-plugin";
import { expect, test } from "bun:test";
import { createPreparedIssueVms, createRemoteIssueVms, createStartQueue } from "../src/issue-vm";
import { createFakeBoat, createFakeBootstrap, isProvisioningError } from "../src/provisioning";
import { createFakeExeDev } from "./fake-exe-dev";

const SIZE = { cpu: 4, memoryGb: 8 };
const APT = /apt-get/;

type Adapter = {
  create: (input: {
    name: string;
    key: string;
    snapshot: string | null;
    size: typeof SIZE;
    packages?: string[];
    mintToken: () => Promise<string>;
    recordPackages: () => Promise<void>;
  }) => Promise<unknown>;
  commands: () => string[];
};

function clock() {
  let now = 1_000_000;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

const adapters: Record<string, () => Adapter> = {
  "exe.dev": () => {
    const exeDev = createFakeExeDev();
    exeDev.scriptExec("vm", /setsid nohup/, { exitCode: 0 });
    exeDev.scriptExec("vm", /^if \[ -s/, { exitCode: 0, stdout: "exited 0\n" });
    const vms = createRemoteIssueVms({
      adapter: createExeDevVmPlugin(
        exeDev,
        (error) => isProvisioningError(error) && error.code === "missing",
      ).adapter,
      loadBootstrap: async () => createFakeBootstrap(),
      loadSettings: async () => ({ runnerImage: false, standalone: false }),
      remember: () => {},
      clock: clock(),
    });
    return {
      create: (input) => vms.create(input),
      commands: () =>
        exeDev.calls.flatMap((call) => (call.operation === "execVm" ? [call.command] : [])),
    };
  },
  boat: () => {
    const time = clock();
    const ids = new Map<string, string>();
    const boat = createFakeBoat({ now: time.now, lookup: (name) => ids.get(name) ?? null });
    const vms = createPreparedIssueVms({
      provider: "boat",
      adapter: fakeBoatAdapter(boat),
      bootstrap: createFakeBootstrap(),
      queue: createStartQueue({ startsPerMinute: 10, clock: time }),
      readToken: () => "boat_fake-key",
      remember: (name, id) => {
        ids.set(name, id);
      },
      clock: time,
    });
    return {
      create: (input) => vms.create(input),
      commands: () => boat.calls.flatMap((call) => (call.command ? [call.command] : [])),
    };
  },
};

test.each(Object.keys(adapters))(
  "%s reports the package phase before installing requested packages",
  async (name) => {
    const adapter = adapters[name]!();
    const seen: string[] = [];
    await adapter.create({
      name: "vm",
      key: "key-vm",
      snapshot: null,
      size: SIZE,
      packages: ["ripgrep"],
      mintToken: async () => "token",
      recordPackages: async () => {
        seen.push(`phase after ${adapter.commands().filter((c) => APT.test(c)).length} installs`);
      },
    });
    expect(seen).toEqual(["phase after 0 installs"]);
    expect(adapter.commands().some((command) => APT.test(command))).toBe(true);
  },
);

test.each(Object.keys(adapters))("%s skips the package phase without packages", async (name) => {
  const adapter = adapters[name]!();
  let recorded = 0;
  await adapter.create({
    name: "vm",
    key: "key-vm",
    snapshot: null,
    size: SIZE,
    mintToken: async () => "token",
    recordPackages: async () => {
      recorded += 1;
    },
  });
  expect(recorded).toBe(0);
  expect(adapter.commands().some((command) => APT.test(command))).toBe(false);
});

test("the exe.dev image fallback stays inside the installed plugin", async () => {
  const exeDev = createFakeExeDev();
  const options: unknown[] = [];
  const adapter = createExeDevVmPlugin(
    {
      ...exeDev,
      createVm: async (name, size, request) => {
        options.push(request);
        if (request.image) throw new Error("image unavailable");
        return exeDev.createVm(name, size);
      },
    },
    (error) => isProvisioningError(error) && error.code === "missing",
  ).adapter;
  const observations: unknown[] = [];
  const vms = createRemoteIssueVms({
    adapter,
    loadBootstrap: async () => createFakeBootstrap({ runnerVersion: "1.2.3" }),
    loadSettings: async () => ({ runnerImage: true, standalone: false }),
    remember: (_name, _id, imageFallback) => void observations.push(imageFallback),
    clock: clock(),
  });
  await vms.create({
    name: "vm",
    key: "stable-create",
    snapshot: null,
    size: SIZE,
    mintToken: async () => "fixture",
  });
  expect(options).toEqual([
    { key: "stable-create", image: "ghcr.io/pmdroid/paws-runner-vm:1.2.3" },
    { key: "stable-create" },
  ]);
  expect(observations).toEqual([true]);
});

test("exe.dev checks for memory-only swap again after resume and tolerates missing support", async () => {
  const client = createFakeExeDev();
  const { adapter } = createExeDevVmPlugin(client, () => false);
  const calls: string[] = [];
  const vms = createRemoteIssueVms({
    adapter: {
      ...adapter,
      async wake(name) {
        calls.push(name);
      },
      async exec(_name, command) {
        calls.push(command);
        throw new Error("zram unavailable");
      },
    },
    loadBootstrap: async () => createFakeBootstrap(),
    loadSettings: async () => ({ runnerImage: false, standalone: false }),
    remember: () => {},
  });
  await vms.wake("vm");
  expect(calls).toEqual(["vm", expect.stringContaining("/dev/zram")]);
});
