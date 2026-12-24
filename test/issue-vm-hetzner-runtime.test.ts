import { openHetznerUiProfile } from "../src/issue-vm/hetzner-ui-profile";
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
  loadHetznerIssueVmConfig,
  recordIssueVmSteps,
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

const catalogue = (profile = input, allow = true) => ({
  PAWS_HETZNER_UI_PROFILES: JSON.stringify({
    staging: {
      ...profile,
      quote: { ...profile.quote, expiresAt: Math.max(NOW, Date.now()) + 600_000 },
    },
  }),
  ...(allow ? { PAWS_HETZNER_UI_ALLOW_PLACEMENT: "1" } : {}),
});

test("operator-selected Hetzner profiles cannot be remapped or bypass the host veto", async () => {
  const { db, close } = await tempStore();
  try {
    const picker = await openHetznerUiProfile(db, catalogue());
    expect(picker.config).toBeNull();
    expect(picker.profiles).toEqual([
      { value: "staging", label: expect.stringContaining("existing firewall") },
    ]);
    await expect(picker.select("unapproved")).rejects.toThrow("approved quote");
    await picker.select("staging");
    await expect(picker.select("staging")).rejects.toThrow("already owns a Hetzner profile");
    const first = await openHetznerUiProfile(db, catalogue());
    expect(first.config).toMatchObject({
      installationId: "isolated-paws",
      firewallId: 4,
      placement: false,
    });
    await first.setPlacement(true);
    const vetoed = await openHetznerUiProfile(db, catalogue(input, false));
    expect(vetoed.config?.placement).toBe(false);
    await expect(vetoed.setPlacement(true)).rejects.toThrow("explicit host approval");
    const changed = await openHetznerUiProfile(
      db,
      catalogue({ ...input, installationId: "wrong-cloud-project", firewallId: 17 }),
    );
    expect(changed.config).toMatchObject({
      installationId: "isolated-paws",
      firewallId: 4,
      placement: false,
    });
    await expect(changed.select("staging")).rejects.toThrow();
    const removed = await openHetznerUiProfile(db, {});
    expect(removed.config).toMatchObject({
      installationId: "isolated-paws",
      firewallId: 4,
      placement: false,
    });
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
    await (await openHetznerUiProfile(db, catalogue())).select("staging");
    const installed = await openHetznerUiProfile(db, catalogue());
    await installed.setPlacement(true);
    const active = await openHetznerUiProfile(db, catalogue());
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
    await active.setPlacement(false);
    await expect(active.select("staging")).rejects.toThrow();
    const restarted = await openHetznerUiProfile(db, catalogue());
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
