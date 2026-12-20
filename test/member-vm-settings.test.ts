import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { useSettingsStore } from "../src/config";
import { savedSettingsText, sectionSettings, seedSettings } from "./saved-settings";
import { handleMemberVmSettingsRequest, type MemberVmSettingsOptions } from "../src/settings";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const SEEDED =
  '[vm_sizes]\nprovider = "boat"\noff_providers = ["instabox"]\n\n[vm_sizes.boat]\ncpu = 8\nmemory_gb = 16\n';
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
  const options: MemberVmSettingsOptions = { home: configPath };
  const read = async () => (await handleMemberVmSettingsRequest(new Request(url), options))!.json();
  return { db, options, read };
}

test("GET lists the providers turned off, without the retired provider or legacy sizing", async () => {
  const { read } = await instance();
  expect(await read()).toEqual({ offProviders: ["instabox"] });
});

test("PUT is refused and leaves the stored section as it was", async () => {
  const { db, options } = await instance();
  const before = await savedSettingsText(db);
  for (const method of ["PUT", "POST"]) {
    const request = new Request(url, {
      method,
      headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
      body: JSON.stringify({ offProviders: ["instabox", "boat"] }),
    });
    expect((await handleMemberVmSettingsRequest(request, options))!.status).toBe(405);
  }
  expect(await savedSettingsText(db)).toBe(before);
});
