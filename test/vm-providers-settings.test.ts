import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { rmSync } from "node:fs";
import { readVmProviderToken, loadSettings, useSettingsStore } from "../src/config";
import {
  issueVmSpendSettingsSteps,
  saveIssueVmSpendSettingsSteps,
  putWorkspaceUser,
  syncWorkspaceMember,
} from "../src/db";
import { savedSettingsText, sectionSettings, seedSettings } from "./saved-settings";
import { createFakeExeDev } from "../src/provisioning";
import {
  vmProviderSettings,
  handleRunnerVmKeysSettingsRequest,
  handleVmProvidersSettingsRequest,
  type VmProviderCheckService,
  type VmPluginCatalogue,
} from "../src/settings";
import { fakeVmProvider } from "./fake-vm-provider";
import { createVmProviderChecks, vmPluginKeyChecks } from "../src/vm-provider-checks";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { workspaceWithRunners } from "./runner-slot-fixture";
import { tempStore } from "./pglite";
import {
  createExeDevVmPlugin,
  boatVmSettings,
  exeDevVmSettings,
  hetznerVmSettings,
} from "../src/plugins";
import {
  verifyVmWorkspaceAdmin,
  VmConfigurationRefused,
} from "../src/settings/vm-plugin-configuration";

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

test("plugin settings validate declared fields and let any admin of the workspace edit them", async () => {
  const { db, providers, audits } = await instance();
  await seed(db, (q) =>
    q.orm.insert(q.t.workspace).values({
      id: "allowed",
      linearOrganizationId: "org",
      name: "Test",
      createdAt: 0,
    }),
  );
  for (const [id, role] of [
    ["u1", "admin"],
    ["u2", "admin"],
    ["u3", "member"],
  ] as const) {
    await putWorkspaceUser(db, {
      id,
      linearUserId: `linear-${id}`,
      name: id,
      email: `${id}@example.test`,
    });
    await syncWorkspaceMember(db, {
      workspaceId: "allowed",
      userId: id,
      role,
      active: true,
      teamIds: [],
      now: 1,
    });
  }
  const admin = verifyVmWorkspaceAdmin(db);
  const writes: unknown[] = [];
  const catalogue: VmPluginCatalogue = () =>
    (
      [
        ["exe-dev", exeDevVmSettings],
        ["boat", boatVmSettings],
        ["hetzner", hetznerVmSettings],
      ] as const
    ).map(([id, description]) => ({
      id,
      label: id,
      canPlace: false,
      configuration: {
        description,
        canEdit: admin,
        values: async () => ({ apiToken: "secret-must-not-leak", snapshot: "fixture" }),
        save: async (actor, patch) => {
          if (patch.serverType === "cpx99")
            throw new VmConfigurationRefused("Hetzner has no server type cpx99.");
          writes.push({ actor, patch });
        },
      },
    }));
  const request = (
    provider: string,
    configuration: unknown,
    userId: string,
    origin = new URL(base).origin,
  ) =>
    providers(
      new Request(base + "/vm-providers", {
        method: "PUT",
        headers: { ...headers, origin },
        body: JSON.stringify({ provider, configuration }),
      }),
      "admin",
      "allowed",
      catalogue,
      userId,
    );

  expect((await request("hetzner", { apiToken: "test-key" }, "u3")).status).toBe(403);
  expect((await request("boat", { snapshot: "bsh_1" }, "u3")).status).toBe(403);
  expect(
    (await request("hetzner", { apiToken: "test-key" }, "u1", "https://untrusted.test")).status,
  ).toBe(403);
  expect((await request("hetzner", { apiToken: "test key" }, "u1")).status).toBe(400);
  expect((await request("hetzner", { placement: "true" }, "u1")).status).toBe(400);
  expect((await request("hetzner", { hourly: "0.04" }, "u1")).status).toBe(400);
  expect((await request("hetzner", { serverHourlyUsd: "four cents" }, "u1")).status).toBe(400);
  const refused = await request("hetzner", { serverType: "cpx99" }, "u1");
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({ error: "Hetzner has no server type cpx99." });
  expect((await request("boat", { snapshot: "bad snapshot" }, "u2")).status).toBe(400);
  expect((await request("exe-dev", { exeDevImage: "true" }, "u1")).status).toBe(400);
  expect(writes).toEqual([]);

  expect((await request("boat", { snapshot: " bsh_1 " }, "u2")).status).toBe(200);
  expect((await request("exe-dev", { exeDevImage: true }, "u1")).status).toBe(200);
  const authorized = await request("hetzner", { apiToken: "test-key" }, "u2");
  expect(authorized.status).toBe(200);
  const result = await authorized.json();
  expect(result).toMatchObject({
    plugins: [
      { id: "exe-dev", configuration: { canEdit: true } },
      { id: "boat", configuration: { canEdit: true, values: { snapshot: "fixture" } } },
      { id: "hetzner", configuration: { canEdit: true, values: { apiToken: null } } },
    ],
  });
  expect(writes).toEqual([
    { actor: { workspaceId: "allowed", userId: "u2" }, patch: { snapshot: "bsh_1" } },
    { actor: { workspaceId: "allowed", userId: "u1" }, patch: { exeDevImage: true } },
    { actor: { workspaceId: "allowed", userId: "u2" }, patch: { apiToken: "test-key" } },
  ]);
  expect(JSON.stringify(result)).not.toContain("secret-must-not-leak");
  expect(JSON.stringify(audits)).not.toContain("test-key");
  await db.run((q) =>
    saveIssueVmSpendSettingsSteps(q, {
      workspaceId: "allowed",
      changes: { snapshots: { fixture: "bsh_1", boat: "keep" } },
      defaultLimitUsd: 31,
      updatedBy: "u1",
      now: 5,
    }),
  );
  const view = await providers(
    new Request(base + "/vm-providers"),
    "admin",
    "allowed",
    catalogue,
    "u1",
  );
  expect(await view.json()).toMatchObject({
    plugins: expect.arrayContaining([
      expect.objectContaining({
        id: "fixture",
        installed: false,
        configuration: expect.objectContaining({ values: { snapshot: "bsh_1" } }),
      }),
    ]),
  });
  expect((await request("fixture", { snapshot: "replace" }, "u1")).status).toBe(404);
  expect((await request("fixture", { snapshot: null }, "u3")).status).not.toBe(200);
  expect((await request("fixture", { snapshot: null }, "u1")).status).toBe(200);
  expect(await db.run((q) => issueVmSpendSettingsSteps(q, "allowed"))).toEqual({
    monthlyLimitUsd: 31,
    snapshots: { boat: "keep" },
  });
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

test("a VM form rechecks the current admin and audits the provider without saved values", async () => {
  const { db, providers, configPath, audits } = await instance();
  const { workspace, userId } = await workspaceWithRunners(db);
  const { settings } = fakeVmProvider();
  const configuration = vmProviderSettings(db, configPath, "fake", settings, 50);
  const catalogue = () => [{ id: "fake", label: "Fake", canPlace: false, configuration }];
  const save = (values: unknown) =>
    providers(
      new Request(base + "/vm-providers", {
        method: "PUT",
        headers: { ...headers, origin: new URL(base).origin },
        body: JSON.stringify({ provider: "fake", configuration: values }),
      }),
      "admin",
      workspace.id,
      catalogue,
      userId,
    );
  expect((await save({ test: "true" })).status).toBe(400);
  expect((await save({ test: true, extra: true })).status).toBe(400);
  const result = await save({ test: true });
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    plugins: [{ id: "fake", configuration: { values: { test: true } } }],
  });
  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workspaceMember)
        .set({ role: "member" })
        .where(eq(q.t.workspaceMember.userId, userId)),
    ),
  );
  expect((await save({ test: false })).status).toBe(403);
  expect(audits).toEqual(["Updated configuration for fake"]);
});
