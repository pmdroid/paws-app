import { openVmAllocationsSteps, type Db, type Q } from "../src/db";
import { createVmPluginHost, vmSetupCurrentSteps } from "../src/issue-vm/plugin-setup";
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
    runnerAddress: { url: "https://runner.example.com", port: 8788 },
    runnerVersion: null,
    vmId: async () => null,
    ...options,
  });
}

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
    definition: { ...plugin.definition, name: "hetzner" },
    setup: {
      description: hetznerVmSettings,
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
