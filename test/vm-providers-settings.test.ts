import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  readVmProviderToken,
  loadSettings,
  saveVmProviderToken,
  useSettingsStore,
} from "../src/config";
import { savedSettingsText, sectionSettings, seedSettings } from "./saved-settings";
import { createFakeExeDev } from "./fake-exe-dev";
import {
  handleRunnerVmKeysSettingsRequest,
  handleVmProvidersSettingsRequest,
  type VmProviderCheckService,
  type VmPluginCatalogue,
} from "../src/settings";
import { fakeVmProvider } from "./fake-vm-provider";
import { createVmProviderChecks, vmPluginKeyChecks } from "../src/vm-provider-checks";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { insertHetznerPackageSteps } from "./hetzner-setup";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";
import { recordIssueVmSteps } from "../src/issue-vm";
import { createExeDevVmPlugin } from "../packages/plugin-exe-dev/src/plugin";

const base = "http://127.0.0.1:8787/api/settings";
const headers = { "content-type": "application/json", "x-paws-csrf": "csrf" };
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function instance(saved = "", installed: Parameters<typeof vmPluginKeyChecks>[2] = []) {
  const { db, close } = await tempStore();
  const home = tempHome();
  const configPath = home;
  if (saved) await seedSettings(db, saved);
  const settings = await useSettingsStore(configPath, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  const exe = createFakeExeDev();
  let clock = 1_000_000;
  const vmChecks = createVmProviderChecks({
    db,
    home,
    checks: vmPluginKeyChecks(home, [createExeDevVmPlugin(exe, () => false)], installed),
    now: () => clock,
  });
  const checks: VmProviderCheckService = {
    canCheck: vmChecks.canCheck,
    run: (name, signal) => vmChecks.runVmProviderCheck(name, signal),
    nextCheckAt: async () => 5_000_000,
  };
  const audits: string[] = [];
  const common = (role: string) => ({
    home,
    csrfToken: "csrf",
    role,
    checks,
    audit: async (_action: string, subject: string) => {
      audits.push(subject);
    },
  });
  const providers = async (
    request: Request,
    role = "admin",
    workspaceId?: string,
    pluginCatalogue?: VmPluginCatalogue,
    userId?: string,
  ) =>
    (await handleVmProvidersSettingsRequest(request, {
      ...common(role),
      home: configPath,
      store: db,
      ...(workspaceId === undefined ? {} : { workspaceId, userId }),
      ...(userId === undefined ? {} : { trustedOrigin: new URL(base).origin }),
      now: () => clock,
      ...(pluginCatalogue ? { pluginCatalogue } : {}),
    }))!;
  const keys = async (request: Request, role = "admin", pluginCatalogue?: VmPluginCatalogue) =>
    (await handleRunnerVmKeysSettingsRequest(request, {
      ...common(role),
      store: db,
      pluginCatalogue,
    }))!;
  return {
    db,
    configPath,
    exe,
    audits,
    providers,
    keys,
    vmChecks,
    tick: (ms: number) => (clock += ms),
  };
}

const send = (method: string, path: string, body: unknown, withCsrf = true) =>
  new Request(`${base}${path}`, {
    method,
    headers: withCsrf ? headers : { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("the Tailscale entry says which kind of key is saved and whether Paws can check it", async () => {
  const { providers, keys } = await instance();
  const tailscale = async () =>
    (
      (await (await providers(new Request(`${base}/vm-providers`))).json()) as Record<
        string,
        unknown
      >
    ).tailscale;
  await keys(send("PUT", "/runner-vm-keys", { tailscale: "tskey-auth-kAbCdEf1CNTRL-0123" }));
  expect(await tailscale()).toEqual({ set: true, kind: "auth-key", check: null });
  await keys(send("PUT", "/runner-vm-keys", { tailscale: "tskey-client-kAbC1CNTRL-s3cr3t" }));
  expect(await tailscale()).toEqual({
    set: true,
    kind: "oauth-client",
    canCheck: true,
    check: null,
  });
});

test("GET lists each provider, PUT turns boat off and on, and tailscale can't be turned off", async () => {
  const legacy = "[vm_sizes.boat]\ncpu = 8\nmemory_gb = 16\n";
  const { db, configPath, audits, providers } = await instance(legacy);
  const empty = { set: false, off: false, check: null };
  expect(await (await providers(new Request(`${base}/vm-providers`))).json()).toEqual({
    "exe-dev": empty,
    boat: empty,
    tailscale: { set: false, check: null },
    plugins: [],
    nextCheckAt: 5_000_000,
  });
  expect(
    (await providers(send("PUT", "/vm-providers", { provider: "boat", off: true }))).status,
  ).toBe(200);
  const listed = (await (await providers(new Request(`${base}/vm-providers`))).json()) as Record<
    string,
    { off?: boolean }
  >;
  expect(listed.boat?.off).toBe(true);
  expect(listed["exe-dev"]?.off).toBe(false);
  expect(loadSettings(configPath).vmSizes?.offProviders).toEqual(["boat"]);
  const tailscale = await providers(
    send("PUT", "/vm-providers", { provider: "tailscale", off: true }),
  );
  expect(tailscale.status).toBe(400);
  await providers(send("PUT", "/vm-providers", { provider: "boat", off: false }));
  expect(loadSettings(configPath).vmSizes?.offProviders).toBeUndefined();
  expect(await savedSettingsText(db)).toBe(legacy);
  expect(audits).toEqual(["Turned boat off", "Turned boat on"]);
});

test("a non-admin gets 403, and PUT or POST without a CSRF token gets 403", async () => {
  const { providers } = await instance();
  expect((await providers(new Request(`${base}/vm-providers`), "member")).status).toBe(403);
  const off = { provider: "boat", off: true };
  expect((await providers(send("PUT", "/vm-providers", off), "member")).status).toBe(403);
  expect((await providers(send("PUT", "/vm-providers", off, false))).status).toBe(403);
  const check = { key: "exe-dev" };
  expect((await providers(send("POST", "/vm-providers/check", check, false))).status).toBe(403);
});

test("two checks within 30 s call the provider once, and a later one calls it again", async () => {
  const { exe, audits, providers, keys, tick } = await instance();
  await keys(send("PUT", "/runner-vm-keys", { exeDev: "exe-token-1" }));
  tick(60_000);
  const check = () => providers(send("POST", "/vm-providers/check", { key: "exe-dev" }));
  const first = (await (await check()).json()) as Record<string, unknown>;
  expect(first["exe-dev"]).toMatchObject({ set: true, check: { state: "working" } });
  expect(exe.calls).toHaveLength(2);
  tick(29_000);
  await check();
  expect(exe.calls).toHaveLength(2);
  tick(1_000);
  await check();
  expect(exe.calls).toHaveLength(3);
  expect(audits.filter((line) => line.startsWith("Checked"))).toEqual([
    "Checked the exe-dev key",
    "Checked the exe-dev key",
  ]);
});

test("overlapping checks of one key call the provider once", async () => {
  const { exe, providers, keys, tick } = await instance();
  await keys(send("PUT", "/runner-vm-keys", { exeDev: "exe-token-1" }));
  tick(60_000);
  const check = () => providers(send("POST", "/vm-providers/check", { key: "exe-dev" }));
  const answers = await Promise.all([check(), check(), check()]);
  expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
  expect(exe.calls).toHaveLength(2);
});

test("overlapping toggles of different providers both stay saved", async () => {
  const { configPath, providers } = await instance();
  await Promise.all([
    providers(send("PUT", "/vm-providers", { provider: "boat", off: true })),
    providers(send("PUT", "/vm-providers", { provider: "exe-dev", off: true })),
  ]);
  expect(loadSettings(configPath).vmSizes?.offProviders?.toSorted()).toEqual(["boat", "exe-dev"]);
});

test("saving a key returns its check result beside the set flags", async () => {
  const { exe, keys } = await instance();
  const saved = await (
    await keys(send("PUT", "/runner-vm-keys", { exeDev: "exe-token-1" }))
  ).json();
  expect(saved).toMatchObject({
    exeDev: true,
    tailscale: false,
    check: { name: "exe-dev", state: "working", message: "exe.dev accepted the key." },
  });
  expect(exe.calls).toHaveLength(1);
});

test("catalogue only exposes registered plugins and handles operator-managed status", async () => {
  const { providers, keys } = await instance();
  await keys(send("PUT", "/runner-vm-keys", { exeDev: "exe-token-1" }));
  const response = await providers(new Request(`${base}/vm-providers`), "admin", undefined, () => [
    {
      id: "exe-dev",
      label: "exe.dev",
      credential: { key: "exeDev", label: "exe.dev API token", help: "Connect your account." },
      canPlace: true,
      canCreateMemberVm: true,
    },
    {
      id: "hetzner",
      label: "Hetzner Cloud",
      canPlace: false,
      operatorStatus: { set: true, off: true },
    },
  ]);
  const body = await response.json();
  expect(body).toMatchObject({
    plugins: [
      { id: "exe-dev", status: { set: true, off: false } },
      { id: "hetzner", canPlace: false, status: { set: true, off: true, check: null } },
    ],
  });
  expect(JSON.stringify(body)).not.toContain("exe-token-1");
  expect(JSON.stringify(body)).not.toContain("operatorStatus");
});

test("a declared credential can be saved, replaced and cleared after uninstall", async () => {
  const { keys, providers, configPath } = await instance();
  const catalogue = () => [
    {
      id: "fixture",
      label: "Fixture",
      canPlace: false,
      credential: { key: "fixture", label: "Fixture key", help: "" },
    },
  ];
  for (const value of ["original", "replacement"]) {
    expect(
      (await keys(send("PUT", "/runner-vm-keys", { fixture: value }), "admin", catalogue)).status,
    ).toBe(200);
    expect(readVmProviderToken(configPath, "fixture")).toBe(value);
  }
  const view = async (c: VmPluginCatalogue) =>
    (await providers(new Request(base + "/vm-providers"), "admin", undefined, c)).json();
  expect(await view(catalogue)).toMatchObject({
    plugins: [{ id: "fixture", status: { set: true, off: false } }],
  });
  expect(await view(() => [])).toMatchObject({
    plugins: [{ id: "fixture", installed: false, status: { set: true } }],
  });
  expect((await keys(send("DELETE", "/runner-vm-keys?key=fixture", {}))).status).toBe(200);
  expect(readVmProviderToken(configPath, "fixture")).toBeNull();
  expect(await view(() => [])).toMatchObject({ plugins: [] });
});

test("the Hetzner token stays while its plugin is there or a server may exist", async () => {
  const { db, keys, providers, configPath } = await instance();
  await saveVmProviderToken(configPath, "hetzner", "hetzner-token-1");
  const { queue, workspace, userId } = await workspaceWithRunners(db);
  await queue("PAS-1");
  const vmId = await db.transaction((q) =>
    recordIssueVmSteps(q, {
      ...{ workspaceId: workspace.id, memberUserId: userId, itemId: "PAS-1" },
      ...{ provider: "hetzner", now: NOW },
    }),
  );
  const running = () => [{ id: "hetzner", label: "Hetzner Cloud", canPlace: false }];
  const clear = (catalogue: VmPluginCatalogue) =>
    keys(send("DELETE", "/runner-vm-keys?key=hetzner", {}), "admin", catalogue);
  const offered = async () => {
    const request = new Request(base + "/vm-providers");
    const response = await providers(request, "admin", undefined, () => []);
    const body = (await response.json()) as { plugins: { credential?: { key: string } }[] };
    return body.plugins.map(({ credential }) => credential?.key);
  };
  expect((await clear(() => [])).status).toBe(400);
  expect(await offered()).toEqual([undefined]);
  await seed(db, (q) => q.orm.update(q.t.issueVm).set({ state: "deleted", deletedAt: NOW }));
  await seed(db, (q) =>
    q.orm.insert(q.t.hetznerAllocation).values({
      ...{ vmId, generation: 1, installationId: "paws-1", serverType: "cpx22" },
      ...{ location: "hel1", hourlyUsdMicros: 42_000, startedAt: NOW },
    }),
  );
  expect((await clear(() => [])).status).toBe(400);
  await seed(db, (q) => q.orm.delete(q.t.hetznerAllocation));
  await db.transaction(insertHetznerPackageSteps);
  expect((await clear(() => [])).status).toBe(400);
  expect(await offered()).toEqual([undefined]);
  await seed(db, (q) => q.orm.delete(q.t.pluginPackage));
  expect((await clear(running)).status).toBe(400);
  expect(readVmProviderToken(configPath, "hetzner")).toBe("hetzner-token-1");
  expect(await offered()).toEqual(["hetzner"]);
  expect((await clear(() => [])).status).toBe(200);
  expect(readVmProviderToken(configPath, "hetzner")).toBeNull();
});

test("an installed VM check runs after save, on schedule and on demand without exposing the key", async () => {
  const { plugin } = fakeVmProvider();
  const calls: string[] = [];
  const checkKey = async (key: string, signal: AbortSignal) => {
    calls.push(signal.aborted ? "aborted" : key);
    if (calls.length === 3) throw new Error(key);
    return {
      state: calls.length === 1 ? ("working" as const) : ("rejected" as const),
      message: key,
    };
  };
  const { keys, providers, vmChecks, tick } = await instance("", [{ ...plugin, checkKey }]);
  const catalogue = () => [
    {
      id: "fake",
      label: "Fake",
      canPlace: false,
      credential: { key: "fake", label: "Fake key", help: "" },
    },
  ];
  const view = (request: Request) => providers(request, "admin", undefined, catalogue);
  await vmChecks.runVmProviderChecks();
  expect(calls).toEqual([]);
  const response = await keys(
    send("PUT", "/runner-vm-keys", { fake: "synthetic" }),
    "admin",
    catalogue,
  );
  expect(await response.json()).toMatchObject({ check: { state: "working" } });
  tick(1000);
  await vmChecks.runVmProviderChecks();
  const status = await (await view(new Request(base + "/vm-providers"))).json();
  expect(status).toMatchObject({
    plugins: [
      {
        id: "fake",
        canCheck: true,
        status: { check: { state: "rejected", lastWorkingAt: 1_000_000 } },
      },
    ],
  });
  expect(JSON.stringify(status)).not.toContain("synthetic");
  tick(31_000);
  const check = await (await view(send("POST", "/vm-providers/check", { key: "fake" }))).json();
  expect(check).toMatchObject({ plugins: [{ status: { check: { state: "unreachable" } } }] });
  expect(JSON.stringify(check)).not.toContain("synthetic");
  expect(calls).toEqual(["synthetic", "synthetic", "synthetic"]);
  expect((await view(send("POST", "/vm-providers/check", { key: "unknown" }))).status).toBe(400);
  await keys(send("DELETE", "/runner-vm-keys?key=fake", {}), "admin", catalogue);
  expect(await (await view(new Request(base + "/vm-providers"))).json()).toMatchObject({
    plugins: [{ status: { set: false, check: null } }],
  });
});
