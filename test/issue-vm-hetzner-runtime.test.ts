import { expect, test } from "bun:test";
import {
  enrollRunnerSteps,
  hasOpenHetznerAllocationSteps,
  issueVmByIdSteps,
  noteRunnerSeenSteps,
  recordRunnerHostStatusSteps,
} from "../src/db";
import {
  createHetznerIssueVmRuntime,
  createIssueVmLifecycle,
  createIssueVmSweep,
  hetznerEndpoints,
  HetznerSetupRefused,
  loadHetznerIssueVmConfig,
  openHetznerUiSetup,
  recordIssueVmSteps,
  type HetznerSetupDeps,
} from "../src/issue-vm";
import { MINIMUM_RUNNER_VERSION } from "../src/runner-protocol";
import { workspaceId, workspaceTokenHash } from "../src/workspace";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const runnerVersion = MINIMUM_RUNNER_VERSION.join(".");
const input = {
  serverType: "cpx31",
  image: "ubuntu-24.04",
  location: "fsn1",
  firewallId: 4,
  installationId: "isolated-paws",
  size: { vcpus: 4, memoryGb: 8, diskGb: 80 },
  runnerVersion,
  runnerSha256: { amd64: "a".repeat(64) },
  controlPlaneUrl: "https://paws.example.com",
  runnerApiUrl: "https://runner.example.com",
  serverCaFile: "/nonexistent/ca.pem",
  quote: {
    currency: "USD",
    location: "fsn1",
    serverType: "cpx31",
    serverHourlyUsdMicros: 40_000,
    primaryIpv4HourlyUsdMicros: 2_000,
    hourlyCeilingUsdMicros: 50_000,
    expiresAt: NOW + 300_000,
  },
};

test("operator configuration defaults off and is strict about repository-style overrides", () => {
  expect(loadHetznerIssueVmConfig({})).toBeNull();
  const parse = (value: object) =>
    loadHetznerIssueVmConfig({ PAWS_HETZNER_ISSUE_VM: JSON.stringify(value) });
  expect(parse(input)?.placement).toBe(false);
  expect(parse({ ...input, firewallId: undefined })?.firewallId).toBeUndefined();
  expect(() => parse({ ...input, networkId: 42 })).toThrow("approved stock Ubuntu");
  expect(() => parse({ ...input, startupData: "guest-controlled" })).toThrow(
    "approved stock Ubuntu",
  );
  expect(() => parse({ ...input, runnerVersion: "0.0.0" })).toThrow("below the minimum");
});

const endpoints = {
  controlPlaneUrl: "https://paws.example.com",
  runnerApiUrl: "https://paws.example.com:8788",
};
const form = {
  apiToken: "fixture-token",
  location: "fsn1",
  serverType: "cpx31",
  serverHourlyUsd: "0.04",
  ipv4HourlyUsd: "0.002",
  firewallId: "",
  placement: true,
};

function setupDeps(overrides: Partial<HetznerSetupDeps> = {}) {
  let token: string | null = null;
  const calls: string[] = [];
  const deps: HetznerSetupDeps = {
    readToken: () => token,
    saveToken: async (value) => {
      calls.push("save token");
      token = value;
    },
    inspect: async (used, serverType, location) => {
      calls.push(`inspect ${used} ${serverType} ${location}`);
      return { size: { vcpus: 4, memoryGb: 8, diskGb: 160 }, architecture: "amd64" };
    },
    runnerVersion: async () => runnerVersion,
    runnerSha256: async (version, architecture) => {
      calls.push(`checksum ${version} ${architecture}`);
      return "b".repeat(64);
    },
    ...overrides,
  };
  return { deps, calls };
}

test("runner endpoints come from the public dashboard and runner listener", () => {
  expect(hetznerEndpoints("https://paws.example.com", { url: null, port: 8788 })).toEqual(
    endpoints,
  );
  expect(
    hetznerEndpoints("https://paws.example.com", { url: "https://runner.example.com", port: 8788 }),
  ).toEqual({
    controlPlaneUrl: "https://paws.example.com",
    runnerApiUrl: "https://runner.example.com",
  });
  expect(hetznerEndpoints(null, { url: null, port: 8788 })).toContain("public HTTPS address");
  expect(hetznerEndpoints("https://box.tail1.ts.net", { url: null, port: 8788 })).toContain(
    "public HTTPS address",
  );
  expect(hetznerEndpoints("https://paws.example.com", null)).toContain("PAWS_RUNNER_HOST");
});

test("an admin sets up Hetzner from the dashboard with nothing else configured", async () => {
  const { db, close } = await tempStore();
  try {
    const empty = await openHetznerUiSetup(db, {}, endpoints);
    expect(empty.config).toBeNull();
    expect(await empty.values()).toMatchObject({ location: null, placement: false });
    const { deps, calls } = setupDeps();
    await expect(empty.save({ ...form, apiToken: "" }, deps)).rejects.toThrow(HetznerSetupRefused);
    await expect(empty.save({ ...form, serverHourlyUsd: "0" }, deps)).rejects.toThrow(
      "server price per hour",
    );
    await empty.save(form, deps);
    expect(calls).toEqual([
      "inspect fixture-token cpx31 fsn1",
      `checksum ${runnerVersion} amd64`,
      "save token",
    ]);
    const saved = await openHetznerUiSetup(db, {}, endpoints);
    expect(saved.problem).toBeNull();
    expect(saved.config).toMatchObject({
      placement: true,
      serverType: "cpx31",
      image: "ubuntu-24.04",
      location: "fsn1",
      size: { vcpus: 4, memoryGb: 8, diskGb: 160 },
      runnerVersion,
      runnerSha256: { amd64: "b".repeat(64) },
      ...endpoints,
      quote: {
        serverHourlyUsdMicros: 40_000,
        primaryIpv4HourlyUsdMicros: 2_000,
        hourlyCeilingUsdMicros: 42_000,
      },
    });
    expect(saved.config!.installationId).toMatch(/^paws-[a-f0-9]{16}$/);
    expect(saved.config!.firewallId).toBeUndefined();
    expect(await saved.values()).toEqual({
      location: "fsn1",
      serverType: "cpx31",
      serverHourlyUsd: "0.04",
      ipv4HourlyUsd: "0.002",
      firewallId: "",
      placement: true,
    });

    const unreachable = await openHetznerUiSetup(db, {}, "Needs a public address.");
    expect(unreachable.config?.placement).toBe(false);
    expect(unreachable.problem).toBe("Needs a public address.");
    await expect(unreachable.save({ placement: true }, deps)).rejects.toThrow(
      "Needs a public address.",
    );

    calls.length = 0;
    await saved.save({ placement: false, serverHourlyUsd: "0.05" }, deps);
    expect(calls).toEqual([]);
    const again = await openHetznerUiSetup(db, {}, endpoints);
    expect(again.config).toMatchObject({
      placement: false,
      installationId: saved.config!.installationId,
      quote: { serverHourlyUsdMicros: 50_000 },
    });
  } finally {
    await close();
  }
});

test("Hetzner refuses the token and unknown shapes with a reason the admin can act on", async () => {
  const { db, close } = await tempStore();
  try {
    const setup = await openHetznerUiSetup(db, {}, endpoints);
    const rejected = setupDeps({
      inspect: async () => {
        throw Object.assign(new Error("HTTP 401"), { code: "unauthorized" });
      },
    });
    await expect(setup.save(form, rejected.deps)).rejects.toThrow("did not accept the API token");
    const missing = setupDeps({
      inspect: async () => {
        throw Object.assign(new Error("Hetzner does not offer cpx31 in fsn1."), {
          code: "missing",
        });
      },
    });
    await expect(setup.save(form, missing.deps)).rejects.toThrow("does not offer cpx31 in fsn1");
    const noRelease = setupDeps({ runnerSha256: async () => null });
    await expect(setup.save(form, noRelease.deps)).rejects.toThrow("runner release");
    expect([...rejected.calls, ...missing.calls, ...noRelease.calls]).not.toContain("save token");
    expect((await openHetznerUiSetup(db, {}, endpoints)).config).toBeNull();
  } finally {
    await close();
  }
});

test("an operator profile in PAWS_HETZNER_ISSUE_VM wins over the dashboard", async () => {
  const { db, close } = await tempStore();
  try {
    const legacy = await openHetznerUiSetup(
      db,
      { PAWS_HETZNER_ISSUE_VM: JSON.stringify(input) },
      endpoints,
    );
    expect(legacy.legacy).toBe(true);
    expect(legacy.config).toMatchObject({ installationId: "isolated-paws", firewallId: 4 });
    await expect(legacy.save(form, setupDeps().deps)).rejects.toThrow("PAWS_HETZNER_ISSUE_VM");
  } finally {
    await close();
  }
});

test("the default-off Hetzner runtime bills only after preflight and holds until exact server and IP deletion", async () => {
  const { db, close } = await tempStore();
  try {
    const { queue, workspace, userId } = await workspaceWithRunners(db);
    await queue("PAS-1");
    const vmId = await db.transaction((q) =>
      recordIssueVmSteps(q, {
        workspaceId: workspace.id,
        memberUserId: userId,
        itemId: "PAS-1",
        provider: "hetzner",
        now: NOW,
      }),
    );
    const runnerId = workspaceId(NOW + 1);
    const { deps } = setupDeps();
    await (await openHetznerUiSetup(db, {}, endpoints)).save(form, deps);
    const active = await openHetznerUiSetup(db, {}, endpoints);
    const allocation = () => db.run((q) => hasOpenHetznerAllocationSteps(q));
    const identity = { serverId: "42", ipv4Id: "11", ipv6Id: "12" };
    let running = false;
    let disappeared = false;
    let allowed = false;
    const calls: string[] = [];
    const plugin: Parameters<typeof createHetznerIssueVmRuntime>[2] = {
      runnerBootstrap: {
        kind: "first-boot",
        plan: () => ({ image: "ubuntu-24.04", startPoweredOff: true }),
        render: (request) => request.enrollment.token,
      },
      adapter: {
        async createFirstBoot(name, spec, _operation, claim) {
          calls.push("preflight");
          await expect(allocation()).resolves.toBe(false);
          await claim.beforeAllocate();
          await expect(allocation()).resolves.toBe(true);
          await claim.beforePowerOn({ name, id: identity.serverId });
          calls.push("boot");
          running = true;
          await db.transaction(function* (q) {
            yield* enrollRunnerSteps(q, {
              tokenHash: workspaceTokenHash(spec.startupData),
              runnerId,
              name: `paws-vm-${vmId.toLowerCase()}`,
              now: NOW,
              certificate: {
                fingerprint: "fixture",
                serial: "1",
                pem: "fixture",
                notBefore: NOW,
                notAfter: NOW + 300_000,
              },
            });
            yield* noteRunnerSeenSteps(q, runnerId, NOW);
            yield* recordRunnerHostStatusSteps(q, runnerId, { runnerVersion }, NOW);
          });
          return { name, id: identity.serverId };
        },
        async inventoryOwnedAllocation() {
          return identity;
        },
        async deleteOwnedAllocation(_name, requested) {
          expect(requested).toEqual(identity);
          await expect(allocation()).resolves.toBe(true);
          calls.push("confirm server and IP deletion");
          running = false;
          return identity;
        },
        delete() {
          throw new Error("raw cloud deletion bypass");
        },
        status() {
          return Promise.resolve(disappeared ? "missing" : running ? "running" : "stopped");
        },
      },
    };
    expect(() =>
      createHetznerIssueVmRuntime(db, active.config!, { ...plugin, runnerBootstrap: null }),
    ).toThrow("Missing trusted Hetzner first-boot configuration");
    expect(calls).toEqual([]);
    const stale = createHetznerIssueVmRuntime(
      db,
      active.config!,
      plugin,
      undefined,
      () => active.config!.quote.expiresAt,
      () => true,
    );
    expect(stale.placement()).toBe(false);
    const runtime = createHetznerIssueVmRuntime(
      db,
      active.config!,
      plugin,
      undefined,
      () => NOW,
      () => allowed,
    );
    expect(runtime.placement()).toBe(false);
    allowed = true;
    expect(runtime.placement()).toBe(true);
    const sweep = createIssueVmSweep(db, {
      drivers: { hetzner: runtime.driver },
      now: () => NOW,
      canPlaceHetzner: runtime.placement,
    });
    const row = () => db.run((q) => issueVmByIdSteps(q, vmId));
    await sweep();
    expect((await row())?.state).toBe("awake");
    expect(calls).toEqual(["preflight", "boot"]);
    await expect(allocation()).resolves.toBe(true);
    await expect(active.save({ location: "nbg1" }, deps)).rejects.toThrow("still open");
    await expect(active.save({ apiToken: "other-project" }, deps)).rejects.toThrow("still open");
    await active.save({ placement: false }, deps);
    const restarted = await openHetznerUiSetup(db, {}, endpoints);
    const paused = createHetznerIssueVmRuntime(
      db,
      restarted.config!,
      plugin,
      undefined,
      () => NOW,
      () => allowed,
    );
    expect(paused.placement()).toBe(false);
    disappeared = true;
    const lifecycle = createIssueVmLifecycle(db, {
      drivers: { hetzner: paused.driver },
      now: () => NOW,
    });
    await lifecycle.start(vmId);
    expect((await row())?.state).toBe("deleting");
    await expect(allocation()).resolves.toBe(true);
    await createIssueVmSweep(db, {
      drivers: { hetzner: paused.driver },
      now: () => NOW,
      canPlaceHetzner: paused.placement,
    })();
    expect((await row())?.state).toBe("deleted");
    await expect(allocation()).resolves.toBe(false);
    expect(calls).toEqual(["preflight", "boot", "confirm server and IP deletion"]);
  } finally {
    await close();
  }
});
