import { createHash } from "node:crypto";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  type ProviderVmRef,
  type ProviderVmState,
  type VmAdapter,
  type VmCreateSpec,
} from "../../api";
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

const OWNER = "paws-installation";
const OPERATION = "paws-create";
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const OWNER_VALUE = /^[A-Za-z0-9](?:[a-zA-Z0-9_.-]{0,61}[a-zA-Z0-9])?$/;
const IMAGE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const CLOUD_INIT_LIMIT = 32 * 1024;

export const hetznerVmDefinition = definePlugin({
  kind: "vm-provider",
  name: "hetzner",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  configSchema: {
    type: "object",
    additionalProperties: false,
    required: ["serverType", "image", "location", "firewallId", "installationId"],
    properties: {
      serverType: { type: "string", minLength: 1, maxLength: 63 },
      image: { type: "string", minLength: 1, maxLength: 63 },
      location: { type: "string", minLength: 1, maxLength: 63 },
      firewallId: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      installationId: { type: "string", minLength: 1, maxLength: 63 },
    },
  },
});

export type HetznerVmConfig = {
  serverType: string;
  image: string;
  location: string;
  firewallId: number;
  installationId: string;
};

/** Private host data, never a repository setting. */
export type HetznerVmCreateSpec = VmCreateSpec & { startupData?: string; snapshot?: string };

type Server = {
  id: number;
  name: string;
  status: string;
  labels: Record<string, unknown>;
  privateNet: unknown[];
  firewalls: unknown[];
};

function readServer(value: unknown, operation: HetznerRequest): Server {
  const server = object(value);
  const id = server?.id;
  const labels = object(server?.labels);
  const fw = object(server?.public_net)?.firewalls;
  if (
    !positiveId(id) ||
    typeof server?.name !== "string" ||
    typeof server.status !== "string" ||
    labels === null ||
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
    /** Commit the firewall-verified identity under the host's active create claim. */
    authorizeFirstBoot?: (vm: ProviderVmRef) => Promise<void>;
  },
) {
  const config = { ...suppliedConfig };
  if (
    !NAME.test(config.serverType) ||
    !IMAGE.test(config.image) ||
    !NAME.test(config.location) ||
    !positiveId(config.firewallId) ||
    !OWNER_VALUE.test(config.installationId)
  ) {
    throw new HetznerVmError("get", "invalid_config", "Invalid trusted Hetzner VM settings.");
  }
  const within = createHetznerTransport(options);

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

  async function firewall(http: HetznerHttp) {
    const response = await http.request("GET", `/firewalls/${config.firewallId}`);
    const fw = object(object(response)?.firewall);
    if (fw?.id !== config.firewallId || !Array.isArray(fw.rules)) throw invalid("firewall");
    // No rules means implicit deny for new inbound connections and unrestricted egress.
    if (fw.rules.length !== 0) {
      throw new HetznerVmError(
        "firewall",
        "firewall",
        "Hetzner requires an empty Cloud Firewall rule list to block new inbound traffic and allow runner egress.",
      );
    }
  }

  function protectedServer(server: Server) {
    const first = object(server.firewalls[0]);
    if (
      server.privateNet.length !== 0 ||
      server.firewalls.length !== 1 ||
      first?.id !== config.firewallId
    ) {
      throw new HetznerVmError(
        "firewall",
        "firewall",
        "Hetzner VM must have only the approved firewall and no private network attachments.",
      );
    }
    return first.status === "applied";
  }

  async function waitProtected(http: HetznerHttp, initial: Server, operation: HetznerRequest) {
    let server = initial;
    for (;;) {
      // An initial create result can precede the network actions. Only data read
      // back from the server is used to authorize power-on.
      server = await byId(http, server, operation);
      if (
        (server.status === "initializing" &&
          server.firewalls.length === 0 &&
          server.privateNet.length === 0) ||
        !protectedServer(server) ||
        server.status === "initializing"
      ) {
        await http.poll();
        continue;
      }
      await firewall(http);
      return server;
    }
  }

  async function waitForStatus(
    http: HetznerHttp,
    initial: Server,
    wanted: "running" | "off",
    operation: HetznerRequest,
  ) {
    let server = initial;
    while (server.status !== wanted) {
      await http.poll();
      server = await byId(http, server, operation);
    }
    if (wanted === "running") {
      if (!protectedServer(server)) {
        throw new HetznerVmError("firewall", "firewall", "Hetzner firewall is no longer applied.");
      }
      await firewall(http);
    }
  }

  async function powerOn(http: HetznerHttp, initial: Server, operation: "create" | "wake") {
    const server = await waitProtected(http, initial, operation);
    if (operation === "create") {
      await options.authorizeFirstBoot?.({ name: server.name, id: String(server.id) });
      await firewall(http);
    }
    if (server.status === "off") {
      await http.request("POST", `/servers/${server.id}/actions/poweron`, {});
    } else if (server.status !== "starting" && server.status !== "running") {
      throw new HetznerVmError(operation, "locked", "The Hetzner VM is not ready to power on.");
    }
    await waitForStatus(http, server, "running", operation);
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

  const adapter = {
    create(name: string, spec: HetznerVmCreateSpec, operationId: string) {
      return within("create", async (http) => {
        if (!operationId.trim() || operationId.length > 1024) {
          throw new HetznerVmError(
            "create",
            "invalid_config",
            "Invalid Hetzner create operation ID.",
          );
        }
        const operationKey = createHash("sha256").update(operationId).digest("hex").slice(0, 63);
        let server = await byName(http, name, "create");
        if (server !== null && server.labels[OPERATION] !== operationKey) {
          throw new HetznerVmError(
            "create",
            "conflict",
            "The existing Hetzner server belongs to a different create operation.",
          );
        }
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
          await firewall(http);
          const created = await http.request("POST", "/servers", {
            name,
            server_type: config.serverType,
            image: requestedImage,
            location: config.location,
            user_data: startup,
            start_after_create: false,
            firewalls: [{ firewall: config.firewallId }],
            public_net: { enable_ipv4: true, enable_ipv6: true },
            labels: { [OWNER]: config.installationId, [OPERATION]: operationKey },
          });
          server = owns(readServer(object(created)?.server, "create"), name, "create");
          // Only power on a VM whose creation we can attribute to this request.
          if (server.labels[OPERATION] !== operationKey) throw invalid("create");
        }
        await powerOn(http, server, "create");
        return { name, id: String(server.id) };
      });
    },
    status(name: string): Promise<ProviderVmState> {
      return within("get", async (http) => {
        const server = await byName(http, name, "get");
        if (server === null) return "missing";
        if (server.status === "running") {
          if (!protectedServer(server)) {
            throw new HetznerVmError("firewall", "firewall", "Hetzner firewall is not applied.");
          }
          await firewall(http);
        }
        return vmState(server.status);
      });
    },
    delete(name: string): Promise<"deleted" | "missing"> {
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
    closeInbound(name: string) {
      return within("firewall", async (http) => {
        const server = await byName(http, name, "firewall");
        if (server === null)
          throw new HetznerVmError("firewall", "missing", "Hetzner VM is missing.");
        if (!protectedServer(server)) {
          throw new HetznerVmError("firewall", "firewall", "Hetzner firewall is not applied.");
        }
        await firewall(http);
      });
    },
  } satisfies VmAdapter & { closeInbound(name: string): Promise<void> };

  async function checkKey(): Promise<{
    state: "working" | "rejected" | "unreachable" | "limited";
    message: string;
    facts: Array<{ name: string; text: string; level: "ok" | "error" }>;
  }> {
    try {
      await within("firewall", firewall);
      return {
        state: "working",
        message: "Hetzner accepted the key and the approved firewall has no rules.",
        facts: [
          { name: "key", text: "Hetzner Cloud accepted the key", level: "ok" },
          { name: "firewall", text: "Empty rules: deny new inbound traffic", level: "ok" },
        ],
      };
    } catch (error) {
      const code = error instanceof HetznerVmError ? error.code : "provider";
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

  return {
    definition: hetznerVmDefinition,
    secret: { name: "hetzner", label: "Hetzner Cloud API token" } as const,
    capabilities: {
      sleep: true,
      exec: false,
      snapshot: false,
      closeInbound: true,
      inbound: "deny-public",
      startupData: true,
    } as const,
    adapter,
    checkKey,
  };
}
