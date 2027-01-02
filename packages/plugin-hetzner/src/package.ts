import type { PluginHost, SetupVmPlugin, VmPluginSetup } from "../../../src/plugins/api";
import {
  createHetznerVmPlugin,
  ecbUsdPer,
  inspectHetznerServerType,
  readHetznerPrices,
  type HetznerVmConfig,
} from "./plugin";
import {
  type HetznerConfig,
  hetznerEndpoints,
  HetznerSetupRefused,
  type HetznerSetupDeps,
  openHetznerSetup,
  unreadableProblem,
} from "./setup";

/* Why: Without saved settings there is no server to create or delete, but Paws still lists the plugin and its form. */
const NOT_SET_UP: HetznerVmConfig = {
  serverType: "none",
  image: "ubuntu-24.04",
  location: "none",
  installationId: "none",
};

export async function createHetznerPackage({ vm }: PluginHost): Promise<SetupVmPlugin> {
  if (!vm) throw new Error("The Hetzner plugin needs access to its key and settings.");
  const host = vm.setup;
  const create = (config: HetznerVmConfig, boot?: HetznerConfig) => {
    /* Invariant: This persistent, installation-scoped claim is never expired. If a firewall POST
     * was ambiguous, a later create must recover the matching provider row.
     */
    const claim = `firewall.claim.${config.installationId}`;
    return createHetznerVmPlugin(
      config,
      {
        readToken: () => vm.readKey(),
        keyReadable: () => host?.keyReadable() ?? false,
        firewallClaims: {
          read: async () => (await host?.read(claim)) ?? null,
          claim: async (value) => (await host?.replace(claim, null, value)) === "saved",
        },
      },
      boot && {
        runnerVersion: boot.runnerVersion,
        runnerSha256: boot.runnerSha256,
        controlPlaneUrl: boot.controlPlaneUrl,
        serverCa: host?.serverCa ?? null,
      },
    );
  };
  const empty = { ...create(NOT_SET_UP), billing: undefined, canPlace: () => false };
  if (!host)
    return {
      ...empty,
      setup: {
        ready: false,
        size: null,
        note: () => "This Paws can't keep the settings of this plugin.",
        values: async () => ({}),
        save: async () => "This Paws can't keep the settings of this plugin.",
      },
    };

  const saved = await openHetznerSetup(
    host,
    hetznerEndpoints(host.publicUrl, host.isPrivateAddress),
  );
  const { config } = saved;
  let { problem } = saved;
  let plugin: ReturnType<typeof create> | null = null;
  try {
    plugin = config && create(config, config);
  } catch (error) {
    // Why: Settings saved in the dashboard must never stop the plugin from starting.
    host.report(error);
    problem = await unreadableProblem(host);
  }

  const setup: VmPluginSetup = {
    ready: plugin !== null,
    size: plugin && saved.size,
    current: saved.current,
    note() {
      if (problem !== null) return problem;
      if (!config)
        return "Enter a Hetzner Cloud token, location and server type, then restart Paws.";
      const quote = config.quote;
      const hourly = quote
        ? ` at $${((quote.serverHourlyUsdMicros + quote.primaryIpv4HourlyUsdMicros) / 1_000_000).toFixed(4)} an hour`
        : "";
      return plugin?.canPlace()
        ? `New issue VMs use ${config.serverType} in ${config.location}${hourly}, from Hetzner's price list when the settings were saved. Restart Paws after changing the settings.`
        : "Paws can't read the saved Hetzner Cloud API token. Enter it again, save and restart Paws.";
    },
    values: saved.values,
    async save(values, shown) {
      try {
        const deps: HetznerSetupDeps = {
          readToken: () => vm.readKey().catch(() => null),
          saveToken: (token) => host.saveKey(token),
          inspect: (token, serverType, location) =>
            inspectHetznerServerType(
              { readToken: () => token, timeoutMs: 20_000 },
              serverType,
              location,
            ),
          prices: (token, serverType, location) =>
            readHetznerPrices(
              { readToken: () => token, timeoutMs: 20_000 },
              serverType,
              location,
              (currency) => ecbUsdPer(currency),
            ),
          runnerVersion: () => host.runner.latest(),
          runnerSha256: (version, architecture) => host.runner.sha256(version, architecture),
        };
        await saved.save(values, deps, shown);
        return null;
      } catch (error) {
        if (error instanceof HetznerSetupRefused) return error.message;
        throw error;
      }
    },
  };
  return { ...(plugin ?? empty), setup };
}
