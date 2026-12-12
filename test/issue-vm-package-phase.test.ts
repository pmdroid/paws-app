import { expect, test } from "bun:test";
import {
  createBoatIssueVms,
  createExeDevIssueVms,
  createInstaBoxIssueVms,
  createStartQueue,
} from "../src/issue-vm";
import {
  createFakeBoat,
  createFakeBootstrap,
  createFakeExeDev,
  createFakeInstaBox,
} from "../src/provisioning";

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
    const vms = createExeDevIssueVms({
      exeDev,
      loadBootstrap: async () => createFakeBootstrap(),
      loadSettings: async () => ({ exeDevImage: false, exeDevStandalone: false }),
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
    const vms = createBoatIssueVms({
      boat,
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
  InstaBox: () => {
    const time = clock();
    const instaBox = createFakeInstaBox({ now: time.now });
    const vms = createInstaBoxIssueVms({
      instaBox,
      bootstrap: createFakeBootstrap(),
      queue: createStartQueue({ startsPerMinute: 10, clock: time }),
      readToken: () => "ibk_fake-key",
      remember: () => {},
      clock: time,
    });
    return {
      create: (input) => vms.create(input),
      commands: () =>
        instaBox.calls.flatMap((call) =>
          call.operation === "execVm" && "command" in call ? [String(call.command)] : [],
        ),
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
