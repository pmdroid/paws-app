import { hetznerCatalogue } from "./catalogue";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  pluginSettings,
  type ProviderVmRef,
  type ProviderVmState,
  type VmAdapter,
  type VmProviderPlugin,
  type VmCreateSpec,
  type VmLifecycleReporter,
  type VmNetwork,
} from "../../../src/plugins/api";
import {
  createHetznerTransport,
  HetznerVmError,
  invalid,
  object,
  positiveId,
  type HetznerHttp,
  type HetznerRequest,
  type HetznerTransportOptions,
} from "./client";

import { createHetznerFirewall, type HetznerFirewallClaims } from "./firewall";

import { createHetznerFirstBoot, type HetznerFirstBootConfig } from "./first-boot";

const OWNER = "paws-installation";
// Why: A Cloud Firewall with no rules drops new inbound traffic and lets all outbound traffic through.
const HETZNER_NETWORK: VmNetwork = { inbound: "closed", outbound: "open" };
const OPERATION = "paws-create";
const FIRST_BOOT_ISSUANCE = "paws-first-boot";
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const OWNER_VALUE = /^[A-Za-z0-9](?:[a-zA-Z0-9_.-]{0,61}[a-zA-Z0-9])?$/;
const IMAGE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const CLOUD_INIT_LIMIT = 32 * 1024;

const cloudName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const values = z.strictObject({
  location: cloudName.meta({
    title: "Location",
    description: "The Hetzner location for new VMs, such as fsn1, nbg1, hel1, ash or hil.",
  }),
  serverType: cloudName.meta({
    title: "Server type",
    description:
      "The Hetzner server type for each issue VM, such as cpx31. Paws reads its CPU, memory, disk and hourly price from Hetzner each time you save.",
  }),
  firewallId: z
    .string()
    .regex(/^(?:[1-9][0-9]{0,15})?$/)
    .optional()
    .meta({
      title: "Existing firewall ID (optional)",
      description:
        "Leave empty and Paws creates its own Cloud Firewall that blocks inbound traffic. Or give the ID of a firewall with no rules.",
    }),
  placement: z.boolean().optional().meta({
    title: "Allow new Hetzner issue VMs",
    description: "Turning this off stops new VMs and still cleans up existing ones.",
  }),
});
const secrets = (description: string) =>
  z.strictObject({
    token: z.string().meta({
      title: "Hetzner Cloud API token",
      description,
      credentialKind: "api-token",
    }),
  });

const LINKS = [
  {
    label: "Create an API token",
    url: "https://docs.hetzner.com/cloud/api/getting-started/generating-api-token/",
  },
];

export const hetznerVmSettings = {
  ...pluginSettings({
    schemaVersion: 1,
    scope: "installation",
    values,
    secrets: secrets(
      "A read and write token from a Hetzner Cloud project used only by this Paws. Paws checks it with Hetzner when you save.",
    ),
    links: LINKS,
  }),
  restartRequired: true,
};

export type HetznerServerTypeFacts = Readonly<{
  size: Readonly<{ vcpus: number; memoryGb: number; diskGb: number }>;
  architecture: "amd64" | "arm64";
}>;

/* Why: The dashboard setup reads the VM shape from Hetzner instead of asking for it, and proves the
 * token, server type and location belong together before anything is saved.
 */
export async function inspectHetznerServerType(
  options: HetznerTransportOptions,
  serverType: string,
  location: string,
): Promise<HetznerServerTypeFacts> {
  if (!NAME.test(serverType) || !NAME.test(location))
    throw new HetznerVmError("get", "invalid_config", "Invalid Hetzner server type or location.");
  return createHetznerTransport(options)("get", async (http) => {
    const types = object(
      await http.request("GET", `/server_types?name=${encodeURIComponent(serverType)}`),
    )?.server_types;
    const type = Array.isArray(types) && types.length === 1 ? object(types[0]) : null;
    if (!type || type.name !== serverType)
      throw new HetznerVmError("get", "missing", `Hetzner has no server type ${serverType}.`);
    const { cores, memory, disk, architecture } = type;
    const prices = Array.isArray(type.prices) ? type.prices : [];
    if (
      typeof cores !== "number" ||
      typeof memory !== "number" ||
      typeof disk !== "number" ||
      !(cores > 0 && memory > 0 && disk > 0) ||
      (architecture !== "x86" && architecture !== "arm")
    )
      throw invalid("get");
    if (!prices.some((price) => object(price)?.location === location))
      throw new HetznerVmError(
        "get",
        "missing",
        `Hetzner does not offer ${serverType} in ${location}.`,
      );
    return {
      size: {
        vcpus: Math.floor(cores),
        memoryGb: Math.floor(memory),
        diskGb: Math.floor(disk),
      },
      architecture: architecture === "arm" ? "arm64" : "amd64",
    };
  });
}

export type HetznerPrices = Readonly<{
  serverHourlyUsdMicros: number;
  primaryIpv4HourlyUsdMicros: number;
}>;

const DECIMAL = /^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,16})?$/;

function hourly(entries: unknown, location: string): number | null {
  const entry = (Array.isArray(entries) ? entries : [])
    .map(object)
    .find((price) => price?.location === location);
  // Why: Gross includes the VAT that Hetzner adds to the bill, so the ledger never shows less than it.
  const gross = object(entry?.price_hourly)?.gross;
  return typeof gross === "string" && DECIMAL.test(gross) ? Number(gross) : null;
}

/* Why: Paws counts issue VM spend in USD. Hetzner bills a project in the currency of its account,
 * EUR or USD, and lists every price in it.
 */
export async function readHetznerPrices(
  options: HetznerTransportOptions,
  serverType: string,
  location: string,
  usdPer: (currency: string) => Promise<number | null>,
): Promise<HetznerPrices> {
  const pricing = await createHetznerTransport(options)("get", async (http) =>
    object(object(await http.request("GET", "/pricing"))?.pricing),
  );
  const types = Array.isArray(pricing?.server_types) ? pricing.server_types.map(object) : [];
  const ips = Array.isArray(pricing?.primary_ips) ? pricing.primary_ips.map(object) : [];
  const server = hourly(types.find((type) => type?.name === serverType)?.prices, location);
  const ipv4 = hourly(ips.find((ip) => ip?.type === "ipv4")?.prices, location);
  const currency = pricing?.currency;
  if (
    server === null ||
    ipv4 === null ||
    typeof currency !== "string" ||
    !/^[A-Z]{3}$/.test(currency)
  )
    throw new HetznerVmError(
      "get",
      "missing",
      `Hetzner lists no hourly price for ${serverType} and a public IPv4 address in ${location}.`,
    );
  const rate = currency === "USD" ? 1 : await usdPer(currency);
  if (rate === null || !Number.isFinite(rate) || rate <= 0)
    // Why: "missing" carries this message to the admin who saved the form.
    throw new HetznerVmError(
      "get",
      "missing",
      `Paws could not convert Hetzner's ${currency} prices to USD. Try again.`,
    );
  // Invariant: Rounded up, so a converted price is never below what the account pays.
  const micros = (amount: number) => Math.ceil(Number((amount * rate * 1_000_000).toFixed(3)));
  const prices = {
    serverHourlyUsdMicros: micros(server),
    primaryIpv4HourlyUsdMicros: micros(ipv4),
  };
  if (!(prices.serverHourlyUsdMicros > 0) || prices.primaryIpv4HourlyUsdMicros < 0)
    throw invalid("get");
  return prices;
}

export const ECB_RATES_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";

/* Why: The European Central Bank publishes one euro reference rate per working day, with no key. */
export async function ecbUsdPer(
  currency: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<number | null> {
  if (currency !== "EUR") return null;
  try {
    const response = await request(ECB_RATES_URL, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) return null;
    const rate = /<Cube\s+currency=['"]USD['"]\s+rate=['"]([0-9]+\.[0-9]+)['"]/.exec(
      await response.text(),
    )?.[1];
    return rate ? Number(rate) : null;
  } catch {
    return null;
  }
}

export const hetznerVmDefinition = definePlugin({
  kind: "vm-provider",
  vm: {
    namePrefix: "paws-",
    recheckWake: false,
    reuseSleeping: false,
    label: "Hetzner Cloud",
    onlyAdminServers: true,
  },
  name: "hetzner",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.3.0",
  needs: [],
  hosts: ["docs.hetzner.com"],
  settings: hetznerVmSettings,
});

/* Why: An installation configured with PAWS_HETZNER_ISSUE_VM keeps its operator profile; the
 * dashboard only installs the first token for it.
 */
export const hetznerVmTokenDefinition = definePlugin({
  ...hetznerVmDefinition,
  settings: pluginSettings({
    schemaVersion: 1,
    scope: "installation",
    values: z.strictObject({}),
    secrets: secrets(
      "Install the first token for the operator profile. Rotate existing credentials through the operator's secret store.",
    ),
    links: LINKS,
  }),
});

export type HetznerVmConfig = {
  size?: Readonly<{ vcpus: number; memoryGb: number; diskGb: number }>;
  serverType: string;
  image: string;
  location: string;
  firewallId?: number;
  installationId: string;
  placement?: boolean;
  // Security: Never take this price or its ceiling from repository YAML.
  quote?: Readonly<{
    location: string;
    serverType: string;
    serverHourlyUsdMicros: number;
    primaryIpv4HourlyUsdMicros: number;
    hourlyCeilingUsdMicros: number;
    expiresAt: number;
  }>;
};

// Security: Private host data, never a repository setting.
export type HetznerVmCreateSpec = VmCreateSpec & { startupData?: string; snapshot?: string };

type FirstBootCreate = Readonly<{
  issuanceId: string;
  expiresAt: number;
  beforeAllocate?(): Promise<void>;
  beforePowerOn(vm: ProviderVmRef): Promise<void>;
}>;

type OwnedAllocation = Readonly<{ serverId: string; ipv4Id: string; ipv6Id: string }>;

type Server = {
  id: number;
  name: string;
  status: string;
  labels: Record<string, unknown>;
  privateNet: unknown[];
  firewalls: unknown[];
  publicNet: Record<string, unknown>;
};

function readServer(value: unknown, operation: HetznerRequest): Server {
  const server = object(value);
  const id = server?.id;
  const labels = object(server?.labels);
  const publicNet = object(server?.public_net);
  const fw = publicNet?.firewalls;
  if (
    !positiveId(id) ||
    typeof server?.name !== "string" ||
    typeof server.status !== "string" ||
    labels === null ||
    publicNet === null ||
    !Array.isArray(server.private_net) ||
    !Array.isArray(fw)
  ) {
    throw invalid(operation);
  }
  return {
    id,
    name: server.name,
    status: server.status,
    labels,
    privateNet: server.private_net as unknown[],
    firewalls: fw as unknown[],
    publicNet,
  };
}

function vmState(status: string): Exclude<ProviderVmState, "missing"> {
  switch (status) {
    case "initializing":
    case "starting":
      return "starting";
    case "running":
      return "running";
    case "off":
      return "stopped";
    case "stopping":
    case "deleting":
      return "stopping";
    default:
      return "unknown";
  }
}

export function createHetznerVmPlugin(
  suppliedConfig: Readonly<HetznerVmConfig>,
  options: HetznerTransportOptions & {
    firewallClaims?: HetznerFirewallClaims;
    keyReadable?: () => boolean;
  },
  bootConfig?: HetznerFirstBootConfig,
) {
  const config = { ...suppliedConfig };
  if (
    !NAME.test(config.serverType) ||
    !IMAGE.test(config.image) ||
    !NAME.test(config.location) ||
    (config.firewallId === undefined ? !options.firewallClaims : !positiveId(config.firewallId)) ||
    !OWNER_VALUE.test(config.installationId)
  ) {
    throw new HetznerVmError("get", "invalid_config", "Invalid trusted Hetzner VM settings.");
  }
  const within = createHetznerTransport(options);
  const runnerBootstrap =
    bootConfig === undefined ? null : createHetznerFirstBoot(config.image, bootConfig);
  const now = bootConfig?.now ?? Date.now;

  function owns(server: Server, name: string, operation: HetznerRequest) {
    if (server.name !== name || server.labels[OWNER] !== config.installationId) {
      throw new HetznerVmError(
        operation,
        "conflict",
        "The Hetzner server name is not owned by this Paws installation.",
      );
    }
    return server;
  }

  async function byName(http: HetznerHttp, name: string, operation: HetznerRequest) {
    if (!NAME.test(name)) {
      throw new HetznerVmError(operation, "invalid_config", "Invalid Hetzner VM name.");
    }
    const response = await http.request("GET", `/servers?name=${encodeURIComponent(name)}`);
    const servers = object(response)?.servers;
    if (!Array.isArray(servers)) throw invalid(operation);
    if (servers.length === 0) return null;
    if (servers.length !== 1) throw invalid(operation);
    return owns(readServer(servers[0], operation), name, operation);
  }

  async function byId(http: HetznerHttp, server: Server, operation: HetznerRequest) {
    const response = await http.request("GET", `/servers/${server.id}`);
    const found = readServer(object(response)?.server, operation);
    if (found.id !== server.id) throw invalid(operation);
    return owns(found, server.name, operation);
  }

  async function existing(http: HetznerHttp, path: string): Promise<unknown | null> {
    try {
      const value = await http.request("GET", path);
      // Security: Only HTTP 404 proves absence: never accept an empty 2xx response as a receipt.
      if (value === null) throw invalid("get");
      return value;
    } catch (error) {
      if (error instanceof HetznerVmError && error.code === "missing" && error.status === 404)
        return null;
      throw error;
    }
  }

  async function addresses(http: HetznerHttp, server: Server): Promise<OwnedAllocation> {
    const ipv4 = object(server.publicNet.ipv4)?.id;
    const ipv6 = object(server.publicNet.ipv6)?.id;
    if (!positiveId(ipv4) || !positiveId(ipv6) || ipv4 === ipv6) throw invalid("get");

    for (const [kind, id] of [
      ["ipv4", ipv4],
      ["ipv6", ipv6],
    ] as const) {
      const item = object(object(await http.request("GET", `/primary_ips/${id}`))?.primary_ip);
      if (
        item?.id !== id ||
        item.type !== kind ||
        item.assignee_type !== "server" ||
        item.assignee_id !== server.id ||
        item.auto_delete !== true
      )
        throw new HetznerVmError(
          "get",
          "conflict",
          "The Hetzner Primary IP is not attached to the owned VM with auto-delete.",
        );
    }

    return { serverId: String(server.id), ipv4Id: String(ipv4), ipv6Id: String(ipv6) };
  }

  function inventoryOwnedAllocation(name: string): Promise<OwnedAllocation | null> {
    return within("get", async (http) => {
      const server = await byName(http, name, "get");
      if (server === null) return null;
      return addresses(http, await byId(http, server, "get"));
    });
  }

  function deleteOwnedAllocation(
    name: string,
    identity: OwnedAllocation,
    reporter?: VmLifecycleReporter,
  ): Promise<OwnedAllocation> {
    return within("delete", async (http) => {
      const saved = { ...identity };
      if (
        !NAME.test(name) ||
        ![saved.serverId, saved.ipv4Id, saved.ipv6Id].every(
          (id) => /^\d+$/.test(id) && positiveId(Number(id)) && String(Number(id)) === id,
        ) ||
        saved.ipv4Id === saved.ipv6Id
      )
        throw new HetznerVmError(
          "delete",
          "invalid_config",
          "The Hetzner cleanup identity is invalid.",
        );
      const serverPath = `/servers/${saved.serverId}`;
      const ipPaths = [`/primary_ips/${saved.ipv4Id}`, `/primary_ips/${saved.ipv6Id}`];
      const current = await existing(http, serverPath);
      if (current !== null) {
        const server = owns(readServer(object(current)?.server, "delete"), name, "delete");
        if (String(server.id) !== saved.serverId) throw invalid("delete");
        const observed = await addresses(http, server);
        if (observed.ipv4Id !== saved.ipv4Id || observed.ipv6Id !== saved.ipv6Id)
          throw new HetznerVmError(
            "delete",
            "conflict",
            "The Hetzner VM allocation changed before cleanup.",
          );
        await reporter?.report({ stage: "removing" });
        try {
          await http.request("DELETE", serverPath);
        } catch (error) {
          if (
            !(error instanceof HetznerVmError && error.code === "missing" && error.status === 404)
          )
            throw error;
        }
      }
      /* Invariant: Only the provider's server deletion cascades. Do not try to delete an IP
       * directly: it may have been detached or reassigned. Any remaining resource blocks the
       * receipt.
       */
      for (;;) {
        const remaining = await Promise.all(
          [serverPath, ...ipPaths].map((path) => existing(http, path)),
        );
        if (remaining.every((item) => item === null)) return saved;
        await http.poll();
      }
    });
  }

  const firewall = createHetznerFirewall(
    config.installationId,
    config.firewallId,
    options.firewallClaims,
  );

  function protectedServer(server: Server, firewallId: number) {
    const first = object(server.firewalls[0]);
    if (
      server.privateNet.length !== 0 ||
      server.firewalls.length !== 1 ||
      first?.id !== firewallId
    ) {
      throw new HetznerVmError(
        "firewall",
        "firewall",
        "Hetzner VM must have only the approved firewall and no private network attachments.",
      );
    }
    return first.status === "applied";
  }

  async function waitProtected(
    http: HetznerHttp,
    initial: Server,
    operation: HetznerRequest,
    firewallId: number,
  ) {
    let server = initial;
    for (;;) {
      /* Invariant: An initial create result can precede the network actions. Only data read back
       * from the server is used to authorize power-on.
       */
      server = await byId(http, server, operation);
      if (
        (server.status === "initializing" &&
          server.firewalls.length === 0 &&
          server.privateNet.length === 0) ||
        !protectedServer(server, firewallId) ||
        server.status === "initializing"
      ) {
        await http.poll();
        continue;
      }
      if ((await firewall(http)) !== firewallId)
        throw new HetznerVmError("firewall", "firewall", "Hetzner firewall identity changed.");
      return server;
    }
  }

  async function waitForStatus(
    http: HetznerHttp,
    initial: Server,
    wanted: "running" | "off",
    operation: HetznerRequest,
    firewallId?: number,
  ) {
    let server = initial;
    while (server.status !== wanted) {
      await http.poll();
      server = await byId(http, server, operation);
    }
    if (
      wanted === "running" &&
      (firewallId === undefined || !protectedServer(server, firewallId))
    ) {
      throw new HetznerVmError("firewall", "firewall", "Hetzner firewall is no longer applied.");
    }
  }

  async function powerOn(http: HetznerHttp, initial: Server, operation: "create" | "wake") {
    const firewallId = config.firewallId ?? (await firewall(http));
    await startProtected(
      http,
      await waitProtected(http, initial, operation, firewallId),
      operation,
      firewallId,
    );
  }

  async function startProtected(
    http: HetznerHttp,
    server: Server,
    operation: "create" | "wake",
    firewallId: number,
  ) {
    if (server.status === "off") {
      await http.request("POST", `/servers/${server.id}/actions/poweron`, {});
    } else if (server.status !== "starting" && server.status !== "running") {
      throw new HetznerVmError(operation, "locked", "The Hetzner VM is not ready to power on.");
    }
    await waitForStatus(http, server, "running", operation, firewallId);
  }

  async function verifySize(http: HetznerHttp, spec: HetznerVmCreateSpec) {
    const sizes = [
      ["cores", spec.cpu],
      ["memory", spec.memoryGb],
      ["disk", spec.diskGb],
    ] as const;
    const requested = sizes.filter((size) => size[1] !== undefined);
    if (requested.length === 0) return;
    const result = await http.request("GET", `/server_types?name=${config.serverType}`);
    const types = object(result)?.server_types;
    const type = Array.isArray(types) && types.length === 1 ? object(types[0]) : null;
    if (type?.name !== config.serverType) throw invalid("create");
    for (const [name, needed] of requested) {
      const capacity = type[name];
      if (typeof capacity !== "number" || !Number.isFinite(capacity)) throw invalid("create");
      if (needed === undefined || !Number.isFinite(needed) || needed <= 0 || capacity < needed) {
        throw new HetznerVmError(
          "create",
          "invalid_config",
          "The configured Hetzner server type does not meet the VM resource request.",
        );
      }
    }
  }

  function create(
    name: string,
    spec: HetznerVmCreateSpec,
    operationId: string,
    firstBoot?: FirstBootCreate,
    reporter?: VmLifecycleReporter,
  ) {
    return within("create", async (http) => {
      if (!operationId.trim() || operationId.length > 1024) {
        throw new HetznerVmError(
          "create",
          "invalid_config",
          "Invalid Hetzner create operation ID.",
        );
      }
      const issuanceKey =
        firstBoot === undefined
          ? undefined
          : createHash("sha256")
              .update(JSON.stringify([firstBoot.issuanceId, firstBoot.expiresAt]))
              .digest("hex")
              .slice(0, 63);
      function checkExpiry() {
        if (
          firstBoot !== undefined &&
          (!/^[A-Za-z0-9_-]{1,128}$/.test(firstBoot.issuanceId) ||
            !Number.isSafeInteger(firstBoot.expiresAt) ||
            firstBoot.expiresAt <= now() ||
            firstBoot.expiresAt - now() > 10 * 60_000)
        )
          throw new HetznerVmError(
            "create",
            "locked",
            "Hetzner first-boot enrollment is invalid or expired.",
          );
      }
      checkExpiry();
      await reporter?.report({ stage: "allocating" });
      const operationKey = createHash("sha256").update(operationId).digest("hex").slice(0, 63);
      let server = await byName(http, name, "create");
      if (server !== null && server.labels[OPERATION] !== operationKey) {
        throw new HetznerVmError(
          "create",
          "conflict",
          "The existing Hetzner server belongs to a different create operation.",
        );
      }
      function checkIssuance(found: Server) {
        if (
          found.labels[OPERATION] !== operationKey ||
          found.labels[FIRST_BOOT_ISSUANCE] !== issuanceKey
        )
          throw new HetznerVmError(
            "create",
            "conflict",
            "Hetzner server first-boot issuance does not match this create. Clean up the existing server before replacing it.",
          );
      }
      if (server !== null) checkIssuance(server);
      let firewallId: number;
      if (server === null) {
        const startup = spec.startupData;
        if (
          !startup ||
          !/^(#!\/|#cloud-config(?:\r?\n|$))/.test(startup) ||
          Buffer.byteLength(startup, "utf8") > CLOUD_INIT_LIMIT
        ) {
          throw new HetznerVmError(
            "create",
            "invalid_config",
            "Hetzner needs trusted cloud-init user data (up to 32 KiB) for outbound runner enrollment.",
          );
        }
        if (
          spec.runnerImage !== undefined ||
          (spec.image !== undefined && spec.image !== config.image)
        ) {
          throw new HetznerVmError(
            "create",
            "invalid_config",
            "Hetzner uses a configured Cloud image, not a repository or container runner image.",
          );
        }
        if (firstBoot !== undefined && spec.snapshot !== undefined)
          throw new HetznerVmError(
            "create",
            "invalid_config",
            "Hetzner runner first boot does not accept snapshots.",
          );
        const image = spec.snapshot ?? config.image;
        const requestedImage = /^\d+$/.test(image) ? Number(image) : image;
        if (
          !IMAGE.test(image) ||
          (typeof requestedImage === "number" && !positiveId(requestedImage)) ||
          (spec.snapshot !== undefined && typeof requestedImage !== "number")
        ) {
          throw new HetznerVmError(
            "create",
            "invalid_config",
            "Invalid trusted Hetzner image or snapshot.",
          );
        }
        await verifySize(http, spec);
        firewallId = await firewall(http, true);
        checkExpiry();
        await firstBoot?.beforeAllocate?.();
        checkExpiry();
        const created = await http.request("POST", "/servers", {
          name,
          server_type: config.serverType,
          image: requestedImage,
          location: config.location,
          user_data: startup,
          start_after_create: false,
          firewalls: [{ firewall: firewallId }],
          public_net: { enable_ipv4: true, enable_ipv6: true },
          labels: {
            [OWNER]: config.installationId,
            [OPERATION]: operationKey,
            ...(issuanceKey === undefined ? {} : { [FIRST_BOOT_ISSUANCE]: issuanceKey }),
          },
        });
        server = owns(readServer(object(created)?.server, "create"), name, "create");
        // Security: Only power on a VM whose creation we can attribute to this request.
        if (server.labels[OPERATION] !== operationKey) throw invalid("create");
      } else firewallId = config.firewallId ?? (await firewall(http));
      await reporter?.report({ stage: "securing_network" });
      const protectedVm = await waitProtected(http, server, "create", firewallId);
      checkIssuance(protectedVm);
      const ref = { name, id: String(protectedVm.id) };
      await reporter?.report({ stage: "booting" });
      checkExpiry();
      await firstBoot?.beforePowerOn(ref);
      checkExpiry();
      await startProtected(http, protectedVm, "create", firewallId);
      if (firstBoot !== undefined) await reporter?.report({ stage: "waiting_for_runner" });
      return ref;
    });
  }

  function verifyNetwork(name: string): Promise<VmNetwork> {
    return within("firewall", async (http) => {
      const server = await byName(http, name, "firewall");
      if (server === null)
        throw new HetznerVmError("firewall", "missing", "Hetzner VM is missing.");
      const firewallId = config.firewallId ?? (await firewall(http));
      if (!protectedServer(server, firewallId)) {
        throw new HetznerVmError("firewall", "firewall", "Hetzner firewall is not applied.");
      }
      if (config.firewallId !== undefined) await firewall(http);
      return HETZNER_NETWORK;
    });
  }

  const adapter = {
    inventoryOwnedAllocation,
    deleteOwnedAllocation,
    create(
      name: string,
      spec: HetznerVmCreateSpec,
      operationId: string,
      reporter?: VmLifecycleReporter,
    ) {
      if (runnerBootstrap !== null)
        throw new HetznerVmError(
          "create",
          "invalid_config",
          "Hetzner runner first boot requires a verified Paws create claim.",
        );
      return create(name, spec, operationId, undefined, reporter);
    },
    createFirstBoot(
      name: string,
      spec: HetznerVmCreateSpec,
      operationId: string,
      enrollment: FirstBootCreate,
      reporter?: VmLifecycleReporter,
    ) {
      if (runnerBootstrap === null)
        throw new HetznerVmError(
          "create",
          "invalid_config",
          "Hetzner runner first boot is not configured.",
        );
      return create(name, spec, operationId, enrollment, reporter);
    },
    status(name: string): Promise<ProviderVmState> {
      return within("get", async (http) => {
        const server = await byName(http, name, "get");
        if (server === null) return "missing";
        if (server.status === "running") {
          const firewallId = config.firewallId ?? (await firewall(http));
          if (!protectedServer(server, firewallId)) {
            throw new HetznerVmError("firewall", "firewall", "Hetzner firewall is not applied.");
          }
          if (config.firewallId !== undefined) await firewall(http);
        }
        return vmState(server.status);
      });
    },
    delete(name: string): Promise<"deleted" | "missing"> {
      if (runnerBootstrap !== null)
        throw new HetznerVmError(
          "delete",
          "invalid_config",
          "Hetzner runner cleanup needs the exact server and Primary IP identity.",
        );
      return within("delete", async (http) => {
        const server = await byName(http, name, "delete");
        if (server === null) return "missing";
        try {
          await http.request("DELETE", `/servers/${server.id}`);
        } catch (error) {
          if (error instanceof HetznerVmError && error.code === "missing") return "missing";
          throw error;
        }
        return "deleted";
      });
    },
    sleep(name: string) {
      return within("sleep", async (http) => {
        const server = await byName(http, name, "sleep");
        if (server === null) throw new HetznerVmError("sleep", "missing", "Hetzner VM is missing.");
        if (server.status === "running") {
          await http.request("POST", `/servers/${server.id}/actions/shutdown`, {});
        } else if (server.status !== "stopping" && server.status !== "off") {
          throw new HetznerVmError("sleep", "locked", "The Hetzner VM is not ready to shut down.");
        }
        await waitForStatus(http, server, "off", "sleep");
      });
    },
    wake(name: string) {
      return within("wake", async (http) => {
        const server = await byName(http, name, "wake");
        if (server === null) throw new HetznerVmError("wake", "missing", "Hetzner VM is missing.");
        await powerOn(http, server, "wake");
      });
    },
    verifyNetwork,
  } satisfies VmAdapter & {
    inventoryOwnedAllocation: typeof inventoryOwnedAllocation;
    deleteOwnedAllocation: typeof deleteOwnedAllocation;
    createFirstBoot(
      name: string,
      spec: HetznerVmCreateSpec,
      operationId: string,
      enrollment: FirstBootCreate,
      reporter?: VmLifecycleReporter,
    ): Promise<ProviderVmRef>;
  };

  async function checkKey(): Promise<{
    state: "working" | "rejected" | "unreachable" | "limited";
    message: string;
    facts: Array<{ name: string; text: string; level: "ok" | "error" }>;
  }> {
    const working = (message: string, rules: string) => ({
      state: "working" as const,
      message,
      facts: [
        { name: "key", text: "Hetzner Cloud accepted the key", level: "ok" as const },
        { name: "firewall", text: rules, level: "ok" as const },
      ],
    });
    try {
      await within("firewall", firewall);
      return working(
        "Hetzner accepted the key and the approved firewall has no rules.",
        "Empty rules: deny new inbound traffic",
      );
    } catch (error) {
      const code = error instanceof HetznerVmError ? error.code : "provider";
      // Why: Paws creates its own firewall with the first server, so a new key has none yet.
      if (
        code === "missing" &&
        config.firewallId === undefined &&
        (await options.firewallClaims?.read()) === null
      )
        return working(
          "Hetzner accepted the key. Paws creates its firewall with the first server.",
          "Paws creates it with the first server",
        );
      const state =
        code === "no_token" || code === "unauthorized"
          ? "rejected"
          : code === "firewall" || code === "missing"
            ? "limited"
            : "unreachable";
      const message =
        state === "rejected"
          ? "Hetzner Cloud did not accept the saved key."
          : state === "limited"
            ? "The approved Hetzner firewall is missing or has rules."
            : "Hetzner Cloud could not verify the key and firewall.";
      return {
        state,
        message,
        facts: [{ name: state === "limited" ? "firewall" : "key", text: message, level: "error" }],
      };
    }
  }

  const { quote } = config;
  const hourlyMicros = quote
    ? quote.serverHourlyUsdMicros + quote.primaryIpv4HourlyUsdMicros
    : null;

  const plugin = {
    catalogue: hetznerCatalogue(config.size, hourlyMicros),
    canPlace: () =>
      config.placement === true &&
      quote !== undefined &&
      hourlyMicros !== null &&
      (options.keyReadable?.() ?? true) &&
      quote.expiresAt > now() &&
      quote.location === config.location &&
      quote.serverType === config.serverType &&
      quote.hourlyCeilingUsdMicros >= hourlyMicros,
    billing: {
      installationId: config.installationId,
      allocation: { serverType: config.serverType, location: config.location },
      async listOwned(name: string) {
        const ids = await inventoryOwnedAllocation(name);
        // Invariant: A missing server proves nothing about its IPs, so billing stays open.
        return ids && [ids.serverId, ids.ipv4Id, ids.ipv6Id];
      },
      async deleteOwned(
        name: string,
        [serverId = "", ipv4Id = "", ipv6Id = ""]: readonly string[],
      ) {
        const gone = await deleteOwnedAllocation(name, { serverId, ipv4Id, ipv6Id });
        return [gone.serverId, gone.ipv4Id, gone.ipv6Id];
      },
    },
    definition: hetznerVmDefinition,
    capabilities: {
      sleep: true,
      exec: false,
      snapshot: false,
      startupData: true,
    } as const,
    adapter,
    runnerBootstrap,
    checkKey,
  };
  return plugin satisfies VmProviderPlugin;
}
