import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { BOAT_ENDPOINT, createBoat, createBoatVmPlugin } from "../packages/plugin-boat/src/plugin";
import { ProvisioningError } from "../src/provisioning";

const ORG = /^(?:team_[a-zA-Z0-9]{1,64}|personal)$/;
const ID = /^bx_[a-zA-Z0-9]{1,64}$/;
const TTL = 600;
const SIZE = { cpu: 2, memoryGb: 4 };
const PUBLISHED_SMALL_USD_PER_HOUR = 0.018;
const PROBE = "paws-boat-smoke-ok";
type Options = { token: string; org: string; hourlyUsd: number; maxUsd: number };
type Http = typeof fetch;

function budget(hourlyUsd: number, maxUsd: number) {
  const estimate = (hourlyUsd * 2 * TTL) / 3600;
  if (
    !Number.isFinite(estimate) ||
    hourlyUsd < PUBLISHED_SMALL_USD_PER_HOUR ||
    !Number.isFinite(maxUsd) ||
    estimate > maxUsd
  )
    throw new Error("Boat create and resume exceed the approved estimate.");
  return estimate;
}

export function boatOptions(args: string[], env: NodeJS.ProcessEnv): Options | null {
  const { values } = parseArgs({
    args,
    options: {
      live: { type: "boolean" },
      org: { type: "string" },
      "hourly-usd": { type: "string" },
      "max-usd": { type: "string" },
    },
  });
  if (!values.live) return null;
  const token = env.PAWS_VM_SMOKE_BOAT_TOKEN;
  const org = values.org;
  const hourlyUsd = Number(values["hourly-usd"]);
  const maxUsd = Number(values["max-usd"]);
  if (
    env.PAWS_VM_SMOKE_CONFIRM !== "create-one-disposable-vm" ||
    env.PAWS_VM_SMOKE_BOAT_WALLET !==
      (org === "personal" ? "personal-included-time" : "dedicated-no-auto-top-up") ||
    !token ||
    /\s/.test(token) ||
    !org ||
    !ORG.test(org)
  )
    throw new Error("Explicit consent, dedicated token and matching wallet are required.");
  budget(hourlyUsd, maxUsd);
  return { token, org, hourlyUsd, maxUsd };
}
function row(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid provider response.");
  return value as Record<string, unknown>;
}

export async function verifyBoat(
  config: Options,
  deps: {
    fetch: (url: string, init: RequestInit) => ReturnType<Http>;
    report(message: string): void;
    wait(): Promise<void>;
    uuid: string;
  },
) {
  if (!/^[a-f0-9]{32}$/.test(deps.uuid) || !ORG.test(config.org))
    throw new Error("Invalid smoke identity.");
  const name = `paws-smoke-${deps.uuid}`;
  let sandbox: string | null = null;
  let sent = false;
  let failed: string | null = null;
  let cleanupVerified = true;
  let stage = "preflight";
  const started = performance.now();
  function phase(next: string) {
    stage = next;
    deps.report(`${next} +${Math.round((performance.now() - started) / 1000)}s`);
  }
  async function send(url: string, init: RequestInit) {
    if (!url.startsWith(BOAT_ENDPOINT + "/")) throw new Error("Unexpected Boat origin.");
    const headers = new Headers(init.headers);
    headers.set("X-Boat-Org", config.org);
    headers.set("Authorization", `Bearer ${config.token}`);
    return deps.fetch(url, { ...init, headers, redirect: "error" });
  }
  async function get(path: string, allowMissing = false) {
    const result = await send(BOAT_ENDPOINT + path, {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
    });
    if (allowMissing && result.status === 404) return null;
    if (!result.ok) throw new Error("Provider read failed.");
    return row(await result.json());
  }
  function owned(value: unknown) {
    const s = row(value);
    if (
      s.name !== name ||
      row(s.labels)["paws-smoke"] !== deps.uuid ||
      typeof s.id !== "string" ||
      !ID.test(s.id) ||
      (sandbox !== null && sandbox !== s.id)
    )
      throw new Error("Sandbox identity mismatch.");
    sandbox = s.id;
    return s;
  }
  async function inventory(query: string) {
    const result = await get(`/sandboxes?${query}`);
    const entries = result?.sandboxes;
    if (!Array.isArray(entries) || row(result?.pageInfo).hasMore !== false)
      throw new Error("Inventory was incomplete or ambiguous.");
    return entries;
  }
  async function exact() {
    const entries = await inventory(`limit=2&name=${name}`);
    if (!entries.length) return null;
    if (entries.length !== 1) throw new Error("More than one matching sandbox.");
    return owned(entries[0]);
  }
  const boat = createBoat({
    readToken: () => config.token,
    lookup: (wanted) => (wanted === name ? sandbox : null),
    fetch: async (url, init) => {
      const path = url.slice(BOAT_ENDPOINT.length);
      if (init.method === "POST" && path === "/sandboxes") {
        if (sent) throw new Error("Duplicate create attempt.");
        const original = row(JSON.parse(String(init.body)));
        if (original.name !== name || original.type !== "small" || original.from !== undefined)
          throw new Error("Unexpected Boat create request.");
        sent = true;
        const response = await send(url, {
          ...init,
          body: JSON.stringify({
            ...original,
            org: config.org,
            ttlSeconds: TTL,
            noEnv: true,
            labels: { "paws-smoke": deps.uuid },
          }),
        });
        return response;
      }
      if (init.method !== "GET") {
        const current = await exact();
        if (
          current === null ||
          !path.startsWith(`/sandboxes/${sandbox}`) ||
          !new RegExp(`^/sandboxes/${sandbox}(?:/(?:resume|stop|commands|network))?$`).test(path)
        )
          throw new Error("Cannot mutate an unverified sandbox.");
        if (path.endsWith("/network")) {
          const policy = row(JSON.parse(String(init.body)));
          if (
            init.method !== "PUT" ||
            policy.inbound !== "boat-only" ||
            !Array.isArray(policy.inboundAllow) ||
            policy.inboundAllow.length !== 0
          )
            throw new Error("Unexpected Boat network policy.");
        }
        if (path.endsWith("/resume"))
          return send(url, { ...init, body: JSON.stringify({ type: "small", ttlSeconds: TTL }) });
      }
      return send(url, init);
    },
  });
  const plugin = createBoatVmPlugin(
    boat,
    (error) => error instanceof ProvisioningError && error.code === "missing",
  );
  async function until(predicate: () => Promise<boolean>) {
    for (let i = 0; i < 15; i++) {
      if (await predicate()) return;
      if (i !== 14) await deps.wait();
    }
    throw new Error("Boat transition not verified.");
  }

  try {
    deps.report(
      `Two 600-second starts estimate: USD ${budget(config.hourlyUsd, config.maxUsd).toFixed(6)} (not a charge cap)`,
    );
    const personal = config.org === "personal";
    const limits = await get(personal ? "/limits?include=features" : "/limits");
    if (limits?.canStart !== true) throw new Error("Boat cannot start a sandbox.");
    const starts = row(limits.starts);
    for (const period of personal ? ["minute", "hour", "day"] : ["minute"]) {
      const remaining = row(starts[period]).remaining;
      if (typeof remaining !== "number" || remaining < 2)
        throw new Error("Boat wallet cannot authorize both starts.");
    }
    if (personal) {
      if (
        typeof limits.subscriptionRemainingSeconds !== "number" ||
        limits.subscriptionRemainingSeconds < 2 * TTL
      )
        throw new Error("Insufficient included time for both starts.");
      if (
        !Array.isArray(limits.features) ||
        !limits.features.some((f) => row(f).key === "networkControls" && row(f).available === true)
      )
        throw new Error("Network controls unavailable.");
    }
    if ((await inventory("limit=1")).length) throw new Error("Use an empty test wallet.");
    deps.report(`Recovery wallet: ${config.org}; name: ${name}; label: paws-smoke=${deps.uuid}`);
    phase("create");
    const vm = await plugin.adapter.create(name, SIZE, name);
    const observed = await exact();
    if (observed === null || vm.id !== sandbox)
      throw new Error("Sandbox create identity not confirmed.");
    phase("ready");
    await until(async () => (await plugin.adapter.status(name)) === "running");
    await plugin.adapter.verifyNetwork(name);
    const command = await plugin.adapter.exec(name, `printf %s ${PROBE}`, { timeoutMs: 10_000 });
    if (command.exitCode !== 0 || command.stdout !== PROBE) throw new Error("Guest probe failed.");
    phase("stop");
    await plugin.adapter.sleep(name);
    await until(async () => (await plugin.adapter.status(name)) === "stopped");
    phase("resume");
    await plugin.adapter.wake(name);
    await until(async () => (await plugin.adapter.status(name)) === "running");
    await plugin.adapter.verifyNetwork(name);
  } catch {
    failed = stage;
  } finally {
    if (sent) {
      phase("cleanup");
      cleanupVerified = false;
      try {
        await until(async () => (await exact()) !== null);
        await plugin.adapter.delete(name);
        await until(
          async () =>
            (await exact()) === null && (await get(`/sandboxes/${sandbox}`, true)) === null,
        );
        cleanupVerified = true;
      } catch {
        cleanupVerified = false;
      }
      deps.report(
        `Cleanup ${cleanupVerified ? "verified" : "UNVERIFIED"}: ${config.org}/${name}; sandbox=${sandbox ?? "unknown"}`,
      );
    }
  }
  return { failed, cleanupVerified };
}

if (import.meta.main) {
  try {
    const config = boatOptions(process.argv.slice(2), process.env);
    if (!config)
      console.log(
        "Boat dry run made no provider requests. A live run requires explicit consent, --org (team ID or personal), --hourly-usd and --max-usd.",
      );
    else {
      const result = await verifyBoat(config, {
        fetch: globalThis.fetch,
        report: console.log,
        wait: () => delay(2_000),
        uuid: randomUUID().replaceAll("-", ""),
      });
      if (result.failed || !result.cleanupVerified) {
        console.error(`Boat smoke did not pass: ${result.failed ?? "cleanup"}.`);
        process.exitCode = 1;
      }
    }
  } catch {
    console.error(
      "Boat smoke refused. Check consent, credentials and --org, --hourly-usd and --max-usd.",
    );
    process.exitCode = 1;
  }
}
