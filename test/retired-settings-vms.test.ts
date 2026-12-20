import { expect, test } from "bun:test";
import { configFromSections, SETTINGS_CONVERSION } from "../src/config";

const upgrade = SETTINGS_CONVERSION.upgrade;

test("startup drops the retired vm_sizes.provider and keeps the rest of the section", () => {
  const sections = {
    vm_sizes: { provider: "boat", off_providers: ["instabox"], boat: { cpu: 4, memory_gb: 8 } },
    queue: { start_timeout_hours: 12 },
  };
  const upgraded = upgrade(sections);
  expect(upgraded).toEqual({
    vm_sizes: { off_providers: ["instabox"], boat: { cpu: 4, memory_gb: 8 } },
    queue: { start_timeout_hours: 12 },
  });
  expect(configFromSections(upgraded).vmSizes).toEqual({ offProviders: ["instabox"] });
  expect(upgrade(upgraded)).toEqual(upgraded);
});

test("startup drops vm_sizes when the provider was all it held, whatever its case", () => {
  for (const key of ["provider", "Provider"]) {
    const upgraded = upgrade({ vm_sizes: { [key]: "exe-dev" }, queue: { start_timeout_hours: 1 } });
    expect(upgraded).toEqual({ queue: { start_timeout_hours: 1 } });
    expect(upgrade(upgraded)).toEqual(upgraded);
  }
});

test("a provider from the old [member_vm] section is dropped too", () => {
  expect(upgrade({ member_vm: { provider: "boat", cpu: 8, memory_gb: 16 } })).toEqual({
    vm_sizes: { boat: { cpu: 8, memory_gb: 16 } },
  });
});

test("a missing or malformed vm_sizes section is left alone", () => {
  const unchanged = [
    {},
    { queue: { start_timeout_hours: 12 } },
    { vm_sizes: "boat" },
    { vm_sizes: ["provider"] },
    { vm_sizes: null },
    { vm_sizes: { off_providers: ["boat"] } },
  ];
  for (const sections of unchanged) {
    expect(upgrade(sections)).toEqual(sections);
    expect(upgrade(upgrade(sections))).toEqual(sections);
  }
});
