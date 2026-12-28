import { insertPluginPackageSteps, openVmAllocationsSteps, type Db, type Q } from "../src/db";
import { createNewVmRunnerRelease } from "../src/issue-vm";
import { createVmPluginHost, vmSetupCurrentSteps } from "../src/issue-vm/plugin-setup";
import { latestRunnerRelease } from "../src/provisioning";
import type { SetupVmPlugin, VmProviderPlugin } from "../src/plugins";
import { hetznerVmSettings } from "../packages/plugin-hetzner/src/plugin";
import { openHetznerSetup, type HetznerEndpoints } from "../packages/plugin-hetzner/src/setup";

type Source = { PAWS_HETZNER_ISSUE_VM?: string };

/* Why: The host that a running Paws gives the plugin, on a test database. */
export function hetznerHost(
  store: Db,
  options: Partial<Parameters<typeof createVmPluginHost>[0]> = {},
) {
  return createVmPluginHost({
    store,
    home: "/nonexistent",
    source: {},
    publicUrl: "https://paws.example.com",
    serverCa: null,
    runnerRelease: createNewVmRunnerRelease({
      installed: null,
      latest: () => latestRunnerRelease(),
    }),
    vmId: async () => null,
    ...options,
  });
}

/* Why: Paws reserves a server only while the package is installed. */
export const insertHetznerPackageSteps = (q: Q) =>
  insertPluginPackageSteps(q, {
    package: "@pmdroid/paws-plugin-hetzner",
    version: "1.0.0",
    kind: "vm-provider",
    pluginId: "hetzner",
    manifest: {},
    integrity: "sha512-test",
    sha256: "test",
    code: new Uint8Array(),
    installedBy: "owner",
    installedAt: 0,
  });

export async function openHetznerUiSetup(
  store: Db,
  source: Source,
  endpoints: HetznerEndpoints | string,
) {
  const opened = await openHetznerSetup(
    hetznerHost(store, { source })("hetzner").setup!,
    endpoints,
  );
  return {
    ...opened,
    settingsCurrent: (q: Q) =>
      vmSetupCurrentSteps(q, withHetznerSetup({} as VmProviderPlugin, opened.current)),
  };
}

export function withHetznerSetup(
  plugin: Partial<VmProviderPlugin>,
  current?: SetupVmPlugin["setup"]["current"],
) {
  return {
    ...plugin,
    definition: { ...plugin.definition, name: "hetzner", settings: hetznerVmSettings },
    setup: {
      firstKeyOnly: false,
      ready: true,
      size: null,
      current,
      note: () => "",
      values: async () => ({}),
      save: async () => null,
    },
  } as SetupVmPlugin;
}

export function* hasOpenHetznerAllocationSteps(q: Q) {
  return (yield* openVmAllocationsSteps(q, "hetzner")).length > 0;
}
