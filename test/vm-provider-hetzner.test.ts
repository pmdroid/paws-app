import { vmContract } from "./vm-provider-contract";
import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  enrollRunnerSteps,
  insertPluginPackageSteps,
  issueVmByIdSteps,
  noteRunnerSeenSteps,
  openVmAllocationsSteps,
  readSettingSteps,
  recordRunnerHostStatusSteps,
  releaseIssueVmSteps,
  updateSettingSteps,
  vmAllocationForUpdateSteps,
} from "../src/db";
import { createIssueVmSweep, createNewVmRunnerRelease, recordIssueVmSteps } from "../src/issue-vm";
import { createCloudIssueVmDrivers } from "../src/issue-vm/cloud";
import { vmSetupKey } from "../src/issue-vm/plugin-setup";
import { startInstalledPlugins, takeInstalledVms } from "../src/plugin-packages";
import type { SetupVmPlugin } from "../src/plugins";
import { createHetznerVmPlugin as sourceHetzner } from "../packages/plugin-hetzner/src/plugin";
import { workspaceId, workspaceTokenHash } from "../src/workspace";
import { hetznerHost } from "./hetzner-setup";
import { packagedPlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { pluginPage } from "./plugin-page";
import { CURRENT_RUNNER_RELEASE, seed } from "./pglite-fixtures";
import { workspaceWithRunners } from "./runner-slot-fixture";

const vm = "paws-vm-hetzner-fixture";
const cloudInit = "#cloud-config\nruncmd: []\n";
const options = {
  serverType: "cpx22",
  image: "ubuntu-24.04",
  location: "hel1",
  firewallId: 900,
  installationId: "synthetic-installation",
};

type Method = "GET" | "POST" | "DELETE";
type Server = {
  id: number;
  name: string;
  status: string;
  labels: Record<string, unknown>;
  private_net: unknown[];
  public_net: {
    firewalls: Array<{ id: number; status: string }>;
    ipv4?: { id: number };
    ipv6?: { id: number };
  };
};
type FixtureOptions = {
  token?: string;
  name?: string;
  onPowerOn?(startupData: string): Promise<void>;
  missingFirewall?: boolean;
  attachExtraFirewall?: boolean;
  privateNetwork?: boolean;
  unsafeRule?: object;
  driftAfterCreate?: boolean;
  loseCreateReply?: boolean;
  createError?: { status: number; code: string };
  missingIpv6?: boolean;
  wrongAssignee?: boolean;
  noAutoDelete?: boolean;
  retainedIp?: boolean;
  ambiguousAbsence?: boolean;
  unownedFirewall?: boolean;
  wrongManagedClaim?: boolean;
  firewallCreateGate?: { entered(): void; proceed: Promise<void> };
  loseFirewallResponse?: "before" | "after";
  noPricing?: boolean;
};

type Kind = "source" | "package";
let packagedHetzner: typeof sourceHetzner;
beforeAll(async () => {
  const built = (await packagedPlugin("hetzner")) as unknown as {
    createHetznerVmPlugin: typeof sourceHetzner;
  };
  packagedHetzner = built.createHetznerVmPlugin;
});

function hetznerApi(fail: FixtureOptions = {}, kind: Kind = "source") {
  const { name: vmName = vm, token = "fixture-only-token" } = fail;
  let startupData = "";
  const calls: Array<{ path: string; method: string | undefined; body?: unknown }> = [];
  let server: Server | null = null;
  let inspectCount = 0;
  let addressesCreated = false;
  let managedFirewall: Record<string, unknown> | null = null;
  let firewallClaim: string | null = null;

  async function fetch(url: string, init: RequestInit): Promise<Response> {
    const parsed = new URL(url);
    const checksum = /\/releases\/download\/.+\/(.+\.deb)\.sha256$/.exec(parsed.pathname);
    if (checksum) return new Response(`${"b".repeat(64)}  ${checksum[1]}`);
    expect(parsed.origin).toBe("https://api.hetzner.cloud");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${token}`);
    const path = parsed.pathname.replace(/^\/v1/, "") + parsed.search;
    const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ path, method: init.method, body });
    if (init.method === "GET" && path.startsWith("/firewalls?")) {
      const name = parsed.searchParams.get("name");
      expect(name).toMatch(/^paws-ingress-deny-[a-f0-9]{32}$/);
      expect(parsed.searchParams.get("per_page")).toBe("2");
      return Response.json({
        firewalls: fail.unownedFirewall
          ? [{ id: 900, name }]
          : managedFirewall
            ? [managedFirewall]
            : [],
        meta: { pagination: { next_page: null } },
      });
    }
    switch (`${init.method} ${path}`) {
      case `GET /servers?name=${vmName}`:
        return Response.json({ servers: server === null ? [] : [server] });
      case "POST /firewalls": {
        fail.firewallCreateGate?.entered();
        await fail.firewallCreateGate?.proceed;
        if (fail.loseFirewallResponse === "before") throw new Error("lost before committing");
        const data = body as {
          name: string;
          labels: object;
          rules: unknown[];
          apply_to: unknown[];
        };
        expect(data.rules).toEqual([]);
        expect(data.apply_to).toEqual([]);
        managedFirewall = {
          id: 900,
          name: data.name,
          rules: [],
          labels: fail.wrongManagedClaim
            ? { ...data.labels, "paws-firewall-claim": "another-claim" }
            : data.labels,
          applied_to: [],
        };
        if (fail.loseFirewallResponse === "after") throw new Error("lost after committing");
        return Response.json({ firewall: managedFirewall }, { status: 201 });
      }
      case "GET /firewalls/900":
        return Response.json({
          firewall: {
            ...managedFirewall,
            id: 900,
            rules: fail.unsafeRule
              ? [fail.unsafeRule]
              : fail.driftAfterCreate && server
                ? [{ direction: "in" }]
                : [],
          },
        });
      case "GET /pricing":
        if (fail.noPricing)
          return Response.json({ error: { code: "unavailable" } }, { status: 503 });
        return Response.json({
          pricing: {
            currency: "USD",
            server_types: [
              { name: "cpx22", prices: [{ location: "hel1", price_hourly: { gross: "0.040" } }] },
            ],
            primary_ips: [
              { type: "ipv4", prices: [{ location: "hel1", price_hourly: { gross: "0.002" } }] },
            ],
          },
        });
      case "GET /server_types?name=cpx22":
        return Response.json({
          server_types: [
            {
              ...{ name: "cpx22", cores: 2, memory: 4, disk: 80, architecture: "x86" },
              prices: [{ location: "hel1" }],
            },
          ],
        });
      case "POST /servers": {
        if (fail.createError) {
          return Response.json(
            {
              error: { code: fail.createError.code, message: "fixture-only-token and cloud-init" },
            },
            { status: fail.createError.status },
          );
        }
        const valid = body as { labels: Record<string, unknown> };
        addressesCreated = true;
        startupData = String((body as { user_data?: unknown }).user_data);
        server = {
          id: 75,
          name: vmName,
          status: "off",
          labels: valid.labels,
          private_net: fail.privateNetwork ? [{ network: 9 }] : [],
          public_net: {
            ipv4: { id: 80 },
            ...(fail.missingIpv6 ? {} : { ipv6: { id: 81 } }),
            firewalls: fail.missingFirewall
              ? []
              : [
                  { id: 900, status: "pending" },
                  ...(fail.attachExtraFirewall ? [{ id: 901, status: "applied" }] : []),
                ],
          },
        };
        if (fail.loseCreateReply) throw new Error("fixture lost the create response after commit");
        return Response.json({ server, root_password: "not-returned-by-adapter" }, { status: 201 });
      }
      case "GET /servers/75":
        if (!server) return Response.json({ error: { code: "not_found" } }, { status: 404 });
        if (++inspectCount > 1 && !fail.missingFirewall) {
          const fw = server.public_net.firewalls[0];
          if (fw) fw.status = "applied";
        }
        return Response.json({ server });
      case "POST /servers/75/actions/poweron":
        if (!server) throw new Error("fixture server is not present");
        expect(server.public_net.firewalls).toEqual([{ id: 900, status: "applied" }]);
        expect(server.private_net).toEqual([]);
        server.status = "running";
        await fail.onPowerOn?.(startupData);
        return Response.json({ action: { id: 777, status: "success" } }, { status: 201 });
      case "POST /servers/75/actions/shutdown":
        if (!server) throw new Error("fixture server is not present");
        server.status = "off";
        return Response.json({ action: { id: 778, status: "success" } }, { status: 201 });
      case "GET /primary_ips/80":
      case "GET /primary_ips/81": {
        const v4 = path.endsWith("80");
        if (!addressesCreated || (!server && (!fail.retainedIp || !v4))) {
          if (fail.ambiguousAbsence) return new Response(null, { status: 204 });
          return Response.json({ error: { code: "not_found" } }, { status: 404 });
        }
        return Response.json({
          primary_ip: {
            id: v4 ? 80 : 81,
            type: v4 ? "ipv4" : "ipv6",
            assignee_type: "server",
            assignee_id: fail.wrongAssignee || server === null ? 999 : server.id,
            auto_delete: !fail.noAutoDelete,
          },
        });
      }
      case "DELETE /servers/75":
        server = null;
        return new Response(null, { status: 204 });
      default:
        throw new Error(`Unexpected fixture call: ${init.method} ${path}`);
    }
  }

  const open = (
    config: Readonly<Parameters<typeof sourceHetzner>[0]> = options,
    boot?: Parameters<typeof sourceHetzner>[2],
  ) =>
    (kind === "package" ? packagedHetzner : sourceHetzner)(
      config,
      {
        readToken: () => "fixture-only-token",
        fetch,
        firewallClaims: {
          async read() {
            return firewallClaim;
          },
          async claim(value) {
            if (firewallClaim !== null) return false;
            firewallClaim = value;
            return true;
          },
        },
        timeoutMs: fail.retainedIp ? 100 : 1000,
        pollMs: 1,
      },
      boot,
    );
  return {
    open,
    fetch,
    calls,
    count: (method: Method, path: string) =>
      calls.filter((call) => call.method === method && call.path === path).length,
  };
}

describe.each(["source", "package"] as const)("Hetzner / %s", (kind) => {
  const fixture = (fail?: FixtureOptions) => hetznerApi(fail, kind);
  const createHetznerVmPlugin: typeof sourceHetzner = (...args) =>
    (kind === "package" ? packagedHetzner : sourceHetzner)(...args);

  test("Hetzner creates an unbooted server and verifies the firewall before first boot", async () => {
    const w = fixture();
    const { adapter, capabilities } = w.open();
    expect(capabilities).toMatchObject({ exec: false, sleep: true });
    expect(Object.keys(adapter)).not.toContain("exec");
    expect(await adapter.status(vm)).toBe("missing");
    expect(await adapter.create(vm, { startupData: cloudInit, cpu: 2 }, "slot-1")).toEqual({
      id: "75",
      name: vm,
    });
    const created = w.calls.find(({ method, path }) => method === "POST" && path === "/servers");
    expect(created?.body).toEqual({
      name: vm,
      server_type: "cpx22",
      image: "ubuntu-24.04",
      location: "hel1",
      user_data: cloudInit,
      start_after_create: false,
      firewalls: [{ firewall: 900 }],
      public_net: { enable_ipv4: true, enable_ipv6: true },
      labels: { "paws-installation": "synthetic-installation", "paws-create": expect.any(String) },
    });
    const commands = w.calls.map(({ path, method }) => `${method} ${path}`);
    expect(
      commands.slice(
        commands.indexOf("POST /servers"),
        commands.indexOf("POST /servers/75/actions/poweron") + 1,
      ),
    ).toEqual([
      "POST /servers",
      "GET /servers/75",
      "GET /servers/75",
      "GET /firewalls/900",
      "POST /servers/75/actions/poweron",
    ]);
    expect(await adapter.verifyNetwork(vm)).toEqual({ inbound: "closed", outbound: "open" });
    expect(await adapter.status(vm)).toBe("running");
    await adapter.sleep(vm);
    await adapter.sleep(vm);
    expect(await adapter.status(vm)).toBe("stopped");
    expect(w.count("POST", "/servers/75/actions/shutdown")).toBe(1);
    await adapter.wake(vm);
    expect(await adapter.status(vm)).toBe("running");
    expect(await adapter.delete(vm)).toBe("deleted");
    expect(await adapter.delete(vm)).toBe("missing");
    expect(w.count("DELETE", "/servers/75")).toBe(1);
  });

  test("creates a default empty firewall once before a managed VM and reuses it across adapter restarts", async () => {
    const w = fixture();
    const config = { ...options, firewallId: undefined };
    const plugin = w.open(config);
    const { adapter } = plugin;
    // Why: Paws makes this firewall with the first server, so a key without one is fine.
    expect(await plugin.checkKey()).toMatchObject({
      state: "working",
      facts: [{ name: "key" }, { text: "Paws creates it with the first server" }],
    });
    expect(await adapter.status(vm)).toBe("missing");
    expect(w.count("POST", "/firewalls")).toBe(0);
    await adapter.create(vm, { startupData: cloudInit }, "slot-1");
    const order = w.calls.map(({ path, method }) => `${method} ${path}`);
    expect(order.indexOf("POST /firewalls")).toBeLessThan(order.indexOf("POST /servers"));
    const server = w.calls.find((call) => call.method === "POST" && call.path === "/servers");
    expect(server?.body).toMatchObject({
      firewalls: [{ firewall: 900 }],
      start_after_create: false,
    });
    expect(server?.body).not.toHaveProperty("networks");
    const restarted = w.open(config).adapter;
    await restarted.verifyNetwork(vm);
    await restarted.delete(vm);
    await restarted.create(vm, { startupData: cloudInit }, "slot-2");
    expect(w.count("POST", "/firewalls")).toBe(1);
    expect(
      w.calls.some(({ path, method }) => path.startsWith("/firewalls") && method === "DELETE"),
    ).toBe(false);
  });

  test.each(["before", "after"] as ("before" | "after")[])(
    "does not repeat a lost managed firewall POST (%s commit)",
    async (loseFirewallResponse) => {
      const w = fixture({ loseFirewallResponse });
      const config = { ...options, firewallId: undefined };
      await expect(
        w.open(config).adapter.create(vm, { startupData: cloudInit }, "slot-1"),
      ).rejects.toMatchObject({ code: "unreachable" });
      expect(w.count("POST", "/servers")).toBe(0);
      const resumed = w.open(config).adapter.create(vm, { startupData: cloudInit }, "slot-2");
      if (loseFirewallResponse === "after")
        await expect(resumed).resolves.toEqual({ name: vm, id: "75" });
      else await expect(resumed).rejects.toMatchObject({ code: "missing" });
      expect(w.count("POST", "/firewalls")).toBe(1);
    },
  );

  test("a second adapter cannot POST a managed firewall while the first claim is in flight", async () => {
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const w = fixture({
      firewallCreateGate: { entered: () => entered.resolve(), proceed: proceed.promise },
    });
    const config = { ...options, firewallId: undefined };
    const first = w.open(config).adapter.create(vm, { startupData: cloudInit }, "slot-1");
    try {
      await entered.promise;
      await expect(
        w.open(config).adapter.create(vm, { startupData: cloudInit }, "slot-2"),
      ).rejects.toMatchObject({ code: "missing" });
      expect(w.count("POST", "/firewalls")).toBe(1);
      expect(w.count("POST", "/servers")).toBe(0);
    } finally {
      proceed.resolve();
      await first;
    }
  });

  test("a managed firewall receipt with a different claim never authorizes VM creation", async () => {
    const w = fixture({ wrongManagedClaim: true });
    const config = { ...options, firewallId: undefined };
    for (const operationId of ["slot-1", "slot-2"]) {
      await expect(
        w.open(config).adapter.create(vm, { startupData: cloudInit }, operationId),
      ).rejects.toMatchObject({ code: "firewall" });
    }
    expect(w.count("POST", "/firewalls")).toBe(1);
    expect(w.count("POST", "/servers")).toBe(0);
  });

  test("rejects an unmanaged namesake without changing it or booting a server", async () => {
    const w = fixture({ unownedFirewall: true });
    await expect(
      w
        .open({ ...options, firewallId: undefined })
        .adapter.create(vm, { startupData: cloudInit }, "slot-1"),
    ).rejects.toMatchObject({ code: "firewall" });
    expect(w.calls.some(({ method }) => method !== "GET")).toBe(false);
  });

  test.each([{ direction: "in" }, { direction: "out" }])(
    "refuses to create a Hetzner server when the approved firewall has a rule %o",
    async (unsafeRule) => {
      const w = fixture({ unsafeRule });
      await expect(
        w.open().adapter.create(vm, { startupData: cloudInit }, "slot-1"),
      ).rejects.toMatchObject({
        code: "firewall",
      });
      expect(w.count("POST", "/servers")).toBe(0);
    },
  );

  test.each([
    { missingFirewall: true },
    { attachExtraFirewall: true },
    { privateNetwork: true },
    { driftAfterCreate: true },
  ])("never starts an unprotected Hetzner VM: %o", async (fail) => {
    const w = fixture(fail);
    await expect(
      w.open().adapter.create(vm, { startupData: cloudInit }, "slot-1"),
    ).rejects.toMatchObject({
      code: "firewall",
    });
    expect(w.count("POST", "/servers/75/actions/poweron")).toBe(0);
  });

  test("lost create is reconciled by owned stable name, not by issuing another create", async () => {
    const w = fixture({ loseCreateReply: true });
    await expect(
      w.open().adapter.create(vm, { startupData: cloudInit }, "slot-1"),
    ).rejects.toMatchObject({
      code: "unreachable",
    });
    const fresh = w.open().adapter;
    expect(await fresh.status(vm)).toBe("stopped");
    await expect(
      fresh.create(vm, { startupData: cloudInit }, "different-operation"),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(fresh.create(vm, {}, "slot-1")).resolves.toEqual({ name: vm, id: "75" });
    expect(w.count("POST", "/servers")).toBe(1);
  });

  test("does not delete or wake a VM owned by a different installation", async () => {
    const w = fixture();
    await w.open().adapter.create(vm, { startupData: cloudInit }, "slot-1");
    const stranger = w.open({ ...options, installationId: "other-installation" }).adapter;
    await expect(stranger.delete(vm)).rejects.toMatchObject({ code: "conflict" });
    await expect(stranger.wake(vm)).rejects.toMatchObject({ code: "conflict" });
    expect(w.count("DELETE", "/servers/75")).toBe(0);
    expect(w.count("POST", "/servers/75/actions/poweron")).toBe(1);
  });

  test("rejects missing first-boot data and requests larger than the configured type", async () => {
    const w = fixture();
    await expect(w.open().adapter.create(vm, {}, "slot-1")).rejects.toMatchObject({
      code: "invalid_config",
    });
    await expect(
      w.open().adapter.create(vm, { startupData: cloudInit, cpu: 4 }, "slot-1"),
    ).rejects.toMatchObject({
      code: "invalid_config",
    });
    expect(w.count("POST", "/servers")).toBe(0);
  });

  test.each([
    [401, "unauthorized", "unauthorized"],
    [403, "forbidden", "unauthorized"],
    [403, "resource_limit_exceeded", "quota"],
    [429, "rate_limit_exceeded", "rate_limited"],
  ])("reports a redacted provider error (%d/%s)", async (status, providerCode, expected) => {
    const w = fixture({ createError: { status, code: providerCode } });
    const result = w.open().adapter.create(vm, { startupData: cloudInit }, "slot-1");
    await expect(result).rejects.toMatchObject({ status, code: expected });
    await expect(result).rejects.not.toThrow("fixture-only-token");
    await expect(result).rejects.not.toThrow("cloud-init");
    expect(w.count("POST", "/servers/75/actions/poweron")).toBe(0);
  });

  test("reports the key and firewall readiness without creating test infrastructure", async () => {
    const healthy = fixture();
    expect(await healthy.open().checkKey()).toMatchObject({ state: "working" });
    expect(healthy.calls.map(({ method, path }) => [method, path])).toEqual([
      ["GET", "/firewalls/900"],
    ]);
    const unsafe = fixture({ unsafeRule: { direction: "in" } });
    expect(await unsafe.open().checkKey()).toMatchObject({ state: "limited" });
    const missing = createHetznerVmPlugin(options, {
      readToken: () => null,
      fetch: async () => {
        throw new Error("unexpected fixture HTTP call without a token");
      },
    });
    expect(await missing.checkKey()).toMatchObject({ state: "rejected" });
  });

  test("bounds a hung transport and aborts it", async () => {
    const signals: AbortSignal[] = [];
    const provider = createHetznerVmPlugin(options, {
      timeoutMs: 20,
      readToken: () => "fixture-only-token",
      fetch: (_url, init) => {
        if (init.signal) signals.push(init.signal);
        return new Promise(() => undefined);
      },
    });
    await expect(provider.adapter.status(vm)).rejects.toMatchObject({ code: "timeout" });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
  });

  const now = 1_800_000_000_000;
  const bootstrapConfig = {
    runnerVersion: "0.1.133",
    runnerSha256: { amd64: "b".repeat(64) },
    controlPlaneUrl: "https://paws.example.com",
    serverCa: null,
    now: () => now,
  };
  const bootContext = {
    name: vm,
    operationId: "slot-1",
    runnerVersion: bootstrapConfig.runnerVersion,
    generation: 1,
    enrollment: { token: "synthetic_enrollment_not_a_secret_00001", expiresAt: now + 600_000 },
    agentsSha256: "c".repeat(64),
  };

  // Why: Skill hooks run scripts from the account homes, and noexec refuses them.
  test("all issue VM setup paths give account homes 256 MiB of temporary storage that can run scripts", () => {
    const { runnerBootstrap } = fixture().open(options, bootstrapConfig);
    for (const script of [
      runnerBootstrap!.render(bootContext),
      readFileSync(join(import.meta.dir, "../deploy/issue-vm/provision.sh"), "utf8"),
      readFileSync(join(import.meta.dir, "../src/provisioning/bootstrap.ts"), "utf8"),
    ]) {
      expect(script).toContain("tmpfs $homes tmpfs nosuid,nodev,size=256m,mode=0700");
      expect(script).not.toContain("noexec");
    }
  });

  test("Hetzner renders stock Ubuntu cloud-init for an exact, integrity-checked runner", async () => {
    const { runnerBootstrap } = fixture().open(options, bootstrapConfig);
    expect(runnerBootstrap?.plan()).toEqual({ image: "ubuntu-24.04", startPoweredOff: true });
    const data = runnerBootstrap!.render(bootContext);
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(32 * 1024);
    const syntax = Bun.spawnSync(["bash", "-n"], { stdin: Buffer.from(data) });
    expect(syntax.stderr.toString()).toBe("");
    expect(syntax.exitCode).toBe(0);
    const integrity = data.indexOf("sha256sum --strict --check --status");
    const installRunner = data.indexOf('install "$deb"');
    const checkMount = data.indexOf('findmnt -n -o FSTYPE --mountpoint "$homes"');
    const checkDocker = data.indexOf("grep -Fq name=rootless");
    const enroll = data.indexOf("runner enroll");
    expect(integrity).toBeGreaterThan(0);
    expect(installRunner).toBeGreaterThan(integrity);
    expect(checkMount).toBeGreaterThan(installRunner);
    expect(checkDocker).toBeGreaterThan(checkMount);
    expect(enroll).toBeGreaterThan(checkDocker);
    expect(data.indexOf('systemctl enable --now "$unit"')).toBeGreaterThan(enroll);
    const list = data.indexOf(
      'install -o root -g root -m 0644 "$work/agents.sha256" /etc/paws-runner/agents.sha256',
    );
    expect(data).toContain(`printf '%s\\n' ${"c".repeat(64)} > "$work/agents.sha256"`);
    expect(list).toBeGreaterThan(enroll);
    expect(list).toBeLessThan(data.indexOf('systemctl enable --now "$unit"'));
    expect(runnerBootstrap!.render({ ...bootContext, agentsSha256: null })).not.toContain(
      "agents.sha256",
    );
    expect(data).not.toMatch(/full-upgrade|fixture-only-token|vsock|ssh.service/);
    expect(data).toContain('--token-file "$work/token"');
    expect(data).toContain('rm -f "$work/token"');
  });

  test("Hetzner refuses unapproved inputs and redacts malformed enrollment data", () => {
    const w = fixture();
    expect(() => w.open({ ...options, image: "debian-12" }, bootstrapConfig)).toThrow(
      "stock Ubuntu 24.04",
    );
    expect(() =>
      w.open(options, { ...bootstrapConfig, runnerSha256: { amd64: "unpinned" } }),
    ).toThrow("approved package checksums");
    for (const controlPlaneUrl of [
      "http://paws.example.com",
      "https://127.0.0.1",
      "https://paws.wg.internal",
      "https://paws.example.com/untrusted",
      "https://user:secret@paws.example.com",
    ])
      expect(() => w.open(options, { ...bootstrapConfig, controlPlaneUrl })).toThrow(
        "public HTTPS origins",
      );
    const { runnerBootstrap } = w.open(options, bootstrapConfig);
    expect(() => runnerBootstrap!.render({ ...bootContext, runnerVersion: "0.1.134" })).toThrow(
      "approved release or create deadline",
    );
    for (const expiresAt of [now, now - 1, now + 600_001])
      expect(() =>
        runnerBootstrap!.render({
          ...bootContext,
          enrollment: { ...bootContext.enrollment, expiresAt },
        }),
      ).toThrow("approved release or create deadline");
    expect(() =>
      runnerBootstrap!.render({
        ...bootContext,
        enrollment: { ...bootContext.enrollment, token: "$()SYNTHETIC_NOT_IN_ERROR" },
      }),
    ).toThrow("approved release or create deadline");
    expect(() => runnerBootstrap!.render({ ...bootContext, agentsSha256: "$(reboot)" })).toThrow(
      "approved release or create deadline",
    );
    expect(w.calls).toEqual([]);
  });

  test("Hetzner fenced create checks the verified provider ID before boot and does not invent guest stages", async () => {
    const w = fixture();
    const { adapter, runnerBootstrap } = w.open(options, bootstrapConfig);
    const spec = { startupData: runnerBootstrap!.render(bootContext) };
    const stages: string[] = [];
    expect(() => adapter.create(vm, spec, bootContext.operationId)).toThrow(
      "verified Paws create claim",
    );
    const ref = await adapter.createFirstBoot(
      vm,
      spec,
      bootContext.operationId,
      {
        issuanceId: "issue-1",
        expiresAt: bootContext.enrollment.expiresAt,
        async beforePowerOn(owned) {
          expect(owned).toEqual({ name: vm, id: "75" });
          expect(w.count("GET", "/firewalls/900")).toBe(2);
          expect(w.count("POST", "/servers/75/actions/poweron")).toBe(0);
        },
      },
      {
        async report(event) {
          stages.push(event.stage);
        },
      },
    );
    expect(ref).toEqual({ name: vm, id: "75" });
    expect(w.count("POST", "/servers/75/actions/poweron")).toBe(1);
    expect(stages).toEqual(["allocating", "securing_network", "booting", "waiting_for_runner"]);
  });

  test("lost Hetzner create reply cannot boot an expired or replaced issuance", async () => {
    let time = now;
    const w = fixture({ loseCreateReply: true });
    const { adapter, runnerBootstrap } = w.open(options, { ...bootstrapConfig, now: () => time });
    const spec = { startupData: runnerBootstrap!.render(bootContext) };
    let attempts = 0;
    const enrollment = {
      issuanceId: "original",
      expiresAt: bootContext.enrollment.expiresAt,
      async beforePowerOn() {
        attempts++;
      },
    };
    await expect(
      adapter.createFirstBoot(vm, spec, bootContext.operationId, enrollment),
    ).rejects.toThrow();
    expect(await adapter.status(vm)).toBe("stopped");
    time = enrollment.expiresAt;
    await expect(
      adapter.createFirstBoot(vm, {}, bootContext.operationId, enrollment),
    ).rejects.toThrow("invalid or expired");
    await expect(
      adapter.createFirstBoot(vm, { startupData: spec.startupData }, bootContext.operationId, {
        ...enrollment,
        issuanceId: "replacement",
        expiresAt: time + 60_000,
      }),
    ).rejects.toThrow("does not match this create");
    expect(w.count("POST", "/servers")).toBe(1);
    expect(w.count("POST", "/servers/75/actions/poweron")).toBe(0);
    expect(attempts).toBe(0);
    expect(() => adapter.delete(vm)).toThrow("exact server and Primary IP identity");
    const owned = await adapter.inventoryOwnedAllocation(vm);
    expect(owned).toEqual(allocation);
    expect(await adapter.deleteOwnedAllocation(vm, owned!)).toEqual(allocation);
    expect(await adapter.status(vm)).toBe("missing");
  });

  test("Hetzner leaves a protected server off when the host claim fails or expires during the fence", async () => {
    let time = now;
    const w = fixture();
    const { adapter, runnerBootstrap } = w.open(options, { ...bootstrapConfig, now: () => time });
    const spec = { startupData: runnerBootstrap!.render(bootContext) };
    const enrollment = {
      issuanceId: "current",
      expiresAt: bootContext.enrollment.expiresAt,
      async beforePowerOn() {
        throw new Error("stale claim");
      },
    };
    await expect(
      adapter.createFirstBoot(vm, spec, bootContext.operationId, enrollment),
    ).rejects.toThrow();
    expect(await adapter.status(vm)).toBe("stopped");
    await expect(
      adapter.createFirstBoot(vm, {}, bootContext.operationId, {
        ...enrollment,
        async beforePowerOn() {
          time = enrollment.expiresAt;
        },
      }),
    ).rejects.toThrow("invalid or expired");
    expect(w.count("POST", "/servers")).toBe(1);
    expect(w.count("POST", "/servers/75/actions/poweron")).toBe(0);
  });

  function runFirstBoot(failure: string) {
    const root = mkdtempSync(join(tmpdir(), "paws-hetzner-first-boot-"));
    try {
      const mockBin = join(root, "bin");
      const log = join(root, "calls");
      mkdirSync(mockBin);
      mkdirSync(join(root, "run"));
      mkdirSync(join(root, "etc"));
      writeFileSync(join(root, "etc", "fstab"), "");
      const driver = join(root, "driver");
      writeFileSync(
        driver,
        [
          "#!/bin/bash",
          "set -eu",
          "cmd=${0##*/}",
          'printf "%s\\n" "$cmd" >> "$LOG"',
          'case "$cmd" in',
          'id) case "$*" in "-u") echo 0;; "-u paws-runner") echo 900;; "-g paws-runner") [[ "$FAILURE" != root_group ]] && echo 903 || echo 0;; *) exit 7;; esac;;',
          'findmnt) case "$*" in *FSTYPE*accounts*) [[ "$FAILURE" != mount ]] && echo tmpfs || echo ext4;; *FSTYPE*) echo tmpfs;; *OPTIONS*) [[ "$FAILURE" != setuid_homes ]] && echo rw,nosuid,nodev || echo rw,nodev;; *) exit 7;; esac;;',
          "dpkg) echo amd64;;",
          'date) if [[ "$FAILURE" == expired ]]; then echo 1800000600; elif [[ "$FAILURE" == slow ]] && grep -q apt-get "$LOG"; then echo 1800000595; elif [[ "$FAILURE" == near ]]; then echo 1800000590; else echo 1800000000; fi;;',
          'timeout) [[ "$1" != --kill-after=5 ]] || shift; if [[ "$FAILURE" == near && "$2" != systemctl ]]; then test "$1" -le 5; fi; shift; exec "$@";;',
          'apt-get) if [[ "$FAILURE" == timeout ]]; then exit 124; fi; [[ "$FAILURE" != install ]];;',
          'curl) while [[ "$1" != -o ]]; do shift; done; : > "$2";;',
          'sha256sum) cat >/dev/null; [[ "$FAILURE" != checksum ]];;',
          'dpkg-deb) case "$3" in Package) echo paws-runner;; Architecture) echo amd64;; Version) [[ "$FAILURE" != version ]] && echo 0.1.133 || echo 0.1.134;; *) exit 7;; esac;;',
          'dpkg-query) echo "installed 0.1.133";;',
          "install) :;;",
          "mountpoint) exit 0;;",
          'stat) case "$*" in *accounts*) echo "900:903:700";; *) exit 7;; esac;;',
          'systemctl) case "$*" in *" -p User "*) echo paws-runner;; *) :;; esac;;',
          "runuser) echo '[\"name=rootless\"]';;",
          'paws-runner) [[ "$*" == *"--token-file "* ]]; test -s "${!#}"; [[ "$FAILURE" != replay ]];;',
          "*) exit 7;;",
          "esac",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      for (const name of [
        "id",
        "findmnt",
        "dpkg",
        "date",
        "timeout",
        "apt-get",
        "curl",
        "sha256sum",
        "dpkg-deb",
        "dpkg-query",
        "install",
        "mountpoint",
        "mount",
        "stat",
        "systemctl",
        "runuser",
        "paws-runner",
      ])
        symlinkSync(driver, join(mockBin, name));
      const { runnerBootstrap } = fixture().open(options, bootstrapConfig);
      const data = runnerBootstrap!
        .render(bootContext)
        .replaceAll("/run/paws-first-boot.", join(root, "run", "paws-first-boot."))
        .replaceAll("/etc/fstab", join(root, "etc", "fstab"))
        .replaceAll("/opt/paws-runner/bin/paws-runner", join(mockBin, "paws-runner"));
      const result = Bun.spawnSync(["bash"], {
        stdin: Buffer.from(data),
        env: { PATH: `${mockBin}:/usr/bin:/bin`, LOG: log, FAILURE: failure },
        timeout: 10_000,
      });
      return {
        status: result.exitCode,
        stderr: result.stderr.toString(),
        calls: readFileSync(log, "utf8"),
        leftovers: readdirSync(join(root, "run")),
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("rendered bootstrap reaches enrollment only after the package and hardening checks", () => {
    const result = runFirstBoot("none");
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("Paws first boot completed; waiting for runner check-in.\n");
    expect(result.leftovers).toEqual([]);
    expect(result.calls).toContain(
      "runuser\ndate\ninstall\ndate\ntimeout\npaws-runner\ninstall\ntimeout\nsystemctl",
    );
  });

  test("each remaining install and enrollment timeout fits the original issuance", () => {
    expect(runFirstBoot("near").status).toBe(0);
    const slow = runFirstBoot("slow");
    expect(slow.status).not.toBe(0);
    expect(slow.calls.match(/apt-get/g)).toHaveLength(1);
    expect(slow.calls).not.toContain("curl");
    expect(slow.leftovers).toEqual([]);
  });

  for (const [failure, stage] of [
    ["expired", "prepare"],
    ["timeout", "packages"],
    ["setuid_homes", "hardening"],
    ["root_group", "hardening"],
    ["install", "packages"],
    ["checksum", "runner"],
    ["version", "runner"],
    ["mount", "hardening"],
    ["replay", "enroll"],
  ]) {
    test(`rendered bootstrap fails closed and clears the token on ${failure}`, () => {
      const result = runFirstBoot(failure!);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toBe(`Paws first boot failed: ${stage}\n`);
      expect(result.leftovers).toEqual([]);
      if (failure !== "replay") expect(result.calls).not.toContain("paws-runner\n");
    });
  }

  const allocation = { serverId: "75", ipv4Id: "80", ipv6Id: "81" };

  test("owned Hetzner allocation receipts require both auto-deleting IPs and verify all exact IDs are gone", async () => {
    const w = fixture();
    const { adapter } = w.open();
    expect(await adapter.inventoryOwnedAllocation(vm)).toBeNull();
    await adapter.create(vm, { startupData: cloudInit }, "slot-1");
    expect(await adapter.inventoryOwnedAllocation(vm)).toEqual(allocation);
    expect(await adapter.deleteOwnedAllocation(vm, allocation)).toEqual(allocation);
    expect(await adapter.deleteOwnedAllocation(vm, allocation)).toEqual(allocation);
    expect(w.count("DELETE", "/servers/75")).toBe(1);
    expect(w.count("GET", "/primary_ips/80")).toBe(4);
    expect(w.count("GET", "/primary_ips/81")).toBe(4);
    expect(w.calls.filter(({ method }) => method === "DELETE")).toEqual([
      { method: "DELETE", path: "/servers/75", body: undefined },
    ]);
  });

  test.each([{ missingIpv6: true }, { wrongAssignee: true }, { noAutoDelete: true }])(
    "refuses inventory and deletion of a Hetzner VM with unsafe IP identity: %j",
    async (fail) => {
      const w = fixture(fail);
      const { adapter } = w.open();
      await adapter.create(vm, { startupData: cloudInit }, "slot-1");
      await expect(adapter.inventoryOwnedAllocation(vm)).rejects.toThrow();
      await expect(adapter.deleteOwnedAllocation(vm, allocation)).rejects.toThrow();
      expect(w.count("DELETE", "/servers/75")).toBe(0);
    },
  );

  test("deletion refuses mismatched saved IPs or a server belonging to another installation", async () => {
    const w = fixture();
    const { adapter } = w.open();
    await adapter.create(vm, { startupData: cloudInit }, "slot-1");
    await expect(
      adapter.deleteOwnedAllocation(vm, { ...allocation, ipv4Id: "701" }),
    ).rejects.toThrow("allocation changed");
    const foreign = w.open({ ...options, installationId: "other-installation" });
    await expect(foreign.adapter.deleteOwnedAllocation(vm, allocation)).rejects.toThrow(
      "not owned",
    );
    expect(w.count("DELETE", "/servers/75")).toBe(0);
  });

  test("cleanup must not claim success or send any IP delete when an IP remains or receives an empty 2xx", async () => {
    for (const fail of [{ retainedIp: true }, { ambiguousAbsence: true }]) {
      const w = fixture(fail);
      const { adapter } = w.open();
      await adapter.create(vm, { startupData: cloudInit }, "slot-1");
      await expect(adapter.deleteOwnedAllocation(vm, allocation)).rejects.toThrow();
      expect(w.count("DELETE", "/servers/75")).toBe(1);
      expect(w.count("DELETE", "/primary_ips/80")).toBe(0);
      expect(w.count("DELETE", "/primary_ips/81")).toBe(0);
    }
  });

  test("durable reservation runs after firewall preflight and can refuse allocation", async () => {
    const w = fixture();
    const { adapter, runnerBootstrap } = w.open(options, bootstrapConfig);
    const spec = { startupData: runnerBootstrap!.render(bootContext) };
    let reservations = 0;
    await expect(
      adapter.createFirstBoot(vm, spec, bootContext.operationId, {
        issuanceId: "current",
        expiresAt: bootContext.enrollment.expiresAt,
        async beforeAllocate() {
          reservations++;
          expect(w.count("GET", "/firewalls/900")).toBe(1);
          expect(w.count("POST", "/servers")).toBe(0);
          throw new Error("operator capacity is exhausted");
        },
        async beforePowerOn() {
          throw new Error("not reached");
        },
      }),
    ).rejects.toThrow("operator capacity is exhausted");
    expect(reservations).toBe(1);
    expect(w.count("POST", "/servers")).toBe(0);
  });

  vmContract("hetzner", (failure) => {
    const w = fixture(
      failure
        ? {
            createError:
              failure === "quota"
                ? { status: 403, code: "resource_limit_exceeded" }
                : { status: 401, code: "unauthorized" },
          }
        : {},
    );
    const plugin = w.open();
    const runnerBootstrap = w.open(options, bootstrapConfig).runnerBootstrap!;
    return {
      plugin: { ...plugin, runnerBootstrap },
      name: vm,
      quotaStatus: 403,
      spec: { startupData: runnerBootstrap.render(bootContext) },
      check: plugin.checkKey,
    };
  });
});

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const asBuilt = (code: string) => code;
const runnerVersion = CURRENT_RUNNER_RELEASE;
const savedSetup = JSON.stringify({
  installationId: "paws-0123456789abcdef",
  serverType: "cpx22",
  location: "hel1",
  size: { vcpus: 2, memoryGb: 4, diskGb: 80 },
  architecture: "amd64",
  serverHourlyUsdMicros: 40_000,
  primaryIpv4HourlyUsdMicros: 2_000,
  runnerVersion,
  runnerSha256: "a".repeat(64),
  placement: true,
});

/* Why: Everything a running Paws uses, with a fake Hetzner behind the global fetch. */
async function switching(
  fail: FixtureOptions = {},
  saved: string | null = savedSetup,
  operatorProfile?: string,
) {
  const { db, close } = await tempStore();
  closers.push(close);
  const home = mkdtempSync(join(tmpdir(), "paws-hetzner-switch-"));
  closers.push(() => rmSync(home, { recursive: true, force: true }));
  const { queue, workspace, userId } = await workspaceWithRunners(db);
  await queue("PAS-1");
  const vmId = await db.transaction((q) =>
    recordIssueVmSteps(q, {
      workspaceId: workspace.id,
      memberUserId: userId,
      itemId: "PAS-1",
      provider: "hetzner",
      spec: { vcpus: 2, memoryGb: 4, diskGb: 40, packages: [] },
      now: Date.now(),
    }),
  );
  if (saved !== null)
    await db.transaction((q) => updateSettingSteps(q, "vm-provider.hetzner.setup", () => saved));

  const enroll = async (startupData: string) => {
    const token = /'([^']+)' > "\$work\/token"/.exec(startupData)?.[1];
    const runnerId = workspaceId();
    const at = Date.now();
    await db.transaction(function* (q) {
      yield* enrollRunnerSteps(q, {
        tokenHash: workspaceTokenHash(token!),
        runnerId,
        name: `paws-vm-${vmId.toLowerCase()}`,
        now: at,
        runnerTokenHash: "fixture",
      });
      yield* noteRunnerSeenSteps(q, runnerId, at);
      yield* recordRunnerHostStatusSteps(q, runnerId, { runnerVersion }, at);
    });
  };
  const api = hetznerApi({ name: `paws-${vmId.toLowerCase()}`, onPowerOn: enroll, ...fail });
  const spy = spyOn(globalThis, "fetch").mockImplementation(api.fetch as typeof fetch);
  closers.push(() => spy.mockRestore());

  const source = { PAWS_HETZNER_ISSUE_VM: operatorProfile };
  const runnerRelease = createNewVmRunnerRelease({
    installed: runnerVersion,
    latest: async () => runnerVersion,
  });
  const host = hetznerHost(db, { home, runnerRelease, source });
  if (fail.token === undefined) await host("hetzner").setup!.saveKey("fixture-only-token");
  const install = async (change: (code: string) => string = asBuilt) => {
    const dist = join(import.meta.dir, "../packages/plugin-hetzner/dist");
    const manifest = await Bun.file(join(dist, "paws-plugin.json")).json();
    const built = await Bun.file(join(dist, "plugin.js")).text();
    const changed = change(built);
    if (change !== asBuilt) expect(changed).not.toBe(built);
    const code = new TextEncoder().encode(changed);
    const sha256 = new Bun.CryptoHasher("sha256").update(code).digest("hex");
    await seed(db, (q) => q.orm.delete(q.t.pluginPackage));
    await db.run((q) =>
      insertPluginPackageSteps(q, {
        package: manifest.package,
        version: manifest.version,
        kind: manifest.kind,
        pluginId: manifest.id,
        manifest: { ...manifest, sha256 },
        integrity: "sha512-test",
        sha256,
        code,
        installedBy: "owner",
        installedAt: 0,
      }),
    );
  };
  // Why: Each start is a Paws that was restarted. "missing" is one without the package.
  const start = async (state: "installed" | "refused" | "missing" = "installed") => {
    const started = await startInstalledPlugins({
      store: db,
      folder: home,
      off: state === "missing",
      vmHost: host,
    });
    expect([...started.starts.values()].flat().map(({ problem }) => problem)).toEqual(
      {
        installed: [null],
        refused: ["This version lacks parts that Paws needs. Install another version."],
        missing: [],
      }[state],
    );
    const { setupVms, vmProviders } = takeInstalledVms(started);
    expect(vmProviders).toEqual([]);
    expect(setupVms).toHaveLength(state === "installed" ? 1 : 0);
    const plugin = setupVms[0]!;
    const unused = async () => {
      throw new Error("unused");
    };
    const drivers = createCloudIssueVmDrivers({
      store: db,
      remoteVms: [],
      preparedVms: [],
      readToken: () => null,
      bootstrap: unused,
      setupVms,
    });
    return {
      plugin,
      sweep: (now = Date.now) =>
        createIssueVmSweep(db, { drivers, now, canPlace: () => plugin?.canPlace() ?? false })(),
    };
  };
  return {
    api,
    db,
    host,
    page: (plugin: SetupVmPlugin) => pluginPage(db, home, workspace.id, () => ({ vms: [plugin] })),
    install,
    start,
    row: () => db.run((q) => issueVmByIdSteps(q, vmId)),
    bill: () => db.run((q) => vmAllocationForUpdateSteps(q, vmId)),
    setting: (name: string) => db.run((q) => readSettingSteps(q, name)),
    save: (text: string) =>
      db.transaction((q) => updateSettingSteps(q, "vm-provider.hetzner.setup", () => text)),
    release: () => db.transaction((q) => releaseIssueVmSteps(q, { id: vmId, now: Date.now() })),
  };
}

test("a server stays known and keeps its cost record without the package, which deletes it once it is back", async () => {
  const w = await switching();
  await w.install();
  await (await w.start()).sweep();
  expect((await w.row())?.state).toBe("awake");
  const open = await w.bill();
  expect(open).toMatchObject({
    installationId: "paws-0123456789abcdef",
    serverType: "cpx22",
    location: "hel1",
    hourlyUsdMicros: 42_000,
    serverId: "75",
    primaryIpv4Id: "80",
    primaryIpv6Id: "81",
    endedAt: null,
  });
  const claim = await w.setting("hetzner.firewall.claim.paws-0123456789abcdef");
  expect(claim).not.toBeNull();
  const counted = async () => (await w.db.run((q) => openVmAllocationsSteps(q, "hetzner"))).length;

  const calls = w.api.calls.length;
  const without = await w.start("missing");
  await without.sweep();
  expect(await w.release()).toBe(true);
  for (let pass = 1; pass < 4; pass++) await without.sweep(() => Date.now() + pass * 600_000);
  expect(await w.row()).toMatchObject({ deletedAt: null });
  expect(await w.bill()).toEqual(open);
  expect(await counted()).toBe(1);
  expect(w.api.calls).toHaveLength(calls);

  const back = await w.start();
  expect(back.plugin.canPlace()).toBe(true);
  for (let pass = 4; pass < 7; pass++) await back.sweep(() => Date.now() + pass * 600_000);
  expect((await w.row())?.state).toBe("deleted");
  expect(await w.bill()).toMatchObject({
    ...open,
    endedAt: expect.any(Number),
    cleanup: "deleted",
  });
  expect(await counted()).toBe(0);
  expect(w.api.count("POST", "/servers")).toBe(1);
  expect(w.api.count("POST", "/firewalls")).toBe(1);
  expect(w.api.count("DELETE", "/servers/75")).toBe(1);
  expect(await w.setting("vm-provider.hetzner.setup")).toBe(savedSetup);
  expect(await w.setting("hetzner.firewall.claim.paws-0123456789abcdef")).toBe(claim);
});

test("the key saved on Hetzner's page makes the next server, which is booked until it is deleted, also with Hetzner off", async () => {
  const w = await switching({ token: "page-token" }, null);
  await w.install();
  const first = await w.start();
  const page = await w.page(first.plugin);
  const id = "vm-provider:hetzner";
  const form = { location: "hel1", serverType: "cpx22", placement: true };
  const unchecked = await page.save(id, form);
  expect(await unchecked.json()).toEqual({ error: expect.stringContaining("token") });
  const saved = await page.save(id, form, { token: "page-token" });
  expect({ status: saved.status, body: await saved.text() }).toMatchObject({ status: 200 });
  expect(JSON.stringify(await page.entry(id))).not.toContain("page-token");

  const now = await w.start();
  await now.sweep();
  expect((await w.row())?.state).toBe("awake");
  expect(await w.bill()).toMatchObject({
    ...{ serverId: "75", hourlyUsdMicros: 42_000 },
    ...{ startedAt: expect.any(Number), endedAt: null },
  });

  const replaced = await page.save(id, form, { token: "second-token" });
  expect(await replaced.json()).toEqual({ error: expect.stringContaining("still open") });
  expect((await page.save(id, { ...form, placement: false })).status).toBe(200);
  const off = await w.start();
  expect(off.plugin.canPlace()).toBe(false);
  expect(await w.release()).toBe(true);
  for (let pass = 1; pass < 4; pass++) await off.sweep(() => Date.now() + pass * 600_000);
  expect((await w.row())?.state).toBe("deleted");
  expect(await w.bill()).toMatchObject({ cleanup: "deleted", endedAt: expect.any(Number) });
  expect(w.api.count("DELETE", "/servers/75")).toBe(1);
});

test("a server whose create reply was lost is found and deleted after a restart", async () => {
  const w = await switching({ loseCreateReply: true });
  await w.install();
  await (await w.start()).sweep();
  expect(await w.bill()).toMatchObject({ serverId: null, endedAt: null });
  const after = await w.start();
  for (let pass = 1; pass < 4; pass++) await after.sweep(() => Date.now() + pass * 600_000);
  expect((await w.row())?.state).toBe("deleted");
  expect(await w.bill()).toMatchObject({ serverId: "75", cleanup: "deleted" });
  expect(w.api.count("POST", "/servers")).toBe(1);
  expect(w.api.count("DELETE", "/servers/75")).toBe(1);
});

test("Paws starts no server once its package is removed, also before the restart", async () => {
  const w = await switching();
  await w.install();
  const running = await w.start();
  await seed(w.db, (q) => q.orm.delete(q.t.pluginPackage));
  expect(running.plugin.canPlace()).toBe(true);
  await running.sweep();
  expect(await w.bill()).toBeNull();
  expect(w.api.count("POST", "/servers")).toBe(0);
});

test("installing the package turns nothing on", async () => {
  const empty = await switching({}, null);
  await empty.install();
  const off = await switching({}, JSON.stringify({ ...JSON.parse(savedSetup), placement: false }));
  await off.install();
  for (const w of [empty, off]) {
    const { plugin, sweep } = await w.start();
    expect(plugin.canPlace()).toBe(false);
    await sweep();
    expect(await w.bill()).toBeNull();
    expect(w.api.count("POST", "/servers")).toBe(0);
  }
});

// Why: `p` is the finished plugin of the built package, before Paws sees it.
const changed = (statement: string) => (code: string) =>
  code.replace(
    /,(\w+) as default\};?\s*$/,
    `};export default async(host)=>{const p=await $1(host);${statement};return p}`,
  );

test.each([
  ["can't delete a server", "p.billing={...p.billing,deleteOwned:undefined}", "refused"],
  ["has no installation ID", "p.billing={...p.billing,installationId:undefined}", "refused"],
  [
    "names servers differently",
    'p.definition={...p.definition,vm:{...p.definition.vm,namePrefix:"other-"}}',
    "refused",
  ],
  [
    "starts a server before it's protected",
    "p.runnerBootstrap={...p.runnerBootstrap,plan:()=>({startPoweredOff:false})}",
    "refused",
  ],
  [
    "can't write the start-up data",
    "p.runnerBootstrap={...p.runnerBootstrap,render:undefined}",
    "refused",
  ],
  ["offers no size", "p.catalogue={...p.catalogue,sizes:()=>[]}", "refused"],
  ["bills only while awake", 'p.catalogue={...p.catalogue,billedWhile:"awake"}', "refused"],
  ["can't tell that its settings changed", "p.setup={...p.setup,current:undefined}", "refused"],
  ["has another installation ID", 'p.billing={...p.billing,installationId:"other"}', "installed"],
  ["can't use the saved settings", "p.setup={...p.setup,ready:false}", "installed"],
] as [string, string, "refused" | "installed"][])(
  "a server stays open while the installed package %s",
  async (_name, statement, state) => {
    const w = await switching();
    await w.install();
    await (await w.start()).sweep();
    const open = await w.bill();
    expect(await w.release()).toBe(true);

    await w.install(changed(statement));
    const { sweep } = await w.start(state);
    for (let pass = 1; pass < 4; pass++) await sweep(() => Date.now() + pass * 600_000);
    expect(await w.row()).toMatchObject({ deletedAt: null });
    expect(await w.bill()).toEqual(open);
    expect(w.api.count("DELETE", "/servers/75")).toBe(0);

    await w.install();
    const good = await w.start();
    for (let pass = 4; pass < 7; pass++) await good.sweep(() => Date.now() + pass * 600_000);
    expect(await w.bill()).toMatchObject({ serverId: "75", cleanup: "deleted" });
  },
);

test("the operator's own settings start a server and delete it after a restart", async () => {
  const { serverHourlyUsdMicros, primaryIpv4HourlyUsdMicros, ...rest } = JSON.parse(savedSetup);
  const profile = JSON.stringify({
    ...rest,
    image: "ubuntu-24.04",
    runnerSha256: { amd64: rest.runnerSha256 },
    architecture: undefined,
    controlPlaneUrl: "https://paws.example.com",
    runnerApiUrl: "https://paws.example.com:8788",
    quote: {
      currency: "USD",
      location: "hel1",
      serverType: "cpx22",
      // Why: An old profile's own quote is ignored; Hetzner's price list sets the price.
      serverHourlyUsdMicros: serverHourlyUsdMicros / 4,
      primaryIpv4HourlyUsdMicros,
      hourlyCeilingUsdMicros: 11_000,
      expiresAt: Date.now() - 1,
    },
  });
  const w = await switching({}, null, profile);
  await w.install();
  await (await w.start()).sweep();
  expect(await w.bill()).toMatchObject({ serverId: "75", endedAt: null, hourlyUsdMicros: 42_000 });
  expect(w.api.calls.some(({ path }) => path === "/pricing")).toBe(true);
  const { plugin, sweep } = await w.start();
  expect(plugin.setup).toMatchObject({ firstKeyOnly: true, ready: true });
  expect(plugin.setup.note()).toBe(
    "Token configured. Prices come from Hetzner's price list at each start.",
  );
  expect(await w.release()).toBe(true);
  await sweep();
  await sweep();
  expect(await w.bill()).toMatchObject({ serverId: "75", cleanup: "deleted" });
});

test("an operator profile makes no new server while Hetzner's price list can't be read", async () => {
  const { quote: _quote, ...rest } = JSON.parse(savedSetup);
  const profile = JSON.stringify({
    ...rest,
    image: "ubuntu-24.04",
    runnerSha256: { amd64: rest.runnerSha256 },
    architecture: undefined,
    serverHourlyUsdMicros: undefined,
    primaryIpv4HourlyUsdMicros: undefined,
    controlPlaneUrl: "https://paws.example.com",
  });
  const w = await switching({ noPricing: true }, null, profile);
  await w.install();
  const { plugin, sweep } = await w.start();
  expect(plugin.setup).toMatchObject({ firstKeyOnly: true, ready: true });
  expect(plugin.canPlace()).toBe(false);
  expect(plugin.setup.note()).toBe(
    "Paws could not read Hetzner's price for cpx22 in hel1, so it makes no new Hetzner VMs. Restart Paws to try again.",
  );
  await sweep();
  expect(await w.bill()).toBeNull();
});

test("settings that a newer version extended still work, so its server can be deleted", async () => {
  const w = await switching({}, JSON.stringify({ ...JSON.parse(savedSetup), later: true }));
  await w.install();
  const { plugin, sweep } = await w.start();
  expect(plugin.setup.ready).toBe(true);
  await sweep();
  expect(await w.release()).toBe(true);
  await sweep();
  await sweep();
  expect(await w.bill()).toMatchObject({ serverId: "75", cleanup: "deleted" });
});

test("a version that can read the saved settings again deletes the server", async () => {
  const w = await switching();
  await w.install();
  await (await w.start()).sweep();
  expect(await w.release()).toBe(true);
  await w.save(savedSetup.replace('"architecture"', '"arch"'));
  expect((await w.start()).plugin.setup.ready).toBe(false);
  await w.install((code) =>
    code.replace(
      /,(\w+) as default\};?\s*$/,
      `};export default ({vm})=>$1({vm:{...vm,setup:{...vm.setup,read:async(name)=>(await vm.setup.read(name))?.replace('"arch"','"architecture"')??null}}})`,
    ),
  );
  const { sweep } = await w.start();
  await sweep();
  await sweep();
  expect(await w.bill()).toMatchObject({ serverId: "75", cleanup: "deleted" });
});

test("a server that is still open when its settings can't be read is named, and never forgotten", async () => {
  const w = await switching();
  await w.install();
  await (await w.start()).sweep();
  const open = await w.bill();
  expect(await w.release()).toBe(true);
  await w.save("not JSON");
  const { plugin, sweep } = await w.start();
  expect(plugin.setup.note()).toContain("still open and costs money");
  await sweep();
  await sweep();
  expect(
    await plugin.setup.save({
      location: "hel1",
      serverType: "cpx22",
    }),
  ).toBe(plugin.setup.note());
  expect(await w.bill()).toEqual(open);
  expect(await w.setting("vm-provider.hetzner.setup")).toBe("not JSON");

  await w.save(savedSetup);
  const again = await w.start();
  await again.sweep();
  await again.sweep();
  expect(await w.bill()).toMatchObject({ serverId: "75", cleanup: "deleted" });
});

test("settings that Paws can't read don't stop it, and it creates and forgets nothing", async () => {
  const w = await switching({}, "not JSON");
  await w.install();
  const { plugin, sweep } = await w.start();
  expect(plugin.setup.note()).toBe(
    "Paws could not load the saved Hetzner settings. Save them again.",
  );
  expect(plugin.canPlace()).toBe(false);
  await sweep();
  expect(w.api.calls).toEqual([]);
  expect(await w.setting("vm-provider.hetzner.setup")).toBe("not JSON");
});

test("a plugin reaches only the settings of its own provider, and only Hetzner gets any", async () => {
  expect(vmSetupKey("hetzner", "setup")).toBe("vm-provider.hetzner.setup");
  expect(vmSetupKey("hetzner", "firewall.claim.paws-1")).toBe("hetzner.firewall.claim.paws-1");
  for (const name of ["", "../boat", "a b", "a/b", ".hidden"])
    expect(() => vmSetupKey("hetzner", name)).toThrow("Invalid VM plugin setting");
  const { host } = await switching();
  expect(host("boat").setup).toBeUndefined();
  expect(host("hetzner").setup).toBeDefined();
});

test("only the plugin's own code calls Hetzner's API", () => {
  const root = join(import.meta.dir, "..");
  const callers = [...new Bun.Glob("{src,packages}/**/*.{ts,tsx}").scanSync(root)].filter(
    (file) =>
      !file.includes("node_modules") &&
      !file.includes("/dist/") &&
      readFileSync(join(root, file), "utf8").includes("api.hetzner.cloud"),
  );
  expect(callers).toEqual(["packages/plugin-hetzner/src/client.ts"]);
});
