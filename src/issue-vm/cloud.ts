import {
  createRunnerEnrollmentSteps,
  issueVmByIdSteps,
  issueVmProviderIdSteps,
  lockIssueVmSteps,
  markIssueVmTokenMintedSteps,
  setIssueVmProviderIdSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
} from "../db";
import {
  isBootstrapError,
  ProvisioningError,
  type BootstrapClock,
  type RunnerBootstrap,
  type ProviderVm,
} from "../provisioning";
import { journal } from "../journal";
import { recordTailnetJoin } from "../vm-provider-checks";
import { workspaceId, workspaceSecret, workspaceTokenHash } from "../workspace";
import {
  createBoatIssueVmDriver,
  createBoatIssueVms,
  type IssueBoatVmAdapter,
  type PreparedSnapshots,
} from "./boat";
import { createRemoteIssueVms, type RemoteVmAdapter } from "./remote-vms";
import { createProviderIssueVmDriver, IssueVmCreateAbandonedError } from "./driver";
import type { IssueVmDriver, IssueVmPhaseObserver } from "./lifecycle";
import type { PricedIssueVmProvider } from "./spend";
import { vmPluginValuesSteps } from "../plugin-settings";
import {
  boatVmDefinition,
  exeDevCatalogue,
  exeDevVmDefinition,
  type SetupVmPlugin,
} from "../plugins";
import { installedVmDriver, verifyRemoteWake, type InstalledVmDrivers } from "./plugin-driver";
import { pluginBilling } from "./plugin-billing";
import { createStartQueue } from "./start-queue";

const ENROLLMENT_MS = 10 * 60_000;
const STARTS_PER_MINUTE = 10;
const NAME = /^paws-(?:iv-)?([0-9a-z]{26})$/;

export type CloudIssueVmDriverOptions = {
  installed?: InstalledVmDrivers;
  setupVms?: readonly SetupVmPlugin[];
  store: Db;
  exeDevVmAdapter: RemoteVmAdapter;
  boatVmAdapter: IssueBoatVmAdapter;
  readToken: (provider: PricedIssueVmProvider) => string | null | Promise<string | null>;
  bootstrap: (provider: PricedIssueVmProvider) => Promise<RunnerBootstrap>;
  preparedSnapshots?(provider: string): PreparedSnapshots | undefined;
  now?: () => number;
  onPhase?: IssueVmPhaseObserver;
  clock?: BootstrapClock;
};

export async function issueVmProviderVmId(store: Db, name: string): Promise<string | null> {
  const id = NAME.exec(name)?.[1];
  if (id === undefined) return null;
  return store.run((q) => issueVmProviderIdSteps(q, id.toUpperCase()));
}

/* Security: Answers only for VMs that Paws created through this provider. */
export async function pluginVmId(store: Db, provider: string, name: string) {
  const id = /-([0-9a-z]{26})$/.exec(name)?.[1]?.toUpperCase();
  if (id === undefined) return null;
  return store.run(function* (q) {
    const vm = yield* issueVmByIdSteps(q, id);
    return vm?.provider === provider ? yield* issueVmProviderIdSteps(q, id) : null;
  });
}

export function lazyBootstrap(
  load: () => Promise<RunnerBootstrap>,
): Omit<RunnerBootstrap, "installKey"> {
  return {
    startInstall: async (vm, token) => (await load()).startInstall(vm, token),
    installStatus: async (vm, mode) => (await load()).installStatus(vm, mode),
    installFailure: async (vm, token) => (await load()).installFailure(vm, token),
    stageToken: async (vm, token) => (await load()).stageToken(vm, token),
    joinTailnet: async (vm) => (await load()).joinTailnet(vm),
    enroll: async (vm) => (await load()).enroll(vm),
    startRunner: async (vm, mode) => (await load()).startRunner(vm, mode),
    resetIdentity: async (vm) => (await load()).resetIdentity(vm),
    installAgents: async (vm, ...rest) => (await load()).installAgents(vm, ...rest),
    sealImage: async (vm) => (await load()).sealImage(vm),
    checkImage: async (vm) => (await load()).checkImage(vm),
  };
}

function recordingJoins(store: Db, now: () => number, bootstrap: RunnerBootstrap): RunnerBootstrap {
  return {
    ...bootstrap,
    async joinTailnet(vm) {
      try {
        const joined = await bootstrap.joinTailnet(vm);
        if (joined === "joined") await recordTailnetJoin(store, { vm, outcome: joined, at: now() });
        return joined;
      } catch (error) {
        if (isBootstrapError(error) && error.join !== undefined)
          await recordTailnetJoin(store, { vm, outcome: error.join, at: now() });
        throw error;
      }
    },
  };
}

export function createCloudIssueVmDrivers(
  given: CloudIssueVmDriverOptions,
): Record<string, IssueVmDriver> {
  const { store } = given;
  const now = given.now ?? Date.now;
  const options = {
    ...given,
    bootstrap: async (provider: PricedIssueVmProvider) =>
      recordingJoins(store, now, await given.bootstrap(provider)),
  };
  const queue = createStartQueue({
    startsPerMinute: STARTS_PER_MINUTE,
    ...(options.clock ? { clock: options.clock } : {}),
  });

  async function remember(name: string, providerVmId: string, imageFallback?: boolean) {
    const id = /-([0-9a-z]{26})$/.exec(name)?.[1];
    if (id === undefined) throw new Error(`${name} is not an issue VM name`);
    await store.transaction(function* (q) {
      const vmId = id.toUpperCase();
      yield* setIssueVmProviderIdSteps(q, {
        id: vmId,
        providerVmId,
        now: now(),
        ...(imageFallback === undefined ? {} : { imageFallback }),
      });
      if (options.onPhase) {
        const vm = yield* issueVmByIdSteps(q, vmId);
        if (vm) yield* options.onPhase(q, vm.itemId, now());
      }
    });
  }

  async function snapshot(provider: PricedIssueVmProvider, id: string) {
    if (provider === "exe-dev") return null;
    return store.run(function* (q) {
      const vm = yield* issueVmByIdSteps(q, id);
      if (vm === null) return null;
      const { workspaceId: owner } = vm;
      const target = { definition: boatVmDefinition, workspaceId: owner };
      const { snapshot: chosen } = (yield* vmPluginValuesSteps(q, target)).values;
      return typeof chosen === "string" ? chosen : null;
    });
  }

  async function mintToken(id: string, generation: number) {
    const at = now();
    const token = workspaceSecret();
    await store.transaction(function* (q) {
      const vm = yield* lockIssueVmSteps(q, id);
      if (vm === null) throw new Error(`There is no issue VM ${id}`);
      if (vm.generation !== generation || vm.operation !== "create")
        throw new IssueVmCreateAbandonedError(id, generation);
      const member = yield* workspaceMemberSteps(q, vm.workspaceId, vm.memberUserId);
      if (!workspaceMemberUsable(member))
        throw new Error(`The owner of issue VM ${id} is no longer a workspace member`);
      yield* createRunnerEnrollmentSteps(q, {
        id: workspaceId(at),
        tokenHash: workspaceTokenHash(token),
        workspaceId: vm.workspaceId,
        userId: vm.memberUserId,
        name: `paws-vm-${id.toLowerCase()}`,
        expiresAt: at + ENROLLMENT_MS,
        now: at,
        issueVmId: id,
      });
      yield* markIssueVmTokenMintedSteps(q, { id, now: at });
      if (options.onPhase) yield* options.onPhase(q, vm.itemId, at);
    });
    return token;
  }

  const shared = (
    provider: PricedIssueVmProvider,
    getVm: (name: string) => Promise<ProviderVm>,
  ) => ({
    store,
    getVm,
    snapshot: (id: string) => snapshot(provider, id),
    mintToken,
    now,
    onPhase: options.onPhase,
    reportProviderProgress: true,
  });

  const vms = (provider: PricedIssueVmProvider) => ({
    queue,
    readToken: () => options.readToken(provider),
    remember,
    ...(options.clock ? { clock: options.clock } : {}),
  });

  const checked = (provider: PricedIssueVmProvider, driver: IssueVmDriver): IssueVmDriver => ({
    ...driver,
    async create(id, call) {
      await options.bootstrap(provider);
      return driver.create(id, call);
    },
  });

  const drivers: Record<string, IssueVmDriver> = {
    "exe-dev": createProviderIssueVmDriver(
      { id: exeDevVmDefinition.name, ...exeDevVmDefinition.vm, catalogue: exeDevCatalogue },
      createRemoteIssueVms({
        ...vms("exe-dev"),
        adapter: options.exeDevVmAdapter,
        loadBootstrap: () => options.bootstrap("exe-dev"),
        loadSettings: () =>
          store.run(function* (q) {
            const target = { definition: exeDevVmDefinition, workspaceId: null };
            const { values } = yield* vmPluginValuesSteps(q, target);
            return {
              exeDevImage: values.exeDevImage === true,
              exeDevStandalone: values.exeDevStandalone === true,
            };
          }),
      }),
      {
        verifyWake: verifyRemoteWake(options.exeDevVmAdapter),
        ...shared("exe-dev", async (name) => {
          const vm = await options.exeDevVmAdapter.inspect(name);
          if (vm === null) throw new ProvisioningError("getVm", "missing", `No VM ${name}`);
          return { name, ...vm };
        }),
      },
    ),
    boat: checked(
      "boat",
      createBoatIssueVmDriver(
        createBoatIssueVms({
          adapter: options.boatVmAdapter,
          rememberedId: (name) => issueVmProviderVmId(store, name),
          bootstrap: lazyBootstrap(() => options.bootstrap("boat")),
          prepared: options.preparedSnapshots?.("boat"),
          ...vms("boat"),
        }),
        shared("boat", async (name) => {
          const vm = await options.boatVmAdapter.inspect(name);
          if (vm === null) throw new ProvisioningError("getVm", "missing", `No VM ${name}`);
          return vm;
        }),
      ),
    ),
  };
  const { installed, setupVms = [] } = given;
  const plugins = [
    // Invariant: Without settings a plugin gets no driver. One that knew no account could take a server for deleted.
    ...setupVms.filter(({ setup }) => setup.ready).map((plugin) => ({ plugin, own: true })),
    ...(installed?.providers ?? []).map((plugin) => ({ plugin, own: false })),
  ];
  for (const { plugin, own } of plugins) {
    const id = plugin.definition.name;
    if (id === "host" || (id === "hetzner" && !own) || id in drivers) continue;
    try {
      const billing = pluginBilling(plugin, store, now, own);
      const driver = installedVmDriver(plugin, {
        startupSettings: installed?.startupSettings,
        billing,
        store,
        now,
        mintToken,
        remember,
        clock: given.clock,
        onPhase: given.onPhase,
        reportProviderProgress: true,
        prepared: options.preparedSnapshots?.(id),
        runnerVersion: installed?.runnerVersion,
        loadBootstrap: async () => {
          if (!installed) throw new Error(`No runner bootstrap for ${id}.`);
          return recordingJoins(store, now, await installed.bootstrap(plugin));
        },
      });
      if (driver) drivers[id] = billing.guard(driver);
    } catch {
      journal(`Could not initialize the issue VM driver for ${id}.`);
    }
  }
  return drivers;
}
