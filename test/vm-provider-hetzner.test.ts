import { expect, test } from "bun:test";
import { createHetznerVmPlugin } from "../src/plugins";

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
  public_net: { firewalls: Array<{ id: number; status: string }> };
};
type FixtureOptions = {
  missingFirewall?: boolean;
  attachExtraFirewall?: boolean;
  privateNetwork?: boolean;
  unsafeRule?: object;
  driftAfterCreate?: boolean;
  loseCreateReply?: boolean;
  createError?: { status: number; code: string };
};

function fixture(fail: FixtureOptions = {}) {
  const calls: Array<{ path: string; method: string | undefined; body?: unknown }> = [];
  let server: Server | null = null;
  let inspectCount = 0;

  async function fetch(url: string, init: RequestInit): Promise<Response> {
    const parsed = new URL(url);
    expect(parsed.origin).toBe("https://api.hetzner.cloud");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-only-token");
    const path = parsed.pathname.replace(/^\/v1/, "") + parsed.search;
    const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ path, method: init.method, body });
    switch (`${init.method} ${path}`) {
      case "GET /servers?name=paws-vm-hetzner-fixture":
        return Response.json({ servers: server === null ? [] : [server] });
      case "GET /firewalls/900":
        return Response.json({
          firewall: {
            id: 900,
            rules: fail.unsafeRule
              ? [fail.unsafeRule]
              : fail.driftAfterCreate && server
                ? [{ direction: "in" }]
                : [],
          },
        });
      case "GET /server_types?name=cpx22":
        return Response.json({ server_types: [{ name: "cpx22", cores: 2, memory: 4, disk: 80 }] });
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
        server = {
          id: 75,
          name: vm,
          status: "off",
          labels: valid.labels,
          private_net: fail.privateNetwork ? [{ network: 9 }] : [],
          public_net: {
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
        return Response.json({ action: { id: 777, status: "success" } }, { status: 201 });
      case "POST /servers/75/actions/shutdown":
        if (!server) throw new Error("fixture server is not present");
        server.status = "off";
        return Response.json({ action: { id: 778, status: "success" } }, { status: 201 });
      case "DELETE /servers/75":
        server = null;
        return new Response(null, { status: 204 });
      default:
        throw new Error(`Unexpected fixture call: ${init.method} ${path}`);
    }
  }

  const open = (
    config: Readonly<typeof options> = options,
    authorizeFirstBoot?: (vm: { name: string; id: string }) => Promise<void>,
  ) =>
    createHetznerVmPlugin(config, {
      readToken: () => "fixture-only-token",
      fetch,
      timeoutMs: 1000,
      pollMs: 1,
      authorizeFirstBoot,
    });
  return {
    open,
    calls,
    count: (method: Method, path: string) =>
      calls.filter((call) => call.method === method && call.path === path).length,
  };
}

test("Hetzner creates an unbooted server and verifies the firewall before first boot", async () => {
  const w = fixture();
  const { adapter, capabilities, secret } = w.open();
  expect(capabilities).toMatchObject({ exec: false, sleep: true, closeInbound: true });
  expect(Object.keys(adapter)).not.toContain("exec");
  expect(secret.name).toBe("hetzner");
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
    "GET /firewalls/900",
    "POST /servers/75/actions/poweron",
  ]);
  await adapter.closeInbound(vm);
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

test("a stale host create claim leaves the firewall-protected server powered off", async () => {
  const w = fixture();
  const { adapter } = w.open(options, async (created) => {
    expect(created).toEqual({ name: vm, id: "75" });
    expect(w.count("GET", "/firewalls/900")).toBeGreaterThanOrEqual(2);
    expect(w.count("POST", "/servers/75/actions/poweron")).toBe(0);
    throw new Error("Fixture create claim expired.");
  });
  await expect(adapter.create(vm, { startupData: cloudInit }, "claim")).rejects.toThrow(
    "Fixture create claim expired.",
  );
  expect(w.count("POST", "/servers/75/actions/poweron")).toBe(0);
  expect(await adapter.status(vm)).toBe("stopped");
  expect(await adapter.delete(vm)).toBe("deleted");
});
