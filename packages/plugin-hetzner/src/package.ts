import { readFileSync } from "node:fs";
import type {
  PluginHost,
  SetupVmPlugin,
  VmPluginSetup,
  VmProviderPlugin,
} from "../../../src/plugins/api";
import {
  createHetznerVmPlugin,
  hetznerVmTokenDefinition,
  inspectHetznerServerType,
  type HetznerVmConfig,
} from "./plugin";
import type { loadHetznerIssueVmConfig } from "./profile";
import {
  hetznerEndpoints,
  HetznerSetupRefused,
  type HetznerSetupDeps,
  openHetznerSetup,
  unreadableProblem,
} from "./setup";

type Config = NonNullable<ReturnType<typeof loadHetznerIssueVmConfig>>;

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
  const create = (config: HetznerVmConfig, boot?: Config) => {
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
        runnerApiUrl: boot.runnerApiUrl,
        serverCa: boot.serverCaFile
          ? readFileSync(boot.serverCaFile, "utf8")
          : (host?.serverCa ?? null),
      },
    );
  };
  const empty = { ...create(NOT_SET_UP), billing: undefined, canPlace: () => false };
  if (!host)
    return {
      ...empty,
      setup: {
        firstKeyOnly: false,
        ready: false,
        size: null,
        note: () => "This Paws can't keep the settings of this plugin.",
        values: async () => ({}),
        save: async () => "This Paws can't keep the settings of this plugin.",
      },
    };

  const saved = await openHetznerSetup(host, hetznerEndpoints(host.publicUrl, host.runner.address));
  const { config, legacy } = saved;
  let { problem } = saved;
  let plugin: ReturnType<typeof create> | null = null;
  try {
    plugin = config && create(config, config);
  } catch (error) {
    // Why: Settings saved in the dashboard must never stop Paws from starting. The operator's own must.
    if (legacy) throw error;
    host.report(error);
    problem = await unreadableProblem(host);
  }

  const setup: VmPluginSetup = {
    firstKeyOnly: legacy,
    ready: plugin !== null,
    size: plugin && config ? config.size : null,
    current: saved.current,
    note() {
      if (legacy) return host.keyReadable() ? "Token configured." : "Save the first token below.";
      if (problem !== null) return problem;
      if (!config)
        return "Enter a Hetzner Cloud token, location, server type and prices, then restart Paws.";
      return plugin?.canPlace()
        ? `New issue VMs use ${config.serverType} in ${config.location}. Restart Paws after changing the settings.`
        : "Turn on Allow new Hetzner issue VMs, save, and restart Paws to start using Hetzner.";
    },
    values: async () => (legacy ? {} : saved.values()),
    async save(values, shown) {
      if (legacy) {
        if (typeof values.token !== "string") return "Enter the Hetzner Cloud API token.";
        // Security: Preserve the allocation account through cleanup; never rotate from UI.
        await host.saveKey(values.token, { first: true });
        return null;
      }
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
  return {
    ...(plugin ?? empty),
    ...(legacy ? { definition: hetznerVmTokenDefinition } : {}),
    setup,
  };
}

/* Why: An installed copy without these parts could lose sight of a server that costs money. Paws then keeps its own copy. */
export function isHetznerVmPlugin(plugin: VmProviderPlugin): plugin is SetupVmPlugin {
  const { definition, setup, billing, adapter, runnerBootstrap, canPlace } = plugin;
  return (
    definition.name === "hetzner" &&
    (definition.settings !== undefined || Array.isArray(setup?.description?.fields)) &&
    [setup?.note, setup?.values, setup?.save, canPlace].every(
      (part) => typeof part === "function",
    ) &&
    (!setup?.ready ||
      (!!billing?.allocation &&
        runnerBootstrap?.kind === "first-boot" &&
        // Why: Settings from the form can change while Paws runs, so a copy must be able to tell.
        (setup.firstKeyOnly || typeof setup.current === "function") &&
        [
          billing.listOwned,
          billing.deleteOwned,
          adapter.createFirstBoot,
          adapter.verifyInbound,
        ].every((part) => typeof part === "function")))
  );
}
