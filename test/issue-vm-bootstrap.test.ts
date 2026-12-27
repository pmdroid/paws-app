import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createIssueVmBootstrap, type IssueVmBootstrapSource } from "../src/issue-vm";
import { loadEnv, loadRunnerControl } from "../src/config";
import {
  createFakeBoat,
  createFakeBootstrap,
  isBootstrapError,
  latestRunnerRelease,
  PINNED_MISE,
  PINNED_TAILSCALE,
} from "../src/provisioning";
import { createFakeExeDev } from "./fake-exe-dev";
import { setJournalSink } from "../src/journal";
import { createBoatVmPlugin } from "../packages/plugin-boat/src/plugin";

const INSTALLER = readFileSync(new URL("../deploy/linux/install.sh", import.meta.url), "utf8");
const VM = "ada-paws";

function keys(key: string | null): NonNullable<IssueVmBootstrapSource["tailnetKeys"]> {
  return { configured: () => key !== null, authKey: () => key };
}

function source(overrides: Partial<IssueVmBootstrapSource> = {}) {
  const exeDev = createFakeExeDev();
  exeDev.addVm(VM);
  exeDev.scriptExec(VM, /.*/, {});
  const control: { port?: number; serverVersion: string | null } = {
    port: 8788,
    serverVersion: "1.4.0",
  };
  const value: IssueVmBootstrapSource = {
    installer: () => INSTALLER,
    publicUrl: "https://paws.example.invalid",
    runnerControl: async () => control,
    latestRelease: async () => null,
    providers: [exeDev],
    ...overrides,
  };
  return { value, exeDev, control };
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
    [{ runnerControl: async () => null }, /runner control/],
    [
      {
        runnerControl: async () => ({
          port: 8788,
          serverVersion: null,
        }),
      },
      /latest runner release/,
    ],
    [{ installer: () => null }, /install\.sh/],
  ];
  for (const [overrides, message] of cases) {
    const { value, exeDev } = source(overrides);
    await expect(createIssueVmBootstrap(value)("exe-dev")).rejects.toThrow(message);
    expect(exeDev.calls).toHaveLength(0);
  }
});

test("the bootstrap points the VM at this Paws and the runner API port", async () => {
  const { value, exeDev } = source();
  const bootstrap = await createIssueVmBootstrap(value)("exe-dev");
  const error = await bootstrap.startInstall(VM, "t".repeat(43)).catch((e) => e);
  expect(isBootstrapError(error)).toBe(true);
  const staged = exeDev.calls
    .map((call) => (call.operation === "execVm" ? call.command : ""))
    .find((command) => command.includes("controlPlaneUrl"));
  expect(staged).toContain('"controlPlaneUrl":"https://paws.example.invalid"');
  expect(staged).toContain('"runnerApiUrl":"https://paws.example.invalid:8788"');
  expect(staged).not.toContain("allowedRepositories");
  expect(staged).toContain("'1.4.0'");
});

test("a source checkout installs the latest runner release on the VM", async () => {
  const { value, exeDev, control } = source({ latestRelease: async () => "0.1.40" });
  control.serverVersion = null;
  const bootstrap = await createIssueVmBootstrap(value)("exe-dev");
  await bootstrap.startInstall(VM, "t".repeat(43)).catch(() => undefined);
  const commands = exeDev.calls.map((call) => (call.operation === "execVm" ? call.command : ""));
  expect(commands.some((command) => command.includes("'0.1.40'"))).toBe(true);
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

test("a Paws on a .ts.net host without a Tailscale auth key is refused before any exe.dev call", async () => {
  for (const publicUrl of [
    "https://agentbox.taile07e4.ts.net:8787",
    "https://AGENTBOX.TAILE07E4.TS.NET",
  ]) {
    const { value, exeDev } = source({ publicUrl, tailnetKeys: keys(null) });
    await expect(createIssueVmBootstrap(value)("exe-dev")).rejects.toThrow(
      /Workspace › Runner VMs/,
    );
    const absent = source({ publicUrl });
    await expect(createIssueVmBootstrap(absent.value)("exe-dev")).rejects.toThrow(
      /Tailscale OAuth client or auth key/,
    );
    expect(exeDev.calls).toHaveLength(0);
    expect(absent.exeDev.calls).toHaveLength(0);
  }
});

test("a public Paws without an auth key provisions as before and skips the tailnet step", async () => {
  const { value, exeDev } = source({ tailnetKeys: keys(null) });
  const bootstrap = await createIssueVmBootstrap(value)("exe-dev");
  expect(await bootstrap.joinTailnet(VM)).toBe("skipped");
  expect(exeDev.calls).toHaveLength(0);
});

test("with an auth key the bootstrap joins the VM to the tailnet with the pinned Tailscale", async () => {
  const { value, exeDev } = source({
    publicUrl: "https://agentbox.taile07e4.ts.net:8787",
    tailnetKeys: keys("tskey-auth-kAbCdEf1CNTRL-0123456789"),
  });
  const bootstrap = await createIssueVmBootstrap(value)("exe-dev");
  await bootstrap.joinTailnet(VM).catch(() => undefined);
  const commands = exeDev.calls.map((call) => (call.operation === "execVm" ? call.command : ""));
  expect(commands.some((command) => command.includes(PINNED_TAILSCALE.amd64.sha256))).toBe(true);
  expect(commands.some((command) => command.includes("tskey-"))).toBe(false);
});

test("a .ts.net PAWS_RUNNER_URL needs an auth key and becomes the runner API URL", async () => {
  const runnerUrl = "https://paws.example.ts.net:8788";
  const refused = source({ runnerUrl, tailnetKeys: keys(null) });
  await expect(createIssueVmBootstrap(refused.value)("exe-dev")).rejects.toThrow(
    /PAWS_RUNNER_URL is on a tailnet/,
  );
  expect(refused.exeDev.calls).toHaveLength(0);
  const { value, exeDev } = source({
    runnerUrl,
    tailnetKeys: keys("tskey-auth-kAbCdEf1CNTRL-0123456789"),
  });
  const bootstrap = await createIssueVmBootstrap(value)("exe-dev");
  await bootstrap.startInstall(VM, "t".repeat(43)).catch(() => undefined);
  await bootstrap.joinTailnet(VM).catch(() => undefined);
  const commands = exeDev.calls.map((call) => (call.operation === "execVm" ? call.command : ""));
  const staged = commands.find((command) => command.includes("controlPlaneUrl"));
  expect(staged).toContain('"controlPlaneUrl":"https://paws.example.invalid"');
  expect(staged).toContain(`"runnerApiUrl":"${runnerUrl}"`);
  expect(commands.some((command) => command.includes(PINNED_TAILSCALE.amd64.sha256))).toBe(true);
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
    guardBootstrap: (id, name, action) =>
      id === "boat" ? plugin.adapter.bootstrap.withBootstrapFirewall(name, action) : action(),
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
    () => afterRestart.joinTailnet(VM),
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

test("a worker without the runner listener needs PAWS_RUNNER_URL and points the VM at it", async () => {
  for (const provider of ["exe-dev", "boat"] as const) {
    const unused = createFakeExeDev();
    const refused = source({
      providers: [unused, createFakeBoat()],
      runnerControl: async () => ({ serverVersion: "1.4.0" }),
    });
    await expect(createIssueVmBootstrap(refused.value)(provider)).rejects.toThrow(
      "PAWS_RUNNER_URL",
    );
    expect(unused.calls).toHaveLength(0);
  }
  const runnerUrl = "https://runner.example.invalid";
  const { value, exeDev } = source({
    runnerUrl,
    runnerControl: async () => ({ serverVersion: "1.4.0" }),
  });
  const bootstrap = await createIssueVmBootstrap(value)("exe-dev");
  await bootstrap.startInstall(VM, "t".repeat(43)).catch(() => undefined);
  const commands = exeDev.calls.map((call) => (call.operation === "execVm" ? call.command : ""));
  expect(commands.some((command) => command.includes(`"runnerApiUrl":"${runnerUrl}"`))).toBe(true);
});

test("the runner URL is read from the environment for every role", () => {
  const env = loadEnv({ PAWS_HOME: "/tmp/paws-runner-url" });
  const url = "https://runner.example.invalid";
  expect(
    loadRunnerControl({ PAWS_RUNNER_HOST: "runner.example.invalid", PAWS_RUNNER_URL: url }, env)
      ?.url,
  ).toBe(url);
  expect(loadRunnerControl({}, env)).toBeNull();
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
    expect(staged).toContain('"runnerApiUrl":"https://join.example.invalid:8788"');
    expect(staged).toContain(`"serverCa":${JSON.stringify(serverCa)}`);
    expect(commands.join("\n")).not.toContain("paws.example.invalid");
    expect(commands.join("\n")).not.toContain("8787");
  }
});

test("a tailnet enrollment address without the Tailscale key names its own setting", async () => {
  const { value } = source({ enrollmentUrl: "https://box.tail1.ts.net:8789" });
  await expect(createIssueVmBootstrap(value)("exe-dev")).rejects.toThrow(
    "PAWS_RUNNER_ENROLLMENT_URL is on a tailnet",
  );
});
