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
  vmProviderTokenStatus,
} from "../src/config";
import { removeSecret, writeSecretFile } from "../src/credentials";

describe("[vm_sizes]", () => {
  test("provider settings round-trip while legacy sizes are ignored", () => {
    expect(parseConfigToml("").vmSizes).toBeUndefined();
    expect(memberVmSection({ offProviders: [] })).toBeUndefined();
    const text =
      '[vm_sizes]\nprovider = "boat"\noff_providers = ["instabox"]\n\n[vm_sizes.exe-dev]\ncpu = 8 # vCPUs\nmemory_gb = 16\ndisk_gb = 100\nimage = "ubuntu:24.04"\npool = "build-eu_2"\n\n[vm_sizes.boat]\ncpu = 4\nmemory_gb = 8\n\n[vm_sizes.instabox]\ncpu = 2\nmemory_gb = 4\n';
    const settings = parseConfigToml(text).vmSizes;
    expect(settings).toEqual({
      provider: "boat",
      offProviders: ["instabox"],
    });
    expect(configFromSections({ vm_sizes: memberVmSection(settings) }).vmSizes).toEqual(settings);
  });

  test("invalid values are refused with their key", () => {
    expect(() => parseConfigToml('[vm_sizes]\nprovider = "aws"\n')).toThrow(
      "vm_sizes.provider must be exe-dev, boat or instabox",
    );
    expect(() => parseConfigToml("[vm_sizes.aws]\ncpu = 2\n")).toThrow("unknown section");
  });

  test("Create VM is offered only once the configured provider's key is saved", async () => {
    const home = mkdtempSync(join(tmpdir(), "paws-vm-keys-"));
    try {
      ensureLayout(pawsPaths(home));
      writeSecretFile(join(pawsPaths(home).secretsDir, "exe-dev-token"), "exe1.token");
      expect(memberVmKeyReadable(home, undefined)).toBe(true);
      expect(memberVmKeyReadable(home, { provider: "boat" })).toBe(false);
      expect(vmProviderTokenStatus(home, "boat")).toBe("absent");
      writeSecretFile(boatTokenPath(home), "boat-key\n");
      expect(memberVmKeyReadable(home, { provider: "boat" })).toBe(true);
      expect(memberVmKeyReadable(home, { provider: "instabox" })).toBe(false);
      await removeSecret(boatTokenPath(home));
      expect(memberVmKeyReadable(home, { provider: "boat" })).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
