import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configFromSections,
  parseConfigToml,
  memberVmSection,
  SETTINGS_CONVERSION,
  settingsSectionsOf,
} from "../src/config";
import { startPaws } from "../src/index";
import { setJournalSink } from "../src/journal";

test("retired member VM size variables no longer stop Paws from starting", async () => {
  const home = mkdtempSync(join(tmpdir(), "paws-vm-sizes-"));
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const paws = await startPaws({
      PAWS_HOME: home,
      PAWS_PORT: "0",
      PAWS_MEMBER_VM_BOAT_CPU: "4",
      PAWS_MEMBER_VM_EXE_DEV_DISK_GB: "x",
    });
    await paws.stop();
  } finally {
    restore();
    rmSync(home, { recursive: true, force: true });
  }
  expect(lines.filter((line) => line.includes("member_vm_settings_ignored"))).toEqual([
    expect.stringContaining("variables=PAWS_MEMBER_VM_BOAT_CPU,PAWS_MEMBER_VM_EXE_DEV_DISK_GB"),
  ]);
});

describe("[vm_sizes]", () => {
  test("off_providers round-trips, a stored provider loads but isn't written back, and legacy sizes are ignored", () => {
    expect(parseConfigToml("").vmSizes).toBeUndefined();
    expect(memberVmSection({ offProviders: [] })).toBeUndefined();
    const text =
      '[vm_sizes]\nprovider = "boat"\noff_providers = ["exe-dev"]\n\n[vm_sizes.exe-dev]\ncpu = 8 # vCPUs\nmemory_gb = 16\ndisk_gb = 100\nimage = "ubuntu:24.04"\npool = "build-eu_2"\n\n[vm_sizes.boat]\ncpu = 4\nmemory_gb = 8\n';
    const settings = parseConfigToml(text).vmSizes;
    expect(settings).toEqual({
      provider: "boat",
      offProviders: ["exe-dev"],
    });
    expect(configFromSections({ vm_sizes: memberVmSection(settings) }).vmSizes).toEqual({
      offProviders: ["exe-dev"],
    });
  });

  test("a settings file with sizes from before the providers' catalogues still loads", () => {
    const sizes = { cpu: 4, memory_gb: 8 };
    const sections = settingsSectionsOf(
      '[vm_sizes]\noff_providers = ["boat"]\n\n[vm_sizes.boat]\ncpu = 4\nmemory_gb = 8\n\n[vm_sizes.exe-dev]\ncpu = 4\nmemory_gb = 8\n',
    );
    expect(sections).toEqual({
      vm_sizes: { off_providers: ["boat"], boat: sizes, "exe-dev": sizes },
    });
    expect(configFromSections(sections).vmSizes).toEqual({ offProviders: ["boat"] });
  });

  test("invalid values are refused with their key", () => {
    expect(() => parseConfigToml('[vm_sizes]\nprovider = "aws"\n')).toThrow(
      "vm_sizes.provider must be exe-dev or boat",
    );
    expect(() => parseConfigToml("[vm_sizes.aws]\ncpu = 2\n")).toThrow("unknown section");
  });
});

test("retired VM providers are not a saved provider choice", () => {
  expect(() => configFromSections({ vm_sizes: { provider: "instabox" } })).toThrow(
    "vm_sizes.provider must be exe-dev or boat",
  );
});

test("a retired VM provider saved as off is dropped when stored settings are upgraded", () => {
  const upgraded = SETTINGS_CONVERSION.upgrade({
    vm_sizes: { provider: "boat", off_providers: ["exe-dev", "instabox"] },
  });
  expect(upgraded).toEqual({ vm_sizes: { off_providers: ["exe-dev"] } });
  expect(configFromSections(upgraded).vmSizes).toEqual({ offProviders: ["exe-dev"] });
});
