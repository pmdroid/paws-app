import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  boatTokenPath,
  configFromSections,
  ensureLayout,
  memberVmKeyReadable,
  parseConfigToml,
  pawsPaths,
  memberVmSection,
  readMemberVmSizes,
  SETTINGS_CONVERSION,
  vmProviderTokenStatus,
} from "../src/config";
import { removeSecret, writeSecretFile } from "../src/credentials";
import { startPaws } from "../src/index";

test.each([
  {
    env: { PAWS_MEMBER_VM_BOAT_CPU: "4", PAWS_MEMBER_VM_BOAT_MEMORY_GB: "16" },
    variable: "PAWS_MEMBER_VM_BOAT_CPU",
  },
  { env: { PAWS_MEMBER_VM_BOAT_CPU: "4" }, variable: "PAWS_MEMBER_VM_BOAT_CPU" },
])("startup rejects an invalid size and names $variable", async ({ env, variable }) => {
  await expect(startPaws(env)).rejects.toThrow(variable);
});

test.each(["", "0", "-1", "3.5", "1e2", "9007199254740993"])(
  "member VM counts reject '%s'",
  (value) => {
    expect(() => readMemberVmSizes({ PAWS_MEMBER_VM_EXE_DEV_DISK_GB: value })).toThrow(
      "PAWS_MEMBER_VM_EXE_DEV_DISK_GB",
    );
  },
);

test("boat accepts its four size pairs", () => {
  for (const cpu of [2, 4, 8, 16]) {
    expect(
      readMemberVmSizes({
        PAWS_MEMBER_VM_BOAT_CPU: String(cpu),
        PAWS_MEMBER_VM_BOAT_MEMORY_GB: String(cpu * 2),
      }),
    ).toEqual({ boat: { cpu, memoryGb: cpu * 2 } });
  }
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

  test("invalid values are refused with their key", () => {
    expect(() => parseConfigToml('[vm_sizes]\nprovider = "aws"\n')).toThrow(
      "vm_sizes.provider must be exe-dev or boat",
    );
    expect(() => parseConfigToml("[vm_sizes.aws]\ncpu = 2\n")).toThrow("unknown section");
  });

  test("Create VM is offered once any provider's key is saved", async () => {
    const home = mkdtempSync(join(tmpdir(), "paws-vm-keys-"));
    try {
      ensureLayout(pawsPaths(home));
      expect(memberVmKeyReadable(home)).toBe(false);
      expect(vmProviderTokenStatus(home, "boat")).toBe("absent");
      writeSecretFile(boatTokenPath(home), "boat-key\n");
      expect(memberVmKeyReadable(home)).toBe(true);
      await removeSecret(boatTokenPath(home));
      expect(memberVmKeyReadable(home)).toBe(false);
      writeSecretFile(join(pawsPaths(home).secretsDir, "exe-dev-token"), "exe1.token");
      expect(memberVmKeyReadable(home)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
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
  // The retired provider choice goes too, so only the other provider stays off.
  expect(upgraded).toEqual({ vm_sizes: { off_providers: ["exe-dev"] } });
  expect(configFromSections(upgraded).vmSizes).toEqual({ offProviders: ["exe-dev"] });
});
