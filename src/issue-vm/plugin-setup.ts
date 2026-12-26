import { readVmProviderToken, saveVmProviderToken } from "../config";
import {
  claimSettingSteps,
  openVmAllocationsSteps,
  readSettingForUpdateSteps,
  readSettingSteps,
  updateSettingSteps,
  type Db,
  type Q,
} from "../db";
import { journal } from "../journal";
import {
  PLUGIN_API_VERSION,
  SETUP_VM_PACKAGES,
  type SetupVmPlugin,
  type VmPluginHost,
  type VmPluginSetupHost,
  type VmProviderPlugin,
} from "../plugins";
import { latestRunnerRelease, runnerPackageSha256 } from "../provisioning";
import { MINIMUM_RUNNER_VERSION, runnerReleaseAtLeast } from "../runner-protocol";

export type VmPluginHostOptions = Pick<VmPluginSetupHost, "publicUrl" | "serverCa"> & {
  store: Db;
  home: string;
  source: Readonly<Record<string, string | undefined>>;
  runnerAddress: VmPluginSetupHost["runner"]["address"];
  runnerVersion: string | null;
  vmId(provider: string, name: string): Promise<string | null>;
};

/* Invariant: These names hold settings that existing servers depend on, so they never change. */
export function vmSetupKey(provider: string, name: string) {
  // Security: A plugin names a setting of its own provider only.
  if (!/^[a-z0-9][a-zA-Z0-9._-]{0,150}$/.test(name)) throw new Error("Invalid VM plugin setting.");
  return name.startsWith("firewall.claim.")
    ? `${provider}.${name}`
    : `vm-provider.${provider}.${name}`;
}

export function* vmSetupCurrentSteps(q: Q, { definition, setup }: VmProviderPlugin) {
  if (!setup?.current) return true;
  return setup.current(yield* readSettingForUpdateSteps(q, vmSetupKey(definition.name, "setup")));
}

function setupHost(provider: string, options: VmPluginHostOptions): VmPluginSetupHost {
  const { store, home, source, runnerAddress, runnerVersion } = options;
  const variable = `PAWS_${provider.toUpperCase().replaceAll("-", "_")}_ISSUE_VM`;
  return {
    operatorProfile: source[variable],
    publicUrl: options.publicUrl,
    serverCa: options.serverCa,
    runner: {
      address: runnerAddress && { url: runnerAddress.url, port: runnerAddress.port },
      accepts: (version) => runnerReleaseAtLeast(version, MINIMUM_RUNNER_VERSION),
      latest: async () => runnerVersion ?? (await latestRunnerRelease()),
      sha256: (version, architecture) => runnerPackageSha256(version, architecture),
    },
    keyReadable() {
      try {
        return readVmProviderToken(home, provider, false) !== null;
      } catch {
        return false;
      }
    },
    saveKey: (key, { first = false } = {}) => saveVmProviderToken(home, provider, key, first),
    hasOpenVms: async () =>
      (await store.run((q) => openVmAllocationsSteps(q, provider))).length > 0,
    read: (name) => store.run((q) => readSettingSteps(q, vmSetupKey(provider, name))),
    replace: (name, from, to, { onlyWithoutVms = false } = {}) =>
      store.transaction(function* (q) {
        const key = vmSetupKey(provider, name);
        if (from !== null && (yield* readSettingForUpdateSteps(q, key)) !== from) return "changed";
        if (onlyWithoutVms && (yield* openVmAllocationsSteps(q, provider)).length > 0)
          return "open_vm";
        if (from === null)
          return (yield* claimSettingSteps(q, key, to, Date.now())) ? "saved" : "changed";
        yield* updateSettingSteps(q, key, () => to);
        return "saved";
      }),
  };
}

export function createVmPluginHost(options: VmPluginHostOptions) {
  return (provider: string): VmPluginHost => ({
    readKey: async () => readVmProviderToken(options.home, provider),
    vmId: (name) => options.vmId(provider, name),
    // Security: Only a provider that Paws knows to keep its own settings gets to them.
    ...(SETUP_VM_PACKAGES.some(({ id }) => id === provider)
      ? { setup: setupHost(provider, options) }
      : {}),
  });
}

/* Invariant: Exactly one copy runs for each of these providers. An installed one takes the bundled one's place and gets the same key and settings, so it knows every server that the other made. */
export async function startSetupVms<T extends { vmProviders: readonly VmProviderPlugin[] }>(
  installed: T,
  host: (provider: string) => VmPluginHost,
) {
  const setupVms: SetupVmPlugin[] = [];
  for (const { id, create, complete } of SETUP_VM_PACKAGES) {
    const found = installed.vmProviders.find(({ definition }) => definition.name === id);
    const usable = found && complete(found) ? found : null;
    if (usable?.setup.ready) {
      setupVms.push(usable);
      continue;
    }
    // Why: An installed copy that can't use settings the bundled one understands would leave a paid server without anyone to delete it.
    const bundled = await create({ apiVersion: PLUGIN_API_VERSION, vm: host(id) });
    const installedStays = usable !== null && !bundled.setup.ready;
    if (found && !installedStays)
      journal(`The installed ${id} plugin can't run here. Paws uses its own copy.`);
    setupVms.push(installedStays ? usable : bundled);
  }
  return {
    ...installed,
    setupVms,
    vmProviders: installed.vmProviders.filter(
      ({ definition }) => !SETUP_VM_PACKAGES.some(({ id }) => id === definition.name),
    ),
  };
}
