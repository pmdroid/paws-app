import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPluginPackage } from "../src/plugin-packages/load";
import { parsePluginManifest, readPluginPackage } from "../src/plugin-packages/manifest";
import { vmWordsOf } from "../src/plugin-packages/shown";
import type { VmProviderPlugin, VmWords } from "../src/plugins";
import { packagedPlugin } from "./packaged-plugin";

const ROOT = join(import.meta.dir, "..");
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/* Invariant: The plugin's own code, and the part of Paws that drives its VMs. */
const DRIVERS = {
  boat: "src/issue-vm/prepared-vms.ts",
  "exe-dev": "src/issue-vm/remote-vms.ts",
  hetzner: "src/issue-vm/first-boot.ts",
};
const reported = (name: keyof typeof DRIVERS) => {
  const code = [`packages/plugin-${name}/src/plugin.ts`, DRIVERS[name]]
    .map((path) => readFileSync(join(ROOT, path), "utf8"))
    .join("\n");
  const all = (pattern: RegExp) => new Set([...code.matchAll(pattern)].map(([, found]) => found!));
  const stages = all(/report\(\{\s*stage: "([a-z_]+)"/g);
  stages.delete("failed");
  /* Why: The lifecycle itself reports a VM that took too long. */
  return { stages, failures: new Set([...all(/code: "([a-z_]+)" \}\)/g), "timed_out"]) };
};
const packed = async (name: string) => {
  await packagedPlugin(name);
  return readPluginPackage(join(ROOT, `packages/plugin-${name}/dist`));
};
const bytes = (manifest: unknown) => new TextEncoder().encode(JSON.stringify(manifest));

test.each(["boat", "exe-dev", "hetzner"] as const)(
  "the %s plugin has words for every stage and failure that is reported of its VMs",
  async (name) => {
    const { manifest } = await packed(name);
    const { stages = {}, failures = {} } = manifest.words!;
    const used = reported(name);
    expect(used.stages.size).toBeGreaterThan(4);
    expect(Object.keys(stages).toSorted()).toEqual([...used.stages].toSorted());
    expect(Object.keys(failures).toSorted()).toEqual([...used.failures].toSorted());
    /* Security: An admin sees every line before the install. */
    const shown = vmWordsOf(manifest)!;
    expect(shown.stages).toEqual(Object.values(stages));
    expect(shown.failures.map(({ line }) => line)).toEqual(
      Object.values(failures).map(({ line }) => line),
    );
  },
);

test("a manifest with an unknown stage, a long line or words of another kind is refused", async () => {
  const { manifest } = await packed("boat");
  const parse = (change: object) => () =>
    parsePluginManifest(bytes({ ...structuredClone(manifest), ...change }));
  const stages = (words: object) => parse({ words: { stages: words } });
  expect(parse({})().words).toEqual(manifest.words!);
  expect(parse({ words: undefined })().words).toBeUndefined();
  expect(stages({ ready: "The VM is ready" })).toThrow("is invalid: words.stages");
  expect(stages({ booting: "a".repeat(121) })).toThrow("is invalid: words.stages.booting");
  expect(stages({ booting: "See https://boat.dev" })).toThrow(
    'the line of the stage "booting" can only be plain text',
  );
  expect(parse({ words: { failures: { ready: { line: "Ready" } } } })).toThrow("words.failures");
  const other = { kind: "exporter", id: "sample", package: "@acme/sample", hosts: undefined };
  expect(parse({ ...other, settings: undefined })).toThrow(
    "Only a VM provider can word the stages of a VM.",
  );
});

test("Paws refuses a plugin whose code says other words than an admin saw", async () => {
  const { manifest, code } = await packed("boat");
  const folder = mkdtempSync(join(tmpdir(), "paws-vm-words-"));
  folders.push(folder);
  const load = (words: VmWords | undefined) =>
    loadPluginPackage({ manifest: { ...manifest, words } as typeof manifest, code }, folder);
  const loaded = (await load(manifest.words as VmWords)) as VmProviderPlugin;
  expect(loaded.words).toEqual(manifest.words as VmWords);
  for (const words of [undefined, { stages: { allocating: "Boat makes something else" } }])
    await expect(load(words)).rejects.toThrow("code and its manifest differ in: words");
});
