import { expect, test } from "bun:test";
import {
  enrollRunnerSteps,
  issueVmByIdSteps,
  noteRunnerSeenSteps,
  recordRunnerHostStatusSteps,
  vmAllocationForUpdateSteps,
  type Db,
} from "../src/db";
import { createIssueVmLifecycle, createIssueVmSweep, recordIssueVmSteps } from "../src/issue-vm";
import { createCloudIssueVmDrivers } from "../src/issue-vm/cloud";
import { DEFAULT_ISSUE_VM } from "../src/issue-vm/resources";
import { createHetznerVmPlugin } from "../packages/plugin-hetzner/src/plugin";
import { loadHetznerIssueVmConfig as loadProfile } from "../packages/plugin-hetzner/src/profile";
import {
  hetznerEndpoints,
  HetznerSetupRefused,
  type HetznerSetupDeps,
} from "../packages/plugin-hetzner/src/setup";
import { MINIMUM_RUNNER_VERSION, runnerReleaseAtLeast } from "../src/runner-protocol";
import { workspaceId, workspaceTokenHash } from "../src/workspace";
import {
  hasOpenHetznerAllocationSteps,
  insertHetznerPackageSteps,
  openHetznerUiSetup,
  withHetznerSetup,
} from "./hetzner-setup";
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

const loadHetznerIssueVmConfig = (source: { PAWS_HETZNER_ISSUE_VM?: string }) =>
  loadProfile(source, (version) => runnerReleaseAtLeast(version, MINIMUM_RUNNER_VERSION));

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
  token: "fixture-token",
  location: "fsn1",
  serverType: "cpx31",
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
    prices: async (used, serverType, location) => {
      calls.push(`prices ${used} ${serverType} ${location}`);
      return { serverHourlyUsdMicros: 40_000, primaryIpv4HourlyUsdMicros: 2_000 };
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
  expect(
    hetznerEndpoints("https://box.wg.internal", { url: null, port: 8788 }, () => true),
  ).toContain("public HTTPS address");
  expect(hetznerEndpoints("https://paws.example.com", null)).toContain("PAWS_RUNNER_HOST");
});

test("an admin sets up Hetzner from the dashboard with nothing else configured", async () => {
  const { db, close } = await tempStore();
  try {
    const empty = await openHetznerUiSetup(db, {}, endpoints);
    expect(empty.config).toBeNull();
    expect(await empty.values()).toMatchObject({ location: null, placement: false });
    const { deps, calls } = setupDeps();
    await expect(empty.save({ ...form, token: "" }, deps)).rejects.toThrow(HetznerSetupRefused);
    const unpriced = setupDeps({
      prices: async () => {
        throw Object.assign(new Error("Hetzner lists no hourly price for cpx31 in fsn1."), {
          code: "missing",
        });
      },
    });
    await expect(empty.save(form, unpriced.deps)).rejects.toThrow(
      "Hetzner lists no hourly price for cpx31 in fsn1.",
    );
    await empty.save(form, deps);
    expect(calls).toEqual([
      "inspect fixture-token cpx31 fsn1",
      "prices fixture-token cpx31 fsn1",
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
      firewallId: "",
      placement: true,
      installationId: saved.config!.installationId,
    });

    const unreachable = await openHetznerUiSetup(db, {}, "Needs a public address.");
    expect(unreachable.config?.placement).toBe(false);
    expect(unreachable.problem).toBe("Needs a public address.");
    await expect(unreachable.save({ placement: true }, deps)).rejects.toThrow(
      "Needs a public address.",
    );

    calls.length = 0;
    const raised = setupDeps({
      readToken: () => "fixture-token",
      prices: async (used, serverType, location) => {
        calls.push(`prices ${used} ${serverType} ${location}`);
        return { serverHourlyUsdMicros: 50_000, primaryIpv4HourlyUsdMicros: 2_000 };
      },
    });
    await saved.save({ placement: true }, raised.deps);
    expect(calls).toEqual(["prices fixture-token cpx31 fsn1"]);
    const again = await openHetznerUiSetup(db, {}, endpoints);
    expect(again.config).toMatchObject({
      placement: true,
      installationId: saved.config!.installationId,
      quote: { serverHourlyUsdMicros: 50_000, hourlyCeilingUsdMicros: 52_000 },
    });

    // Why: Hetzner being unreachable can't stop an admin from turning new VMs off.
    const down = setupDeps({
      readToken: () => "fixture-token",
      prices: async () => {
        throw Object.assign(new Error("Could not reach Hetzner Cloud."), { code: "unreachable" });
      },
    });
    await expect(again.save({ placement: true }, down.deps)).rejects.toThrow(
      "Paws could not reach Hetzner to check these settings. Try again.",
    );
    await again.save({ placement: false }, down.deps);
    expect((await openHetznerUiSetup(db, {}, endpoints)).config).toMatchObject({
      placement: false,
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

type Config = NonNullable<ReturnType<typeof loadHetznerIssueVmConfig>>;
type Plugin = ReturnType<typeof createHetznerVmPlugin>;
type FirstBoot = Plugin["adapter"]["createFirstBoot"];

function hetznerPlugin(config: Config, keyReadable = () => true, now = () => NOW) {
  return createHetznerVmPlugin(
    config,
    {
      readToken: () => null,
      keyReadable,
      firewallClaims: { read: async () => null, claim: async () => false },
      fetch: () => Promise.reject(new Error("no provider request expected")),
    },
    { ...config, serverCa: null, now },
  );
}

const unused = async () => {
  throw new Error("unused");
};

const driverOptions = (
  store: Db,
  now = () => NOW,
): Parameters<typeof createCloudIssueVmDrivers>[0] => ({
  store,
  remoteVms: [],
  preparedVms: [],
  readToken: () => null,
  bootstrap: unused,
  now,
});

function hetznerDriver(
  db: Db,
  plugin: Plugin,
  current?: Awaited<ReturnType<typeof openHetznerUiSetup>>["current"],
  now?: () => number,
) {
  return createCloudIssueVmDrivers({
    ...driverOptions(db, now),
    setupVms: [withHetznerSetup(plugin, current)],
  }).hetzner!;
}

async function queuedHetznerVm(db: Db, spec?: Parameters<typeof recordIssueVmSteps>[1]["spec"]) {
  const { queue, workspace, userId } = await workspaceWithRunners(db);
  await queue("PAS-1");
  await db.transaction(insertHetznerPackageSteps);
  return db.transaction((q) =>
    recordIssueVmSteps(q, {
      workspaceId: workspace.id,
      memberUserId: userId,
      itemId: "PAS-1",
      provider: "hetzner",
      spec,
      now: NOW,
    }),
  );
}

test("new Hetzner VMs need placement, a readable token and a current quote for the same profile", () => {
  const config = loadHetznerIssueVmConfig({
    PAWS_HETZNER_ISSUE_VM: JSON.stringify({ ...input, placement: true }),
  })!;
  const places = (change: Partial<Config> = {}, quote: Partial<Config["quote"]> = {}) =>
    hetznerPlugin({ ...config, ...change, quote: { ...config.quote!, ...quote } }).canPlace();
  expect(places()).toBe(true);
  expect(places({ placement: false })).toBe(false);
  expect(places({}, { location: "ash" })).toBe(false);
  expect(places({}, { serverType: "cpx41" })).toBe(false);
  expect(places({}, { hourlyCeilingUsdMicros: 41_999 })).toBe(false);
  expect(places({}, { expiresAt: NOW })).toBe(false);
  expect(hetznerPlugin(config, () => false).canPlace()).toBe(false);
  expect(hetznerPlugin(config).catalogue.sizes()).toMatchObject([
    { cpu: 4, hourlyUsd: 0.042, stoppedHourlyUsd: 0.042 },
  ]);
});

test("an installed package cannot take over Hetzner servers yet", () => {
  const config = loadHetznerIssueVmConfig({ PAWS_HETZNER_ISSUE_VM: JSON.stringify(input) })!;
  const drivers = createCloudIssueVmDrivers({
    ...driverOptions({} as Db),
    installed: { providers: [hetznerPlugin(config)], bootstrap: unused },
  });
  expect(drivers.hetzner).toBeUndefined();
});

// Why: Every case drives the real sweep, driver and reservation, so only the provider answers are scripted.
async function createAttempt(options: {
  preflight?: (stop: () => void, pause: () => void) => void;
  settingsCurrent?: (stop: () => void) => boolean;
  stopAfterRecord?: boolean;
  spec?: Parameters<typeof recordIssueVmSteps>[1]["spec"];
}) {
  const { db, close } = await tempStore();
  try {
    const vmId = await queuedHetznerVm(db, options.spec);
    const config = loadHetznerIssueVmConfig({
      PAWS_HETZNER_ISSUE_VM: JSON.stringify({ ...input, placement: true }),
    })!;
    const open = () => db.run((q) => hasOpenHetznerAllocationSteps(q));
    let placement = true;
    let paidRequests = 0;
    let gone = false;
    let clock = NOW;
    const now = () => clock;
    const base = hetznerPlugin(config, () => placement);
    const plugin: Plugin = {
      ...base,
      billing: {
        ...base.billing,
        listOwned: async () => (paidRequests > 0 ? ["42", "11", "12"] : null),
        async deleteOwned(_name, ids) {
          gone = true;
          return [...ids];
        },
      },
      adapter: {
        ...base.adapter,
        verifyInbound: async () => {},
        status: async () => (paidRequests > 0 && !gone ? "stopped" : "missing"),
        async createFirstBoot(name, _spec, _operation, claim) {
          options.preflight?.(stop, () => (placement = false));
          await claim.beforeAllocate!();
          expect(await open()).toBe(true);
          paidRequests++;
          await claim.beforePowerOn({ name, id: "42" });
          throw new Error("The server did not start.");
        },
      },
    };
    const stoppable: Db = Object.assign(Object.create(db) as Db, {
      transaction: async (steps: Parameters<Db["transaction"]>[0]) => {
        const result = await db.transaction(steps);
        if (options.stopAfterRecord && (await open())) stop();
        return result;
      },
    });
    const sweep = createIssueVmSweep(db, {
      drivers: {
        hetzner: hetznerDriver(stoppable, plugin, () => options.settingsCurrent?.(stop) ?? true),
      },
      now: () => NOW,
    });
    const stop = () => void sweep.stop();
    await sweep();
    const recorded = await open();
    const attempted = paidRequests;
    const restarted = createIssueVmSweep(db, {
      drivers: { hetzner: hetznerDriver(db, plugin, undefined, now) },
      now,
    });
    placement = false;
    for (let pass = 0; pass < 4; pass++) {
      clock += 600_000;
      await restarted();
    }
    const vm = await db.run((q) => issueVmByIdSteps(q, vmId));
    return { recorded, paidRequests: attempted, state: vm?.state, open: await open(), vm };
  } finally {
    await close();
  }
}

test("a Hetzner create stopped before its record is saved sends no paid request", async () => {
  const nothing = { recorded: false, paidRequests: 0, state: "deleted", open: false };
  const refused = () => {
    throw new Error("The firewall has rules.");
  };
  expect(await createAttempt({ preflight: refused })).toMatchObject(nothing);
  expect(await createAttempt({ preflight: (_stop, pause) => pause() })).toMatchObject(nothing);
  expect(await createAttempt({ settingsCurrent: () => false })).toMatchObject(nothing);
  expect(
    await createAttempt({
      settingsCurrent: (stop) => {
        stop();
        return true;
      },
    }),
  ).toMatchObject(nothing);
}, 20_000);

test("a stop right after the record is saved still ends with a proven deletion and a closed bill", async () => {
  expect(await createAttempt({ stopAfterRecord: true })).toMatchObject({
    recorded: true,
    paidRequests: 1,
    state: "deleted",
    open: false,
  });
});

test("a request larger than the saved Hetzner server type is refused as too large", async () => {
  const { vm, ...result } = await createAttempt({
    spec: { ...DEFAULT_ISSUE_VM, vcpus: 64, memoryGb: 256 },
  });
  expect(result).toMatchObject({ recorded: false, paidRequests: 0, open: false });
  expect(vm?.failure).toContain("larger than any available issue VM");
});

test("the default-off Hetzner runtime bills only after preflight and holds until exact server and IP deletion", async () => {
  const { db, close } = await tempStore();
  try {
    const vmId = await queuedHetznerVm(db);
    const runnerId = workspaceId(NOW + 1);
    const { deps } = setupDeps();
    await (await openHetznerUiSetup(db, {}, endpoints)).save(form, deps);
    const active = await openHetznerUiSetup(db, {}, endpoints);
    const allocation = () => db.run((q) => hasOpenHetznerAllocationSteps(q));
    const ids = ["42", "11", "12"];
    let running = false;
    let disappeared = false;
    let allowed = false;
    const calls: string[] = [];
    const plugin = (config: Config, now = () => NOW): Plugin => {
      const base = hetznerPlugin(config, () => allowed, now);
      return {
        ...base,
        runnerBootstrap: {
          kind: "first-boot",
          runnerVersion,
          plan: () => ({ image: "ubuntu-24.04", startPoweredOff: true }),
          render: (request) => request.enrollment.token,
        },
        billing: {
          ...base.billing,
          listOwned: async () => ids,
          async deleteOwned(_name, requested) {
            expect(requested).toEqual(ids);
            await expect(allocation()).resolves.toBe(true);
            calls.push("confirm server and IP deletion");
            running = false;
            return ids;
          },
        },
        adapter: {
          ...base.adapter,
          createFirstBoot,
          verifyInbound: async () => void calls.push("verify firewall"),
          async delete() {
            throw new Error("raw cloud deletion bypass");
          },
          status: async () => (disappeared ? "missing" : running ? "running" : "stopped"),
        },
      };
    };
    const createFirstBoot: FirstBoot = async (name, spec, _operation, claim) => {
      calls.push("preflight");
      await expect(allocation()).resolves.toBe(false);
      await claim.beforeAllocate!();
      await expect(allocation()).resolves.toBe(true);
      await claim.beforePowerOn({ name, id: ids[0]! });
      calls.push("boot");
      running = true;
      await db.transaction(function* (q) {
        yield* enrollRunnerSteps(q, {
          tokenHash: workspaceTokenHash(spec.startupData!),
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
      return { name, id: ids[0]! };
    };
    expect(plugin(active.config!, () => active.config!.quote!.expiresAt).canPlace()).toBe(false);
    const current = plugin(active.config!);
    expect(current.canPlace()).toBe(false);
    allowed = true;
    expect(current.canPlace()).toBe(true);
    const sweep = createIssueVmSweep(db, {
      drivers: { hetzner: hetznerDriver(db, current, active.current) },
      now: () => NOW,
      canPlace: current.canPlace,
    });
    const row = () => db.run((q) => issueVmByIdSteps(q, vmId));
    await sweep();
    expect((await row())?.state).toBe("awake");
    expect(calls).toEqual(["preflight", "verify firewall", "boot"]);
    await expect(allocation()).resolves.toBe(true);
    // Invariant: Every Paws version reads and writes this form of the record. An open server from before an update is deleted through it.
    expect(await db.run((q) => vmAllocationForUpdateSteps(q, vmId))).toMatchObject({
      installationId: active.config!.installationId,
      serverType: "cpx31",
      location: "fsn1",
      hourlyUsdMicros: 42_000,
      serverId: "42",
      primaryIpv4Id: "11",
      primaryIpv6Id: "12",
    });
    await expect(active.save({ location: "nbg1" }, deps)).rejects.toThrow("still open");
    await expect(active.save({ token: "other-project" }, deps)).rejects.toThrow("still open");
    await active.save({ placement: false }, deps);
    const restarted = await openHetznerUiSetup(db, {}, endpoints);
    const paused = plugin({ ...restarted.config!, serverType: "cpx41" });
    const other = plugin({ ...restarted.config!, installationId: "another-account" });
    expect(paused.canPlace()).toBe(false);
    disappeared = true;
    const lifecycle = createIssueVmLifecycle(db, {
      drivers: { hetzner: hetznerDriver(db, paused) },
      now: () => NOW,
    });
    await lifecycle.start(vmId);
    expect((await row())?.state).toBe("deleting");
    const { generation } = (await row())!;
    await expect(
      hetznerDriver(db, other).delete(vmId, { generation, signal: AbortSignal.timeout(60_000) }),
    ).rejects.toThrow("Restore the original VM provider installation");
    await expect(allocation()).resolves.toBe(true);
    await createIssueVmSweep(db, {
      drivers: { hetzner: hetznerDriver(db, paused) },
      now: () => NOW,
      canPlace: paused.canPlace,
    })();
    expect((await row())?.state).toBe("deleted");
    await expect(allocation()).resolves.toBe(false);
    expect(calls).toEqual([
      "preflight",
      "verify firewall",
      "boot",
      "confirm server and IP deletion",
    ]);
  } finally {
    await close();
  }
});
