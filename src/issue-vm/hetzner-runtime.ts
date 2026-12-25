import { z } from "zod";
import type { EnvSource } from "../config";
import { hetznerAllocationForUpdateSteps, type Db, type HetznerAllocationIdentity } from "../db";
import type { VmRunnerBootstrap } from "../plugins";
import { MINIMUM_RUNNER_VERSION, runnerReleaseAtLeast } from "../runner-protocol";
import { createFirstBootIssueVmDriver, type FirstBootIssueVmAdapter } from "./first-boot";
import {
  reserveHetznerIssueVmAllocation,
  recordHetznerIssueVmAllocation,
  finishHetznerIssueVmAllocation,
} from "./hetzner-allocation";
import type { IssueVmPhaseObserver } from "./lifecycle";

const cloudKey = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

const installation = z.strictObject({
  placement: z.boolean().default(false),
  serverType: cloudKey,
  image: z.string().regex(/^ubuntu-[0-9]{2}\.[0-9]{2}$/),
  location: cloudKey,
  firewallId: positive.optional(),
  installationId: cloudKey,
  size: z.strictObject({ vcpus: positive, memoryGb: positive, diskGb: positive }),
  runnerVersion: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/),
  runnerSha256: z
    .strictObject({ amd64: digest.optional(), arm64: digest.optional() })
    .refine(({ amd64, arm64 }) => amd64 !== undefined || arm64 !== undefined),
  controlPlaneUrl: z.url(),
  runnerApiUrl: z.url(),
  serverCaFile: z.string().min(1).optional(),
  quote: z.strictObject({
    currency: z.literal("USD"),
    location: cloudKey,
    serverType: cloudKey,
    serverHourlyUsdMicros: positive,
    primaryIpv4HourlyUsdMicros: positive,
    hourlyCeilingUsdMicros: positive,
    expiresAt: positive,
  }),
});

export function loadHetznerIssueVmConfig(
  source: EnvSource,
  purpose: "create" | "cleanup" = "create",
) {
  const raw = source.PAWS_HETZNER_ISSUE_VM;
  if (raw === undefined || raw.trim() === "") return null;
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new Error("PAWS_HETZNER_ISSUE_VM must be valid JSON.");
  }
  const parsed = installation.safeParse(input);
  if (!parsed.success)
    throw new Error(
      "PAWS_HETZNER_ISSUE_VM requires an approved stock Ubuntu profile, runner release, and USD quote.",
    );
  const config = parsed.data;
  if (purpose === "create" && !runnerReleaseAtLeast(config.runnerVersion, MINIMUM_RUNNER_VERSION))
    throw new Error("The Hetzner issue VM runner package is below the minimum supported version.");
  return config;
}

type ProviderAllocation = { serverId: string; ipv4Id: string; ipv6Id: string };
type HetznerRuntimeAdapter = FirstBootIssueVmAdapter & {
  inventoryOwnedAllocation(name: string): Promise<ProviderAllocation | null>;
  deleteOwnedAllocation(name: string, identity: ProviderAllocation): Promise<ProviderAllocation>;
};

const recordOf = (ids: ProviderAllocation): HetznerAllocationIdentity => ({
  serverId: ids.serverId,
  primaryIpv4Id: ids.ipv4Id,
  primaryIpv6Id: ids.ipv6Id,
});

export function createHetznerIssueVmRuntime(
  store: Db,
  config: NonNullable<ReturnType<typeof loadHetznerIssueVmConfig>>,
  plugin: {
    adapter: HetznerRuntimeAdapter;
    runnerBootstrap: Extract<VmRunnerBootstrap, { kind: "first-boot" }> | null;
  },
  onPhase?: IssueVmPhaseObserver,
  now = Date.now,
  tokenReadable: () => boolean = () => true,
  settingsCurrent?: Parameters<typeof reserveHetznerIssueVmAllocation>[1]["settingsCurrent"],
) {
  if (!plugin.runnerBootstrap) throw new Error("Missing trusted Hetzner first-boot configuration.");
  const { adapter, runnerBootstrap: bootstrap } = plugin;
  const placement = () =>
    config.placement &&
    tokenReadable() &&
    config.quote.expiresAt > now() &&
    config.quote.location === config.location &&
    config.quote.serverType === config.serverType &&
    config.quote.hourlyCeilingUsdMicros >=
      config.quote.serverHourlyUsdMicros + config.quote.primaryIpv4HourlyUsdMicros;
  const driver = createFirstBootIssueVmDriver({
    store,
    adapter,
    bootstrap,
    size: config.size,
    onPhase,
    now,
    runnerVersion: config.runnerVersion,
    canCreate: placement,
    allocation: {
      async reserve(vmId, call) {
        const outcome = await reserveHetznerIssueVmAllocation(store, {
          vmId,
          generation: call.generation,
          now: now(),
          installationId: config.installationId,
          serverType: config.serverType,
          location: config.location,
          quote: config.quote,
          settingsCurrent,
        });
        if (!outcome.ok) throw new Error(`Hetzner allocation refused: ${outcome.reason}.`);
      },
      async confirm(vmId, vm, call) {
        const observed = await adapter.inventoryOwnedAllocation(vm.name);
        if (!observed || observed.serverId !== vm.id)
          throw new Error("The Hetzner server and IP ownership could not be verified before boot.");
        call.signal.throwIfAborted();
        const ok = await recordHetznerIssueVmAllocation(store, {
          vmId,
          generation: call.generation,
          now: now(),
          identity: recordOf(observed),
        });
        if (!ok) throw new Error("The Hetzner allocation no longer belongs to this create.");
      },
      async remove(vmId, name, call) {
        const allocation = await store.transaction((q) => hetznerAllocationForUpdateSteps(q, vmId));
        if (allocation === null || allocation.endedAt !== null) return;
        if (allocation.installationId !== config.installationId)
          throw new Error(
            "Restore the original Hetzner installation configuration before cleanup.",
          );
        let { serverId, primaryIpv4Id, primaryIpv6Id } = allocation;
        if (!serverId || !primaryIpv4Id || !primaryIpv6Id) {
          const seen = await adapter.inventoryOwnedAllocation(name);
          if (!seen)
            throw new Error(
              "A possibly allocated Hetzner server needs an authoritative ownership receipt; billing remains open.",
            );
          call.signal.throwIfAborted();
          const identity = recordOf(seen);
          const recorded = await recordHetznerIssueVmAllocation(store, {
            vmId,
            generation: call.generation,
            now: now(),
            identity,
          });
          if (!recorded) throw new Error("The Hetzner deletion claim changed.");
          ({ serverId, primaryIpv4Id, primaryIpv6Id } = identity);
        }
        call.signal.throwIfAborted();
        const gone = await adapter.deleteOwnedAllocation(name, {
          serverId,
          ipv4Id: primaryIpv4Id,
          ipv6Id: primaryIpv6Id,
        });
        call.signal.throwIfAborted();
        const closed = await finishHetznerIssueVmAllocation(store, {
          vmId,
          generation: call.generation,
          now: now(),
          proof: { kind: "deleted", ...recordOf(gone) },
        });
        if (!closed) throw new Error("Hetzner deletion was not accepted for the current claim.");
      },
    },
  });
  return { driver, placement, size: config.size };
}
