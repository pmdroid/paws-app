import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  createMemberVmProvisioning,
  type MemberVmProvisioningSource,
  type MemberVmRunnerControl,
} from "../src/member-vm";
import {
  createFakeBoat,
  createFakeBootstrap,
  createFakeExeDev,
  isBootstrapError,
  latestRunnerRelease,
  PINNED_MISE,
  PINNED_TAILSCALE,
} from "../src/provisioning";
import { setJournalSink } from "../src/journal";
import { createBoatVmPlugin } from "../src/plugins";

const INSTALLER = readFileSync(new URL("../deploy/linux/install.sh", import.meta.url), "utf8");
const VM = "ada-paws";

function source(overrides: Partial<MemberVmProvisioningSource> = {}) {
  const exeDev = createFakeExeDev();
  exeDev.addVm(VM);
  exeDev.scriptExec(VM, /.*/, {});
  const minted: string[] = [];
  const control: MemberVmRunnerControl = {
    port: 8788,
    serverVersion: "1.4.0",
    mintEnrollment: (member) => {
      minted.push(member.userId);
      return { token: "t".repeat(43), expiresAt: 1 };
    },
  };
  const value: MemberVmProvisioningSource = {
    installer: () => INSTALLER,
    publicUrl: "https://paws.example.invalid",
    runnerControl: async () => control,
    latestRelease: async () => null,
    exeDev,
    ...overrides,
  };
  return { value, exeDev, minted, control };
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
  const cases: [Partial<MemberVmProvisioningSource>, RegExp][] = [
    [{ publicUrl: null }, /PAWS_PUBLIC_URL/],
    [{ runnerControl: async () => null }, /runner control/],
    [
      {
        runnerControl: async () => ({
          port: 8788,
          serverVersion: null,
          mintEnrollment: () => ({ token: "x", expiresAt: 0 }),
        }),
      },
      /latest runner release/,
    ],
    [{ installer: () => null }, /install\.sh/],
  ];
  for (const [overrides, message] of cases) {
    const { value, exeDev } = source(overrides);
    await expect(createMemberVmProvisioning(value)("exe-dev")).rejects.toThrow(message);
    expect(exeDev.calls).toHaveLength(0);
  }
});

test("the bootstrap points the VM at this Paws and the runner API port", async () => {
  const { value, exeDev, minted } = source();
  const provisioning = await createMemberVmProvisioning(value)("exe-dev");
  provisioning.mintEnrollment({ workspaceId: "w", userId: "u" }, { name: VM });
  expect(minted).toEqual(["u"]);
  const error = await provisioning.bootstrap.startInstall(VM, "t".repeat(43)).catch((e) => e);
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
  const provisioning = await createMemberVmProvisioning(value)("exe-dev");
  await provisioning.bootstrap.startInstall(VM, "t".repeat(43)).catch(() => undefined);
  const commands = exeDev.calls.map((call) => (call.operation === "execVm" ? call.command : ""));
  expect(commands.some((command) => command.includes("'0.1.40'"))).toBe(true);
});

test("the latest runner release is read from the release page's redirect, not the rate-limited API", async () => {
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const urls: string[] = [];
    const github = (location: string | null) => async (url: string, init: RequestInit) => {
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

test("a Paws on a .ts.net host without a Tailscale auth key is refused before any exe.dev call", async () => {
  for (const publicUrl of [
    "https://agentbox.taile07e4.ts.net:8787",
    "https://AGENTBOX.TAILE07E4.TS.NET",
  ]) {
    const { value, exeDev } = source({ publicUrl, tailscaleAuthKey: () => null });
    await expect(createMemberVmProvisioning(value)("exe-dev")).rejects.toThrow(
      /Workspace › Runner VMs/,
    );
    const absent = source({ publicUrl });
    await expect(createMemberVmProvisioning(absent.value)("exe-dev")).rejects.toThrow(
      /Tailscale auth key/,
    );
    expect(exeDev.calls).toHaveLength(0);
    expect(absent.exeDev.calls).toHaveLength(0);
  }
});

test("a public Paws without an auth key provisions as before and skips the tailnet step", async () => {
  const { value, exeDev } = source({ tailscaleAuthKey: () => null });
  const provisioning = await createMemberVmProvisioning(value)("exe-dev");
  expect(await provisioning.bootstrap.joinTailnet(VM)).toBe("skipped");
  expect(exeDev.calls).toHaveLength(0);
});

test("with an auth key the bootstrap joins the VM to the tailnet with the pinned Tailscale", async () => {
  const { value, exeDev } = source({
    publicUrl: "https://agentbox.taile07e4.ts.net:8787",
    tailscaleAuthKey: () => "tskey-auth-kAbCdEf1CNTRL-0123456789",
  });
  const provisioning = await createMemberVmProvisioning(value)("exe-dev");
  // The catch-all script answers every command with no output, so the join stops at the key.
  await provisioning.bootstrap.joinTailnet(VM).catch(() => undefined);
  const commands = exeDev.calls.map((call) => (call.operation === "execVm" ? call.command : ""));
  expect(commands.some((command) => command.includes(PINNED_TAILSCALE.amd64.sha256))).toBe(true);
  expect(commands.some((command) => command.includes("tskey-"))).toBe(false);
});

test("a .ts.net PAWS_RUNNER_URL needs an auth key and becomes the runner API URL", async () => {
  const runnerUrl = "https://paws.example.ts.net:8788";
  const refused = source({ runnerUrl, tailscaleAuthKey: () => null });
  await expect(createMemberVmProvisioning(refused.value)("exe-dev")).rejects.toThrow(
    /PAWS_RUNNER_URL is on a tailnet/,
  );
  expect(refused.exeDev.calls).toHaveLength(0);
  const { value, exeDev } = source({
    runnerUrl,
    tailscaleAuthKey: () => "tskey-auth-kAbCdEf1CNTRL-0123456789",
  });
  const provisioning = await createMemberVmProvisioning(value)("exe-dev");
  await provisioning.bootstrap.startInstall(VM, "t".repeat(43)).catch(() => undefined);
  await provisioning.bootstrap.joinTailnet(VM).catch(() => undefined);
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

test("Boat's install guard is used again after member provisioning is reconstructed", async () => {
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
  const { value, minted } = source({
    providers: [boat],
    bootstrap,
    guardBootstrap: (id, name, action) =>
      id === "boat" ? plugin.adapter.bootstrap.withBootstrapFirewall(name, action) : action(),
  });
  const first = await createMemberVmProvisioning(value)("boat");
  expect(await first.bootstrap.startInstall(VM, "synthetic-token")).toBe("started");
  inboundProtected = false;
  const afterRestart = await createMemberVmProvisioning(value)("boat");
  await expect(afterRestart.bootstrap.installStatus(VM)).rejects.toThrow(
    "Inbound policy no longer enforced.",
  );
  expect(bootstrap.calls.map(({ step }) => step)).toEqual(["startInstall"]);
  expect(visits).toEqual([VM, VM]);
  await expect(
    Promise.resolve(afterRestart.mintEnrollment({ workspaceId: "w", userId: "u" }, { name: VM })),
  ).rejects.toThrow("Inbound policy no longer enforced.");
  expect(minted).toEqual([]);
  for (const operation of [
    () => afterRestart.bootstrap.stageToken(VM, "test"),
    () => afterRestart.bootstrap.joinTailnet(VM),
    () => afterRestart.bootstrap.enroll(VM),
    () => afterRestart.bootstrap.startRunner(VM),
  ]) {
    await expect(operation()).rejects.toThrow("Inbound policy no longer enforced.");
  }
  expect(bootstrap.calls.map(({ step }) => step)).toEqual(["startInstall"]);
  inboundProtected = true;
  expect(await afterRestart.bootstrap.installStatus(VM)).toBe("running");
  expect(bootstrap.calls.map(({ step }) => step)).toEqual(["startInstall", "installStatus"]);
});
