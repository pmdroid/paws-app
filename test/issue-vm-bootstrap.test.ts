import { testTailnet } from "../packages/plugin-tailscale/test-addresses";
import { tailscalePlugin } from "./network-fixture";
import { PINNED_TAILSCALE } from "../packages/plugin-tailscale/src/join";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  createIssueVmBootstrap,
  guardVmBootstrap,
  createNewVmRunnerRelease,
  type IssueVmBootstrapSource,
} from "../src/issue-vm";
import {
  createFakeBoat,
  createFakeBootstrap,
  isBootstrapError,
  latestRunnerRelease,
  PINNED_MISE,
} from "../src/provisioning";
import { createFakeExeDev } from "./fake-exe-dev";
import { setJournalSink } from "../src/journal";
import { createBoatVmPlugin } from "../packages/plugin-boat/src/plugin";

const INSTALLER = readFileSync(new URL("../deploy/linux/install.sh", import.meta.url), "utf8");
const VM = "ada-paws";

function keys(key: string | null) {
  return tailscalePlugin(() => key);
}
function source(overrides: Partial<IssueVmBootstrapSource> = {}) {
  const exeDev = createFakeExeDev();
  exeDev.addVm(VM);
  exeDev.scriptExec(VM, /.*/, {});
  const value: IssueVmBootstrapSource = {
    installer: () => INSTALLER,
    publicUrl: "https://paws.example.invalid",
    runnerControl: async () => true,
    runnerRelease: async () => "1.4.0",
    providers: [exeDev],
    ...overrides,
  };
  return { value, exeDev };
}

test("the pinned mise release matches the one the runner package ships", () => {
  const release = readFileSync(new URL("../deploy/linux/release.py", import.meta.url), "utf8");
  const version = /^MISE_VERSION = "([^"]+)"/m.exec(release)?.[1];
  for (const platform of ["linux-x64", "linux-arm64"] as const) {
    const sha = new RegExp(`"${platform}": "([0-9a-f]{64})"`).exec(release)?.[1];
    expect(PINNED_MISE[platform]).toEqual({ version: version!, sha256: sha!, platform });
  }
});

test("each missing prerequisite is named before any exe.dev call", async () => {
  const cases: [Partial<IssueVmBootstrapSource>, RegExp][] = [
    [{ publicUrl: null }, /PAWS_PUBLIC_URL/],
    [{ runnerControl: async () => false }, /address of this Paws for runners/],
    [{ runnerRelease: async () => null }, /latest runner release/],
    [{ installer: () => null }, /install\.sh/],
  ];
  for (const [overrides, message] of cases) {
    const { value, exeDev } = source(overrides);
    await expect(createIssueVmBootstrap(value)("exe-dev")).rejects.toThrow(message);
    expect(exeDev.calls).toHaveLength(0);
  }
});

test("the bootstrap points the VM at this Paws alone", async () => {
  const { value, exeDev } = source();
  const bootstrap = await createIssueVmBootstrap(value)("exe-dev");
  const error = await bootstrap.startInstall(VM, "t".repeat(43)).catch((e) => e);
  expect(isBootstrapError(error)).toBe(true);
  const staged = exeDev.calls
    .map((call) => (call.operation === "execVm" ? call.command : ""))
    .find((command) => command.includes("controlPlaneUrl"));
  expect(staged).toContain('"controlPlaneUrl":"https://paws.example.invalid"');
  expect(staged).not.toContain("runnerApiUrl");
  expect(staged).not.toContain("allowedRepositories");
  expect(staged).toContain("'1.4.0'");
});

test("the VM gets the runner release that Paws puts on new VMs", async () => {
  const { value, exeDev } = source({ runnerRelease: async () => "0.1.40" });
  const bootstrap = await createIssueVmBootstrap(value)("exe-dev");
  await bootstrap.startInstall(VM, "t".repeat(43)).catch(() => undefined);
  const commands = exeDev.calls.map((call) => (call.operation === "execVm" ? call.command : ""));
  expect(commands.some((command) => command.includes("'0.1.40'"))).toBe(true);
});

test("new VMs get the runner of the installed Paws, or the latest release from a source checkout", async () => {
  let clock = 1_000;
  const installed = createNewVmRunnerRelease({
    installed: "1.4.0",
    latest: async () => "9.9.9",
    now: () => clock,
  });
  expect(installed.current()).toEqual({ version: "1.4.0", since: 1_000 });
  expect(await installed.resolve()).toBe("1.4.0");
  const answers: (string | null)[] = [null, "0.1.40", "0.1.41"];
  const asked: number[] = [];
  const checkout = createNewVmRunnerRelease({
    installed: null,
    latest: async () => {
      asked.push(clock);
      return answers.shift() ?? null;
    },
    now: () => clock,
  });
  expect(checkout.current()).toBeNull();
  expect(await checkout.resolve()).toBeNull();
  clock += 1;
  expect(await checkout.resolve()).toBe("0.1.40");
  expect(checkout.current()).toEqual({ version: "0.1.40", since: 1_001 });
  clock += 60_000;
  expect(await checkout.resolve()).toBe("0.1.40");
  clock += 15 * 60_000;
  expect(await checkout.resolve()).toBe("0.1.41");
  expect(checkout.current()).toEqual({ version: "0.1.41", since: clock });
  expect(asked).toEqual([1_000, 1_001, 1_001 + 60_000 + 15 * 60_000]);
});

test("without the package repository the latest runner is read from the release page's redirect, not the rate-limited API", async () => {
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const urls: string[] = [];
    const github = (location: string | null) => async (url: string, init: RequestInit) => {
      if (url.startsWith("https://get.paws.boo/")) throw new Error("offline");
      urls.push(url);
      if (url.startsWith("https://api.github.com/")) return new Response("{}", { status: 403 });
      expect(init.redirect).toBe("manual");
      return location === null
        ? new Response("rate limited", { status: 429 })
        : new Response(null, { status: 302, headers: { location } });
    };
    const tag = "https://github.com/pmdroid/paws-app/releases/tag/";
    expect(await latestRunnerRelease(github(`${tag}v0.1.111`))).toBe("0.1.111");
    expect(urls).toEqual(["https://github.com/pmdroid/paws-app/releases/latest"]);
    expect(await latestRunnerRelease(github(`${tag}nightly`))).toBeNull();
    expect(await latestRunnerRelease(github(null))).toBeNull();
    expect(
      lines.some(
        (line) => line.includes("runner_release_lookup_failed") && line.includes("status=429"),
      ),
    ).toBe(true);
    expect(
      await latestRunnerRelease(async () => {
        throw new Error("offline");
      }),
    ).toBeNull();
  } finally {
    restore();
  }
});

test("the newest runner comes from the package repository, and GitHub is never asked", async () => {
  const restore = setJournalSink(() => undefined);
  try {
    const packages = "https://get.paws.boo/apt/dists/stable/main/binary-amd64/Packages";
    const entry = (name: string, version: string) =>
      `Package: ${name}\nVersion: ${version}\nArchitecture: amd64\nDescription: Paws\n more text\n`;
    const index = [
      entry("paws-control-plane", "0.1.300"),
      entry("paws-runner", "0.1.99"),
      entry("paws-runner", "0.1.148"),
      entry("paws-runner", "0.1.147"),
    ].join("\n");
    const urls: string[] = [];
    const blocked = (body: Response) => async (url: string) => {
      urls.push(url);
      if (url.startsWith("https://github.com/")) throw new Error("blocked");
      return body;
    };
    expect(await latestRunnerRelease(blocked(new Response(index)))).toBe("0.1.148");
    expect(urls).toEqual([packages]);
    expect(await latestRunnerRelease(blocked(new Response("", { status: 503 })))).toBeNull();
    expect(
      await latestRunnerRelease(blocked(new Response(entry("paws-control-plane", "0.1.300")))),
    ).toBeNull();
  } finally {
    restore();
  }
});

test("a Paws on a tailnet host without a Tailscale auth key is refused before any exe.dev call", async () => {
  for (const publicUrl of [
    `https://agentbox.${testTailnet}:8787`,
    `https://AGENTBOX.${testTailnet.toUpperCase()}`,
  ]) {
    const { value, exeDev } = source({ publicUrl, network: keys(null) });
    await expect(createIssueVmBootstrap(value)("exe-dev")).rejects.toThrow(/Workspace › Plugins/);
    const absent = source({ publicUrl });
    expect(await createIssueVmBootstrap(absent.value)("exe-dev")).toBeDefined();
    expect(exeDev.calls).toHaveLength(0);
    expect(absent.exeDev.calls).toHaveLength(0);
  }
});

test("a cloud VM refuses a loopback URL even without a plugin", async () => {
  await expect(
    createIssueVmBootstrap(source({ publicUrl: "https://127.0.0.1" }).value)("exe-dev"),
  ).rejects.toThrow("non-loopback");
});
test("with an auth key the bootstrap joins the VM to the tailnet with the pinned Tailscale", async () => {
  const { value, exeDev } = source({
    publicUrl: `https://agentbox.${testTailnet}:8787`,
    network: keys("tskey-auth-kAbCdEf1CNTRL-0123456789"),
  });
  const bootstrap = await createIssueVmBootstrap(value)("exe-dev");
  await bootstrap.joinNetwork(VM).catch(() => undefined);
  const commands = exeDev.calls.map((call) => (call.operation === "execVm" ? call.command : ""));
  expect(commands.some((command) => command.includes(PINNED_TAILSCALE.amd64.sha256))).toBe(true);
  expect(commands.some((command) => command.includes("tskey-"))).toBe(false);
});

test("a tailnet PAWS_PUBLIC_URL needs an auth key", async () => {
  const refused = source({ publicUrl: `https://paws.${testTailnet}`, network: keys(null) });
  await expect(createIssueVmBootstrap(refused.value)("exe-dev")).rejects.toThrow(
    /PAWS_PUBLIC_URL is on your tailnet/,
  );
  expect(refused.exeDev.calls).toHaveLength(0);
});

test.each([undefined, "bsh_member"])(
  "Boat member adapter uses the requested image and stable create key (%s)",
  async (from) => {
    const boat = createFakeBoat();
    const plugin = createBoatVmPlugin(
      { ...boat, listVms: async () => [], verifyInboundPolicy: async () => {} },
      () => false,
    );
    const args = { key: "request-1", ...(from ? { from } : {}) };
    const vm = await plugin.adapter.createRunnerVm(VM, undefined, args);
    expect(await plugin.adapter.createRunnerVm(VM, undefined, args)).toEqual(vm);
    expect(boat.sandboxes.get(VM)).toMatchObject({ from: from ?? null, size: null, id: vm.id });
  },
);

test("Boat's install guard is used again after the bootstrap is reconstructed", async () => {
  const boat = createFakeBoat();
  const bootstrap = createFakeBootstrap();
  const visits: string[] = [];
  let inboundProtected = true;
  const plugin = createBoatVmPlugin(
    {
      ...boat,
      listVms: async () => [],
      verifyInboundPolicy: async (name, requireEnforced) => {
        expect(requireEnforced).toBe(true);
        visits.push(name);
        if (!inboundProtected) throw new Error("Inbound policy no longer enforced.");
      },
    },
    () => false,
  );
  const { value } = source({
    providers: [boat],
    bootstrap,
    guardBootstrap: guardVmBootstrap([plugin]),
  });
  const first = await createIssueVmBootstrap(value)("boat");
  expect(await first.startInstall(VM, "synthetic-token")).toBe("started");
  inboundProtected = false;
  const afterRestart = await createIssueVmBootstrap(value)("boat");
  await expect(afterRestart.installStatus(VM)).rejects.toThrow(
    "Inbound policy no longer enforced.",
  );
  expect(bootstrap.calls.map(({ step }) => step)).toEqual(["startInstall"]);
  expect(visits).toEqual([VM, VM]);
  for (const operation of [
    () => afterRestart.stageToken(VM, "test"),
    () => afterRestart.joinNetwork(VM),
    () => afterRestart.enroll(VM),
    () => afterRestart.startRunner(VM),
  ]) {
    await expect(operation()).rejects.toThrow("Inbound policy no longer enforced.");
  }
  expect(bootstrap.calls.map(({ step }) => step)).toEqual(["startInstall"]);
  inboundProtected = true;
  expect(await afterRestart.installStatus(VM)).toBe("running");
  expect(bootstrap.calls.map(({ step }) => step)).toEqual(["startInstall", "installStatus"]);
});

test("a worker without the runner listener points the VM at PAWS_PUBLIC_URL", async () => {
  const runnerControl = async () => true;
  for (const provider of ["exe-dev", "boat"] as const) {
    const unused = createFakeExeDev();
    const providers = [unused, createFakeBoat()];
    const refused = source({ providers, runnerControl, publicUrl: null });
    await expect(createIssueVmBootstrap(refused.value)(provider)).rejects.toThrow(
      "PAWS_PUBLIC_URL",
    );
    expect(unused.calls).toHaveLength(0);
  }
  const { value, exeDev } = source({ runnerControl });
  const bootstrap = await createIssueVmBootstrap(value)("exe-dev");
  await bootstrap.startInstall(VM, "t".repeat(43)).catch(() => undefined);
  const commands = exeDev.calls.map((call) => (call.operation === "execVm" ? call.command : ""));
  const staged = commands.find((command) => command.includes("controlPlaneUrl"));
  expect(staged).toContain('"controlPlaneUrl":"https://paws.example.invalid"');
  expect(staged).not.toContain("runnerApiUrl");
});

test("with an enrollment address the VM gets that address and the CA, never the dashboard's", async () => {
  const serverCa = "-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----\n";
  for (const publicUrl of ["https://paws.example.invalid", "http://127.0.0.1:8787", null]) {
    const { value, exeDev } = source({
      publicUrl,
      enrollmentUrl: "https://join.example.invalid:8789",
      serverCa,
    });
    const bootstrap = await createIssueVmBootstrap(value)("exe-dev");
    await bootstrap.startInstall(VM, "t".repeat(43)).catch(() => undefined);
    const commands = exeDev.calls.map((call) => (call.operation === "execVm" ? call.command : ""));
    const staged = commands.find((command) => command.includes("controlPlaneUrl"));
    expect(staged).toContain('"controlPlaneUrl":"https://join.example.invalid:8789"');
    expect(staged).not.toContain("runnerApiUrl");
    expect(staged).toContain(`"serverCa":${JSON.stringify(serverCa)}`);
    expect(commands.join("\n")).not.toContain("paws.example.invalid");
    expect(commands.join("\n")).not.toContain("8787");
  }
});

test("a tailnet enrollment address without the Tailscale key names its own setting", async () => {
  const { value } = source({
    network: keys(null),
    enrollmentUrl: `https://box.${testTailnet}:8789`,
  });
  await expect(createIssueVmBootstrap(value)("exe-dev")).rejects.toThrow(
    "PAWS_RUNNER_ENROLLMENT_URL is on your tailnet",
  );
});

const OPEN = { ready: true, url: `http://agentbox.${testTailnet}:8791`, message: null } as const;
const DOWN = { ready: false, url: null, message: "Tailscale is stopped." } as const;
const CA = "-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----\n";
const KEY = keys("tskey-auth-kAbCdEf1CNTRL-0123456789");
const PRIVATE = { enrollmentUrl: "https://192.168.1.20:8789", serverCa: CA };
const PUBLIC = "https://paws.example.invalid";

test.each<[string, string, Partial<IssueVmBootstrapSource>, string | RegExp, boolean]>([
  ["external VM", "exe-dev", PRIVATE, OPEN.url, false],
  ["local microVM", "host", PRIVATE, PRIVATE.enrollmentUrl, true],
  ["external VM without an admin's address", "exe-dev", { publicUrl: null }, OPEN.url, false],
  ["external VM with a public dashboard", "exe-dev", {}, OPEN.url, false],
  ["local microVM with a public dashboard", "host", {}, PUBLIC, false],
  ["local microVM without its own address", "host", { publicUrl: null }, /PAWS_PUBLIC_URL/, false],
  [
    "external VM with an enrollment address in the network",
    "exe-dev",
    { enrollmentUrl: `https://box.${testTailnet}:8789`, serverCa: CA },
    `https://box.${testTailnet}:8789`,
    true,
  ],
  [
    "external VM while the network is down",
    "exe-dev",
    { networkAddress: () => DOWN },
    /stopped/,
    false,
  ],
  [
    "external VM without the network's key",
    "exe-dev",
    { network: keys(null) },
    /credential/,
    false,
  ],
  [
    "external VM of a Paws that doesn't serve the network",
    "exe-dev",
    { ...PRIVATE, networkAddress: undefined },
    PRIVATE.enrollmentUrl,
    true,
  ],
  [
    "external VM with Direct",
    "exe-dev",
    { ...PRIVATE, network: undefined, networkAddress: undefined },
    PRIVATE.enrollmentUrl,
    true,
  ],
])("%s gets its own address of this Paws", async (_kind, provider, overrides, address, ca) => {
  const machine = createFakeExeDev();
  machine.addVm(VM);
  machine.scriptExec(VM, /.*/, {});
  const { value } = source({
    providers: [{ id: provider, execVm: machine.execVm }],
    network: KEY,
    networkAddress: () => OPEN,
    ...overrides,
  });
  if (address instanceof RegExp) {
    await expect(createIssueVmBootstrap(value)(provider)).rejects.toThrow(address);
    expect(machine.calls).toHaveLength(0);
    return;
  }
  const bootstrap = await createIssueVmBootstrap(value)(provider);
  await bootstrap.startInstall(VM, "t".repeat(43)).catch(() => undefined);
  const staged = machine.calls
    .map((call) => (call.operation === "execVm" ? call.command : ""))
    .find((command) => command.includes("controlPlaneUrl"));
  expect(staged).toContain(`"controlPlaneUrl":"${address}"`);
  expect(staged?.includes("BEGIN CERTIFICATE")).toBe(ca);
});

test("another address in the network gives saved images another key", async () => {
  const key = async (name: string) => {
    const url = `http://${name}.${testTailnet}:8791`;
    const { value } = source({ network: KEY, networkAddress: () => ({ ...OPEN, url }) });
    return (await createIssueVmBootstrap(value)("exe-dev")).installKey;
  };
  expect(await key("agentbox")).toBe(await key("agentbox"));
  expect(await key("renamed")).not.toBe(await key("agentbox"));
});

test("the network's address needs no other address for runners", async () => {
  const { value } = source({
    network: KEY,
    networkAddress: () => OPEN,
    runnerControl: async () => false,
  });
  expect(await createIssueVmBootstrap(value)("exe-dev")).toBeDefined();
  const local = { ...value, providers: [{ ...value.providers[0]!, id: "host" }] };
  await expect(createIssueVmBootstrap(local)("host")).rejects.toThrow(
    /address of this Paws for runners/,
  );
});
