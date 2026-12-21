import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createHetznerVmPlugin } from "../src/plugins/builtins/hetzner";

const ORIGIN = "https://api.hetzner.cloud/v1";
const SIZE = "cx23";
const IMAGE = "ubuntu-24.04";
const LOCATION = "fsn1";
type Http = (url: string, init: RequestInit) => Promise<Response>;
type Options = { token: string; firewallId: number; maxMonthlyEur: number };

export function options(args: string[], env: NodeJS.ProcessEnv): Options | null {
  const { values } = parseArgs({
    args,
    options: {
      live: { type: "boolean" },
      "firewall-id": { type: "string" },
      "max-monthly-eur": { type: "string" },
    },
  });
  if (!values.live) return null;
  if (env.PAWS_VM_SMOKE_CONFIRM !== "create-one-disposable-vm")
    throw new Error("Set PAWS_VM_SMOKE_CONFIRM=create-one-disposable-vm.");
  const token = env.PAWS_VM_SMOKE_HETZNER_TOKEN;
  const firewallId = Number(values["firewall-id"]);
  const maxMonthlyEur = Number(values["max-monthly-eur"]);
  if (!token || /\s/.test(token) || !Number.isSafeInteger(firewallId) || firewallId <= 0)
    throw new Error("Provide a dedicated PAWS_VM_SMOKE_HETZNER_TOKEN and --firewall-id.");
  if (!Number.isFinite(maxMonthlyEur) || maxMonthlyEur <= 0)
    throw new Error("Provide a positive --max-monthly-eur.");
  return { token, firewallId, maxMonthlyEur };
}

function row(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid provider response.");
  return value as Record<string, unknown>;
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Invalid provider list.");
  return value;
}
function id(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error("Invalid provider ID.");
  return value;
}
function cost(value: unknown): number {
  const gross = row(value).gross;
  if (typeof gross !== "string" || !/^\d+\.\d+$/.test(gross))
    throw new Error("Invalid provider price.");
  const result = Number(gross);
  if (!Number.isFinite(result)) throw new Error("Invalid provider price.");
  return result;
}

export function verifyPricing(body: unknown, maxMonthlyEur: number) {
  const pricing = row(row(body).pricing);
  if (pricing.currency !== "EUR") throw new Error("Provider did not quote EUR.");
  const server = row(list(pricing.server_types).find((value) => row(value).name === SIZE));
  function location(value: unknown) {
    return row(list(value).find((price) => row(price).location === LOCATION));
  }
  const parts = [location(server.prices)];
  for (const kind of ["ipv4", "ipv6"]) {
    const primary = row(list(pricing.primary_ips).find((value) => row(value).type === kind));
    parts.push(location(primary.prices));
  }
  const total = parts.reduce((sum, part) => sum + cost(part.price_monthly), 0);
  if (total <= 0 || total > maxMonthlyEur) throw new Error("Provider price exceeds budget.");
  return total;
}

export async function verifyHetzner(
  config: Options,
  deps: { fetch: Http; report(message: string): void; wait(): Promise<void>; uuid: string },
) {
  if (!/^[a-f0-9]{32}$/.test(deps.uuid)) throw new Error("Invalid smoke ID.");
  const name = `paws-smoke-${deps.uuid}`;
  const operation = createHash("sha256").update(name).digest("hex").slice(0, 63);
  const knownIps = new Set<number>();
  let serverId: number | null = null;
  let createSent = false;
  let failure: string | null = null;
  let cleanupVerified = true;
  let stage = "preflight";
  const started = performance.now();
  function phase(value: string) {
    stage = value;
    deps.report(`${value} +${Math.round((performance.now() - started) / 1000)}s`);
  }
  async function get(path: string, missingAllowed = false) {
    const response = await deps.fetch(ORIGIN + path, {
      method: "GET",
      headers: { authorization: `Bearer ${config.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (missingAllowed && response.status === 404) return null;
    if (!response.ok) throw new Error("Provider read failed.");
    return row(await response.json());
  }
  function owned(value: unknown) {
    const server = row(value);
    const labels = row(server.labels);
    if (
      server.name !== name ||
      labels["paws-installation"] !== name ||
      labels["paws-create"] !== operation
    )
      throw new Error("VM identity mismatch.");
    const current = id(server.id);
    if (serverId !== null && serverId !== current) throw new Error("VM ID changed.");
    serverId = current;
    return server;
  }
  function rememberAddresses(server: Record<string, unknown>) {
    const network = row(server.public_net);
    for (const kind of ["ipv4", "ipv6"]) {
      const address = network[kind];
      if (address !== null && address !== undefined) knownIps.add(id(row(address).id));
    }
  }
  async function exact() {
    const servers = list((await get(`/servers?name=${name}`))?.servers);
    if (servers.length === 0) return null;
    if (servers.length !== 1) throw new Error("Ambiguous VM inventory.");
    const server = owned(servers[0]);
    rememberAddresses(server);
    return server;
  }
  async function assertAddressOwnership() {
    if (knownIps.size !== 2) throw new Error("Both primary IPs must be recorded.");
    for (const ip of knownIps) {
      const item = row((await get(`/primary_ips/${ip}`))?.primary_ip);
      if (item.id !== ip || item.assignee_id !== serverId || item.auto_delete !== true)
        throw new Error("Primary IP is not attached with auto-delete.");
    }
  }
  const plugin = createHetznerVmPlugin(
    {
      serverType: SIZE,
      image: IMAGE,
      location: LOCATION,
      firewallId: config.firewallId,
      installationId: name,
    },
    {
      readToken: () => config.token,
      fetch: async (url, init) => {
        if (url === ORIGIN + "/servers" && init.method === "POST") {
          if (createSent) throw new Error("Duplicate create attempt.");
          createSent = true;
        }
        if (init.method === "POST" && url.endsWith("/actions/poweron")) {
          if (!(await exact())) throw new Error("VM missing before power-on.");
          await assertAddressOwnership();
        }
        if (init.method === "DELETE" && url !== `${ORIGIN}/servers/${serverId}`)
          throw new Error("Refusing to mutate an unknown resource.");
        init.signal?.throwIfAborted();
        return deps.fetch(url, { ...init, redirect: "error" });
      },
    },
  );

  try {
    const pricing = await get("/pricing");
    deps.report(
      `Monthly server + primary IP list price: EUR ${verifyPricing(pricing, config.maxMonthlyEur)}`,
    );
    for (const resource of ["servers", "primary_ips"] as const) {
      if (list((await get(`/${resource}?per_page=1`))?.[resource]).length)
        throw new Error("Use an empty dedicated test project.");
    }
    deps.report(`Recovery name and owner label: ${name}`);
    phase("create");
    const vm = await plugin.adapter.create(name, { startupData: "#cloud-config\n{}\n" }, name);
    if (vm.id !== String(serverId)) throw new Error("Create result did not match readback.");
    phase("ready and firewall verified");
    if ((await plugin.adapter.status(name)) !== "running") throw new Error("VM not running.");
    phase("shutdown");
    await plugin.adapter.sleep(name);
    if ((await plugin.adapter.status(name)) !== "stopped") throw new Error("VM not stopped.");
    phase("wake");
    await plugin.adapter.wake(name);
    if ((await plugin.adapter.status(name)) !== "running")
      throw new Error("VM not running after wake.");
  } catch {
    failure = stage;
  } finally {
    if (createSent) {
      phase("cleanup");
      cleanupVerified = false;
      try {
        let match = null;
        for (let i = 0; i < 8 && !match; i++) {
          match = await exact();
          if (!match && i !== 7) await deps.wait();
        }
        // A timed-out create may still arrive: no match is not evidence of cleanup.
        if (match) {
          await plugin.adapter.delete(name);
          for (let i = 0; i < 12; i++) {
            if (!(await exact()) && (await get(`/servers/${serverId}`, true)) === null) {
              let ipsGone = knownIps.size === 2;
              for (const ip of knownIps) {
                if ((await get(`/primary_ips/${ip}`, true)) !== null) ipsGone = false;
              }
              // The dedicated empty project must again have zero primary IPs.
              if (
                ipsGone &&
                list((await get("/primary_ips?per_page=1"))?.primary_ips).length === 0
              ) {
                cleanupVerified = true;
                break;
              }
            }
            if (i !== 11) await deps.wait();
          }
        }
      } catch {
        // Report sanitized identities below; never print provider response bodies or credentials.
        cleanupVerified = false;
      }
      deps.report(
        `Cleanup ${cleanupVerified ? "verified" : "UNVERIFIED"}: ${name}; server=${serverId ?? "unknown"}; primary IP IDs=${[...knownIps].join(",") || "unknown"}`,
      );
    }
  }
  return { failure, cleanupVerified };
}

if (import.meta.main) {
  try {
    const config = options(process.argv.slice(2), process.env);
    if (!config) {
      console.log(
        `DRY RUN: Hetzner ${SIZE}/${IMAGE}/${LOCATION}; no provider requests. Live runs require explicit consent and --firewall-id and --max-monthly-eur.`,
      );
    } else {
      const result = await verifyHetzner(config, {
        fetch: globalThis.fetch,
        report: console.log,
        wait: () => delay(2_000),
        uuid: randomUUID().replaceAll("-", ""),
      });
      if (result.failure || !result.cleanupVerified) {
        console.error(`Hetzner smoke did not pass: ${result.failure ?? "cleanup"}.`);
        process.exitCode = 1;
      }
    }
  } catch {
    console.error(
      "Hetzner smoke refused. Check consent, credentials and --firewall-id and --max-monthly-eur.",
    );
    process.exitCode = 1;
  }
}
