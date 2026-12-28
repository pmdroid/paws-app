import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { loadSettings, pawsPaths, readVmProviderToken, useSettingsStore } from "../src/config";
import { useDatabaseSecrets } from "../src/credentials";
import { savedSettingsText, sectionSettings, seedSettings } from "./saved-settings";
import { createFakeExeDev } from "./fake-exe-dev";
import {
  handleVmProvidersSettingsRequest,
  type PluginAdministration,
  type VmPluginCatalogue,
} from "../src/settings";
import { fakeVmProvider } from "./fake-vm-provider";
import {
  createVmProviderChecks,
  vmPluginKeyChecks,
  vmPluginPageChecks,
} from "../src/vm-provider-checks";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { pluginPage } from "./plugin-page";
import { workspaceWithRunners } from "./runner-slot-fixture";
import { createExeDevVmPlugin } from "../packages/plugin-exe-dev/src/plugin";

const base = "http://127.0.0.1:8787/api/settings";
const headers = { "content-type": "application/json", "x-paws-csrf": "csrf" };
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const BOTH: VmPluginCatalogue = () => [
  { id: "exe-dev", label: "exe.dev", canPlace: true },
  { id: "boat", label: "Boat", canPlace: true },
];

async function instance(saved = "", installed: Parameters<typeof vmPluginKeyChecks>[2] = []) {
  const { db, close } = await tempStore();
  const home = tempHome();
  if (saved) await seedSettings(db, saved);
  const settings = await useSettingsStore(home, sectionSettings(db));
  const secrets = await useDatabaseSecrets(db, pawsPaths(home).secretsDir);
  cleanups.push(
    close,
    () => secrets.close(),
    () => {
      settings.release();
      rmSync(home, { recursive: true, force: true });
    },
  );
  const exe = createFakeExeDev();
  const exeDev = createExeDevVmPlugin(exe, () => false);
  let clock = 1_000_000;
  const vmChecks = createVmProviderChecks({
    db,
    home,
    checks: vmPluginKeyChecks(home, [exeDev], installed),
    now: () => clock,
  });
  const audits: string[] = [];
  const providers = async (
    request: Request,
    { role = "admin", catalogue = BOTH }: { role?: string; catalogue?: VmPluginCatalogue } = {},
  ) =>
    (await handleVmProvidersSettingsRequest(request, {
      home,
      store: db,
      csrfToken: "csrf",
      role,
      audit: async (_action: string, subject: string) => {
        audits.push(subject);
      },
      now: () => clock,
      pluginCatalogue: catalogue,
    }))!;
  const { workspace } = await workspaceWithRunners(db);
  const page = (vms: NonNullable<PluginAdministration["vms"]> = [exeDev]) =>
    pluginPage(db, home, workspace.id, () => ({
      vms,
      checks: new Map(vmPluginPageChecks(vmChecks)),
      vmKeyChanged: (provider) => vmChecks.runVmProviderCheck(provider),
    }));
  return {
    ...{ db, home, workspaceId: workspace.id, exe, audits, providers, page, vmChecks },
    tick: (ms: number) => (clock += ms),
  };
}

const send = (method: string, path: string, body: unknown, withCsrf = true) =>
  new Request(`${base}${path}`, {
    method,
    headers: withCsrf ? headers : { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const list = () => new Request(`${base}/vm-providers`);

test("GET lists each provider, PUT turns boat off and on, and tailscale can't be turned off", async () => {
  const legacy = "[vm_sizes.boat]\ncpu = 8\nmemory_gb = 16\n";
  const { db, home, audits, providers } = await instance(legacy);
  const status = { set: false, off: false, check: null };
  expect(await (await providers(list())).json()).toEqual({
    plugins: BOTH()!.map((plugin) => ({ ...plugin, status })),
  });
  const turn = (provider: string, off: boolean) =>
    providers(send("PUT", "/vm-providers", { provider, off }));
  expect(await (await turn("boat", true)).json()).toMatchObject({
    plugins: [
      { id: "exe-dev", status: { off: false } },
      { id: "boat", status: { off: true } },
    ],
  });
  expect(loadSettings(home).vmSizes?.offProviders).toEqual(["boat"]);
  expect((await turn("tailscale", true)).status).toBe(400);
  await turn("boat", false);
  expect(loadSettings(home).vmSizes?.offProviders).toBeUndefined();
  expect(await savedSettingsText(db)).toBe(legacy);
  expect(audits).toEqual(["Turned boat off", "Turned boat on"]);
});

test("a non-admin gets 403, and PUT without a CSRF token gets 403", async () => {
  const { providers } = await instance();
  expect((await providers(list(), { role: "member" })).status).toBe(403);
  const off = { provider: "boat", off: true };
  expect((await providers(send("PUT", "/vm-providers", off), { role: "member" })).status).toBe(403);
  expect((await providers(send("PUT", "/vm-providers", off, false))).status).toBe(403);
});

test("two checks within 30 s call the provider once, and a later one calls it again", async () => {
  const { exe, page, tick } = await instance();
  const { bind, send: press } = await page();
  await bind("vm-provider:exe-dev", "exe-token-1");
  expect(exe.calls).toHaveLength(1);
  tick(60_000);
  const check = async () => (await press("POST", { id: "vm-provider:exe-dev" })).json();
  expect(await check()).toMatchObject({ state: "working" });
  expect(exe.calls).toHaveLength(2);
  tick(29_000);
  await check();
  expect(exe.calls).toHaveLength(2);
  tick(1_000);
  await check();
  expect(exe.calls).toHaveLength(3);
});

test("overlapping checks of one key call the provider once", async () => {
  const { exe, page, tick } = await instance();
  const { bind, send: press } = await page();
  await bind("vm-provider:exe-dev", "exe-token-1");
  tick(60_000);
  const check = () => press("POST", { id: "vm-provider:exe-dev" });
  const answers = await Promise.all([check(), check(), check()]);
  expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
  expect(exe.calls).toHaveLength(2);
});

test("overlapping toggles of different providers both stay saved", async () => {
  const { home, providers } = await instance();
  await Promise.all([
    providers(send("PUT", "/vm-providers", { provider: "boat", off: true })),
    providers(send("PUT", "/vm-providers", { provider: "exe-dev", off: true })),
  ]);
  expect(loadSettings(home).vmSizes?.offProviders?.toSorted()).toEqual(["boat", "exe-dev"]);
});

test("the list shows no key, and a provider with its own on and off setting isn't switched here", async () => {
  const { providers, page } = await instance();
  await (await page()).bind("vm-provider:exe-dev", "exe-token-1");
  const catalogue: VmPluginCatalogue = () => [
    { id: "exe-dev", label: "exe.dev", canPlace: true },
    {
      id: "hetzner",
      label: "Hetzner Cloud",
      canPlace: false,
      operatorStatus: { set: true, off: true },
    },
  ];
  const body = await (await providers(list(), { catalogue })).json();
  expect(body).toMatchObject({
    plugins: [
      { id: "exe-dev", status: { set: true, off: false, check: { state: "working" } } },
      { id: "hetzner", managed: true, status: { set: true, off: true, check: null } },
    ],
  });
  expect(JSON.stringify(body)).not.toContain("exe-token-1");
  expect(JSON.stringify(body)).not.toContain("operatorStatus");
  const off = send("PUT", "/vm-providers", { provider: "hetzner", off: true });
  expect((await providers(off, { catalogue })).status).toBe(400);
});

test("a key is saved, replaced and removed on the provider's page, and stays without the plugin", async () => {
  const { page, providers, home } = await instance();
  const id = "vm-provider:fake";
  const { plugin } = fakeVmProvider();
  const { bind, entry } = await page([plugin]);
  expect((await entry(id)).bindings).toMatchObject([{ id: "token", version: 0 }]);
  expect((await bind(id, "two words")).status).toBe(400);
  for (const value of ["original", "replacement"]) {
    expect((await bind(id, value)).status).toBe(200);
    expect(readVmProviderToken(home, "fake")).toBe(value);
  }
  const view = async (catalogue: VmPluginCatalogue) =>
    (await providers(list(), { catalogue })).json();
  const running = () => [{ id: "fake", label: "Fake", canPlace: false }];
  expect(await view(running)).toMatchObject({
    plugins: [{ id: "fake", status: { set: true, off: false } }],
  });
  expect(await view(() => [])).toMatchObject({
    plugins: [{ id: "fake", installed: false, status: { set: true } }],
  });
  expect((await (await page([])).entry(id)) ?? null).toBeNull();
  const again = await page([plugin]);
  expect((await again.entry(id)).bindings).toMatchObject([{ id: "token", version: 2 }]);
  expect(readVmProviderToken(home, "fake")).toBe("replacement");
  expect((await again.bind(id)).status).toBe(200);
  expect(readVmProviderToken(home, "fake")).toBeNull();
  expect(await view(() => [])).toMatchObject({ plugins: [] });
});

test("a provider's buttons get its saved key like any other secret, and never show it", async () => {
  const { workspaceId, home, db } = await instance();
  const { plugin } = fakeVmProvider();
  const definition = {
    ...plugin.definition,
    settings: {
      ...plugin.definition.settings!,
      actions: [{ id: "count", label: "Count VMs", kind: "run" as const }],
    },
  };
  const seen: (string | undefined)[] = [];
  const { bind, send: press } = await pluginPage(db, home, workspaceId, () => ({
    vms: [{ definition }],
    actions: new Map([
      [
        "vm-provider:fake",
        {
          runAction: async (_action, { secrets }) => {
            seen.push(secrets.get("token"));
            return { kind: "message" as const, text: `Used ${secrets.get("token")}` };
          },
        },
      ],
    ]),
  }));
  await bind("vm-provider:fake", "button-secret");
  const pressed = await press(
    "POST",
    { pluginId: "vm-provider:fake", action: "count" },
    "/actions",
  );
  expect(await pressed.json()).toEqual({ result: { kind: "message", text: "Used [redacted]" } });
  expect(seen).toEqual(["button-secret"]);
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
  const { page, providers, vmChecks, tick } = await instance("", [{ ...plugin, checkKey }]);
  const { bind, send: press } = await page([plugin]);
  const catalogue = () => [{ id: "fake", label: "Fake", canPlace: false }];
  const view = async () => (await providers(list(), { catalogue })).json();
  await vmChecks.runVmProviderChecks();
  expect(calls).toEqual([]);
  await bind("vm-provider:fake", "synthetic");
  expect(await view()).toMatchObject({ plugins: [{ status: { check: { state: "working" } } }] });
  tick(1000);
  await vmChecks.runVmProviderChecks();
  const status = await view();
  expect(status).toMatchObject({
    plugins: [{ id: "fake", status: { check: { state: "rejected", lastWorkingAt: 1_000_000 } } }],
  });
  expect(JSON.stringify(status)).not.toContain("synthetic");
  tick(31_000);
  const check = await (await press("POST", { id: "vm-provider:fake" })).json();
  expect(check).toMatchObject({ state: "unreachable" });
  expect(JSON.stringify(check)).not.toContain("synthetic");
  expect(calls).toEqual(["synthetic", "synthetic", "synthetic"]);
  expect((await press("POST", { id: "vm-provider:unknown" })).status).toBe(400);
  await bind("vm-provider:fake");
  expect(await view()).toMatchObject({ plugins: [{ status: { set: false, check: null } }] });
});
