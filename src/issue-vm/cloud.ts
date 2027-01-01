import { updateSettingSteps } from "../db";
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
import { journal, journalCaught } from "../journal";
import { recordNetworkJoin } from "../vm-provider-checks";
import { workspaceId, workspaceSecret, workspaceTokenHash } from "../workspace";
import type { PreparedVmAdapter } from "./own-vms";
import { createPreparedIssueVms, type PreparedSnapshots } from "./prepared-vms";
import { createRemoteIssueVms, type RemoteVmAdapter } from "./remote-vms";
import { createProviderIssueVmDriver, IssueVmCreateAbandonedError } from "./driver";
import { tellIssueVmPhaseSteps, type IssueVmDriver, type IssueVmPhaseObserver } from "./lifecycle";
import { vmPluginValuesSteps } from "../plugin-settings";
import type { SetupVmPlugin, VmProviderPlugin } from "../plugins";
import { installedVmDriver, verifyRemoteWake, type InstalledVmDrivers } from "./plugin-driver";
import { pluginBilling } from "./plugin-billing";
import { createStartQueue } from "./start-queue";

const ENROLLMENT_MS = 10 * 60_000;
const STARTS_PER_MINUTE = 10;
const NAME = /^paws-(?:iv-)?([0-9a-z]{26})$/;

type BuiltInVm = Pick<VmProviderPlugin, "definition" | "catalogue" | "words">;

export type CloudIssueVmDriverOptions = {
  installed?: InstalledVmDrivers;
  setupVms?: readonly SetupVmPlugin[];
  store: Db;
  remoteVms: readonly (BuiltInVm & {
    adapter: RemoteVmAdapter;
    createWith(values: Readonly<Record<string, unknown>>): {
      runnerImage: boolean;
      standalone: boolean;
    };
  })[];
  preparedVms: readonly (BuiltInVm & { adapter: PreparedVmAdapter })[];
  readToken: (provider: string) => string | null | Promise<string | null>;
  bootstrap: (provider: string) => Promise<RunnerBootstrap>;
  /* Invariant: Rejects when a new VM at this provider could not reach Paws. */
  checkNetwork?: ((provider: string) => Promise<void>) | undefined;
  preparedSnapshots?(provider: string): PreparedSnapshots | undefined;
  now?: () => number;
  onPhase?: IssueVmPhaseObserver;
  clock?: BootstrapClock;
  /* Why: A network plugin may keep each VM as a lasting machine. Removing it when the VM is gone
   * keeps that network from filling with dead machines.
   */
  forgetNetworkMachine?: (vmId: string, provider: string) => Promise<unknown>;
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
    joinNetwork: async (vm) => (await load()).joinNetwork(vm),
    enroll: async (vm) => (await load()).enroll(vm),
    startRunner: async (vm, ...rest) => (await load()).startRunner(vm, ...rest),
    resetIdentity: async (vm) => (await load()).resetIdentity(vm),
    installAgents: async (vm, ...rest) => (await load()).installAgents(vm, ...rest),
    sealImage: async (vm) => (await load()).sealImage(vm),
    checkImage: async (vm) => (await load()).checkImage(vm),
  };
}

function recordingJoins(store: Db, now: () => number, bootstrap: RunnerBootstrap): RunnerBootstrap {
  return {
    ...bootstrap,
    async joinNetwork(vm) {
      const record = (ok: boolean) =>
        store.run((q) =>
          updateSettingSteps(
            q,
            "network-reach.v1",
            () => JSON.stringify({ vm, ok, at: now() }),
            now(),
          ),
        );
      try {
        const joined = await bootstrap.joinNetwork(vm);
        await record(true);
        if (joined === "joined") await recordNetworkJoin(store, { vm, outcome: joined, at: now() });
        return joined;
      } catch (error) {
        if (isBootstrapError(error) && !error.join) await record(false);
        if (isBootstrapError(error) && error.join !== undefined)
          await recordNetworkJoin(store, { vm, outcome: error.join, at: now() });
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
    bootstrap: async (provider: string) =>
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
        if (vm) yield* tellIssueVmPhaseSteps(q, options.onPhase, vm, now());
      }
    });
  }

  async function snapshot(definition: BuiltInVm["definition"], id: string) {
    return store.run(function* (q) {
      const vm = yield* issueVmByIdSteps(q, id);
      if (vm === null) return null;
      const target = { definition, workspaceId: vm.workspaceId };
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
      yield* tellIssueVmPhaseSteps(q, options.onPhase, vm, at);
    });
    return token;
  }

  const shared = {
    store,
    mintToken,
    now,
    onPhase: options.onPhase,
    reportProviderProgress: true,
  };

  const getVm =
    (adapter: { inspect(name: string): Promise<Omit<ProviderVm, "name"> | null> }) =>
    async (name: string) => {
      const vm = await adapter.inspect(name);
      if (vm === null) throw new ProvisioningError("getVm", "missing", `No VM ${name}`);
      return { name, ...vm };
    };

  const rowOf = ({ definition, catalogue }: BuiltInVm) => ({
    id: definition.name,
    label: definition.vm?.label ?? definition.name,
    ...definition.vm,
    catalogue,
  });

  const vms = (provider: string) => ({
    queue,
    readToken: () => options.readToken(provider),
    remember,
    ...(options.clock ? { clock: options.clock } : {}),
  });

  const before = (
    driver: IssueVmDriver,
    check: (() => Promise<unknown>) | undefined,
  ): IssueVmDriver =>
    check
      ? {
          ...driver,
          async create(id, call) {
            await check();
            return driver.create(id, call);
          },
        }
      : driver;
  const { checkNetwork } = options;
  /* Invariant: Goes around everything else, so a refusal reserves, bills and creates nothing. A VM that already exists keeps its address, so waking it isn't checked. */
  const inNetwork = (provider: string, driver: IssueVmDriver) =>
    before(driver, checkNetwork && (() => checkNetwork(provider)));

  const drivers: Record<string, IssueVmDriver> = {};
  for (const vm of options.remoteVms) {
    const { definition, adapter } = vm;
    const provider = definition.name;
    const machines = createRemoteIssueVms({
      ...vms(provider),
      adapter,
      loadBootstrap: () => options.bootstrap(provider),
      loadSettings: () =>
        store.run(function* (q) {
          const target = { definition, workspaceId: null };
          return vm.createWith((yield* vmPluginValuesSteps(q, target)).values);
        }),
    });
    drivers[provider] = inNetwork(
      provider,
      createProviderIssueVmDriver(rowOf(vm), machines, {
        ...shared,
        words: vm.words,
        snapshot: () => null,
        verifyWake: verifyRemoteWake(adapter),
        getVm: getVm(adapter),
      }),
    );
  }
  for (const vm of options.preparedVms) {
    const { definition, adapter } = vm;
    const provider = definition.name;
    const machines = createPreparedIssueVms({
      ...vms(provider),
      provider,
      deletedOnStop: definition.vm?.deletedOnStop,
      adapter,
      rememberedId: (name) => issueVmProviderVmId(store, name),
      bootstrap: lazyBootstrap(() => options.bootstrap(provider)),
      prepared: options.preparedSnapshots?.(provider),
    });
    const driver = createProviderIssueVmDriver(rowOf(vm), machines, {
      ...shared,
      words: vm.words,
      snapshot: (id) => snapshot(definition, id),
      getVm: getVm(adapter),
    });
    drivers[provider] = inNetwork(
      provider,
      before(driver, () => options.bootstrap(provider)),
    );
  }
  const { installed, setupVms = [] } = given;
  const plugins = [
    // Invariant: Without settings a plugin gets no driver. One that knew no account could take a server for deleted.
    ...setupVms.filter(({ setup }) => setup.ready).map((plugin) => ({ plugin, own: true })),
    ...(installed?.providers ?? []).map((plugin) => ({ plugin, own: false })),
  ];
  for (const { plugin, own } of plugins) {
    const id = plugin.definition.name;
    if (id === "host" || (plugin.definition.vm?.onlyAdminServers && !own) || id in drivers)
      continue;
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
      if (driver) {
        const guarded: IssueVmDriver = {
          ...billing.guard(driver),
          ...(own ? { onlyAdminServers: true } : {}),
        };
        const remote = plugin.runnerBootstrap?.kind === "remote-exec";
        drivers[id] = remote ? inNetwork(id, guarded) : guarded;
      }
    } catch {
      journal(`Could not initialize the issue VM driver for ${id}.`);
    }
  }
  const forget = given.forgetNetworkMachine;
  if (forget === undefined) return drivers;
  return Object.fromEntries(
    Object.entries(drivers).map(([provider, driver]) => [
      provider,
      {
        ...driver,
        async delete(id, call) {
          await driver.delete(id, call);
          // Why: The VM is already gone. A network that can't be reached must not keep the delete open.
          await forget(id, provider).catch((error: unknown) =>
            journalCaught(error, "cloud.forgetNetworkMachine", null),
          );
        },
      } satisfies IssueVmDriver,
    ]),
  );
}
