import { configFromSections, issueVmSettings } from "../config";
import {
  createRunnerEnrollmentSteps,
  issueVmByIdSteps,
  issueVmProviderIdSteps,
  lockIssueVmSteps,
  markIssueVmTokenMintedSteps,
  readSettingSectionsSteps,
  setIssueVmProviderIdSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
} from "../db";
import {
  isBootstrapError,
  ProvisioningError,
  type BoatProvider,
  type BootstrapClock,
  type ExeDev,
  type ExeDevBootstrap,
  type InstaBox,
  type ProviderVm,
} from "../provisioning";
import { recordTailnetJoin } from "../vm-provider-checks";
import { workspaceId, workspaceSecret, workspaceTokenHash } from "../workspace";
import { createBoatIssueVmDriver, createBoatIssueVms } from "./boat";
import { createExeDevIssueVms, type IssueExeDevVmAdapter } from "./exe-dev";
import { createProviderIssueVmDriver, IssueVmCreateAbandonedError } from "./driver";
import { createInstaBoxIssueVmDriver, createInstaBoxIssueVms } from "./instabox";
import type { IssueVmDriver, IssueVmPhaseObserver } from "./lifecycle";
import { issueVmSpendLimitSteps, type PricedIssueVmProvider } from "./spend";
import { createStartQueue } from "./start-queue";

const ENROLLMENT_MS = 10 * 60_000;
const STARTS_PER_MINUTE = 10;
const NAME = /^paws-(?:iv-)?([0-9a-z]{26})$/;

export type CloudIssueVmDriverOptions = {
  store: Db;
  exeDev: ExeDev;
  exeDevVmAdapter?: IssueExeDevVmAdapter;
  boat: BoatProvider;
  instaBox: Omit<InstaBox, "listVms" | "listSizes">;
  readToken: (provider: PricedIssueVmProvider) => string | null | Promise<string | null>;
  bootstrap: (provider: PricedIssueVmProvider) => Promise<ExeDevBootstrap>;
  now?: () => number;
  onPhase?: IssueVmPhaseObserver;
  clock?: BootstrapClock;
};

export async function issueVmProviderVmId(store: Db, name: string): Promise<string | null> {
  const id = NAME.exec(name)?.[1];
  if (id === undefined) return null;
  return store.run((q) => issueVmProviderIdSteps(q, id.toUpperCase()));
}

function lazyBootstrap(load: () => Promise<ExeDevBootstrap>): ExeDevBootstrap {
  return {
    startInstall: async (vm, token) => (await load()).startInstall(vm, token),
    installStatus: async (vm, mode) => (await load()).installStatus(vm, mode),
    installFailure: async (vm, token) => (await load()).installFailure(vm, token),
    stageToken: async (vm, token) => (await load()).stageToken(vm, token),
    joinTailnet: async (vm) => (await load()).joinTailnet(vm),
    enroll: async (vm) => (await load()).enroll(vm),
    startRunner: async (vm, mode) => (await load()).startRunner(vm, mode),
    resetIdentity: async (vm) => (await load()).resetIdentity(vm),
  };
}

function recordingJoins(store: Db, now: () => number, bootstrap: ExeDevBootstrap): ExeDevBootstrap {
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
): Record<PricedIssueVmProvider, IssueVmDriver> {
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
    const id = NAME.exec(name)?.[1];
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
      return (yield* issueVmSpendLimitSteps(q, vm.workspaceId)).snapshots[provider];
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
    reportProviderProgress: provider === "exe-dev" && options.exeDevVmAdapter !== undefined,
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

  return {
    "exe-dev": createProviderIssueVmDriver(
      "exe-dev",
      createExeDevIssueVms({
        ...vms("exe-dev"),
        exeDev: options.exeDev,
        ...(options.exeDevVmAdapter ? { adapter: options.exeDevVmAdapter } : {}),
        loadBootstrap: () => options.bootstrap("exe-dev"),
        loadSettings: () =>
          store.run(function* (q) {
            const sections = yield* readSettingSectionsSteps(q, ["issue_vm"]);
            return issueVmSettings(configFromSections(sections).issueVm);
          }),
      }),
      shared("exe-dev", async (name) => {
        if (!options.exeDevVmAdapter) return options.exeDev.getVm(name);
        const vm = await options.exeDevVmAdapter.inspect(name);
        if (vm === null) throw new ProvisioningError("getVm", "missing", `No VM ${name}`);
        return { name, ...vm };
      }),
    ),
    boat: checked(
      "boat",
      createBoatIssueVmDriver(
        createBoatIssueVms({
          boat: options.boat,
          bootstrap: lazyBootstrap(() => options.bootstrap("boat")),
          ...vms("boat"),
        }),
        shared("boat", (name) => options.boat.getVm(name)),
      ),
    ),
    instabox: checked(
      "instabox",
      createInstaBoxIssueVmDriver(
        createInstaBoxIssueVms({
          instaBox: options.instaBox,
          bootstrap: lazyBootstrap(() => options.bootstrap("instabox")),
          ...vms("instabox"),
        }),
        shared("instabox", (name) => options.instaBox.getVm(name)),
      ),
    ),
  };
}
