import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { useSettingsStore } from "../src/config";
import { savedSettingsText, sectionSettings, seedSettings } from "./saved-settings";
import { handleMemberVmSettingsRequest, type MemberVmSettingsOptions } from "../src/settings";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const SEEDED =
  '[vm_sizes]\nprovider = "boat"\noff_providers = ["exe-dev"]\n\n[vm_sizes.boat]\ncpu = 8\nmemory_gb = 16\n';
const url = "http://127.0.0.1:8787/api/settings/vm-sizes";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function instance() {
  const { db, close } = await tempStore();
  const home = tempHome();
  const configPath = home;
  await seedSettings(db, SEEDED);
  const settings = await useSettingsStore(configPath, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  const options = (role?: string): MemberVmSettingsOptions => ({
    home: configPath,
    csrfToken: "csrf",
    ...(role ? { role } : {}),
  });
  const read = async () =>
    (await handleMemberVmSettingsRequest(new Request(url), options()))!.json();
  const save = async (body: unknown, role = "admin") => {
    const response = (await handleMemberVmSettingsRequest(put(body), options(role)))!;
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { db, options, read, save };
}

function put(body: unknown): Request {
  return new Request(url, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
    body: JSON.stringify(body),
  });
}

test("GET lists the provider and switches without legacy sizing", async () => {
  const { read } = await instance();
  expect(await read()).toEqual({ provider: "boat", offProviders: ["exe-dev"] });
});

test("PUT ignores sizes and provider and preserves the stored section", async () => {
  const { db, save } = await instance();
  const before = await savedSettingsText(db);
  expect(await save({ sizes: { boat: { cpu: 2, memoryGb: 4 } }, provider: "exe-dev" })).toEqual({
    status: 200,
    body: { provider: "boat", offProviders: ["exe-dev"] },
  });
  expect((await save({ sizes: false, provider: "invalid" })).status).toBe(200);
  expect(await savedSettingsText(db)).toBe(before);
});

test("PUT still requires an admin and a CSRF token", async () => {
  const { options, save } = await instance();
  expect((await save({}, "member")).status).toBe(403);
  const request = new Request(url, { method: "PUT" });
  expect((await handleMemberVmSettingsRequest(request, options("admin")))!.status).toBe(403);
});

test("the compatibility PUT still turns providers off and on", async () => {
  const { db, save } = await instance();
  const before = await savedSettingsText(db);
  expect((await save({ offProviders: ["exe-dev", "boat"] })).body).toEqual({
    provider: "boat",
    offProviders: ["exe-dev", "boat"],
  });
  expect((await save({ offProviders: ["exe-dev"] })).status).toBe(200);
  expect(await savedSettingsText(db)).toBe(before);
});

test("retired providers cannot be selected through the switch API", async () => {
  const { save } = await instance();
  expect((await save({ offProviders: ["instabox"] })).status).toBe(400);
});
