import { TEST_VMS } from "./vm-providers";
import { expect, test } from "bun:test";
import { exeDevCatalogue } from "../packages/plugin-exe-dev/src/catalogue";
import { boatCatalogue } from "../packages/plugin-boat/src/catalogue";
import { hetznerCatalogue } from "../packages/plugin-hetzner/src/catalogue";
import { createHetznerVmPlugin } from "../packages/plugin-hetzner/src/plugin";
import {
  buildIssueVmProviders,
  issueVmCatalog,
  issueVmHourlyUsd,
  issueVmProviderLabel,
} from "../src/issue-vm/resources";

test("boat sizes and hourly rates match exact CPU, memory and disk together", () => {
  expect(
    boatCatalogue
      .sizes()
      .map((s) => [s.cpu, s.memoryGb, s.diskGb, s.hourlyUsd, s.stoppedHourlyUsd]),
  ).toEqual([
    [2, 4, 51, 0.018, 0],
    [4, 8, 51, 0.036, 0],
    [8, 16, 111, 0.072, 0],
    [16, 32, 251, 0.2, 0],
  ]);
  expect(boatCatalogue.smallest({ diskGb: 52 })?.cpu).toBe(8);
  expect(boatCatalogue.smallest({ memoryGb: 33 })).toBeNull();
  expect(boatCatalogue.price({ cpu: 4, memoryGb: 8, diskGb: 52 })).toBeNull();
});

test("exe.dev charges custom disk in GB at monthly rates converted to hours", () => {
  const size = exeDevCatalogue.smallest({ cpu: 3, diskGb: 39.5 })!;
  expect(size).toMatchObject({ cpu: 4, memoryGb: 8, diskGb: 40 });
  expect(exeDevCatalogue.price(size)).toEqual({
    hourlyUsd: 0.21 + (15 * 0.08) / 730.5,
    stoppedHourlyUsd: (40 * 0.08) / 730.5,
  });
  expect(exeDevCatalogue.smallest({ diskGb: 1001 })).toBeNull();
  expect(exeDevCatalogue.sizes().map((s) => s.cpu)).toEqual([1, 2, 4, 8, 16, 32]);
});

test("an unconfigured Hetzner size stays absent and its price stays unknown even with a size", () => {
  expect(hetznerCatalogue().sizes()).toEqual([]);
  const plugin = createHetznerVmPlugin(
    {
      serverType: "cpx22",
      image: "ubuntu-24.04",
      location: "hel1",
      firewallId: 900,
      installationId: "fixture",
      size: { vcpus: 2, memoryGb: 4, diskGb: 40 },
    },
    { readToken: () => null },
  );
  expect(plugin.runnerBootstrap).toBeNull();
  expect(plugin.catalogue.billedWhile).toBe("exists");
  expect(plugin.catalogue.smallest({ cpu: 3 })).toBeNull();
  const size = plugin.catalogue.smallest({ cpu: 2 })!;
  expect(size.hourlyUsd).toBeNull();
  expect(plugin.catalogue.price(size)).toBeNull();
  const sizesOf = (own?: typeof plugin) =>
    issueVmCatalog(buildIssueVmProviders([], own && [own])).sizes["hetzner"];
  expect(sizesOf()).toBeUndefined();
  expect(sizesOf(plugin)).toEqual([
    { vcpus: 2, memoryGb: 4, diskGb: 40, hourlyUsd: null, stoppedHourlyUsd: null },
  ]);
  expect(issueVmHourlyUsd({ provider: "hetzner" })).toBeNull();
  expect(issueVmHourlyUsd({ provider: "removed" })).toBeNull();
});

test("the page gets a new provider's sizes, limits and name from its own catalogue", () => {
  const size = { cpu: 3, memoryGb: 5, diskGb: 70, hourlyUsd: 0.07, stoppedHourlyUsd: null };
  const catalogue = {
    ...boatCatalogue,
    pricesCheckedOn: "2026-12-20",
    sizes: () => [size],
    limits: [{ cpu: 16, memoryGb: 64, diskGb: 500 }],
  };
  const { limits: _limits, ...unlimited } = catalogue;
  const providers = [
    { ...TEST_VMS[0]!, id: "acme-vm", label: "Acme VMs", catalogue },
    {
      ...TEST_VMS[0]!,
      id: "any-size",
      label: "Any Size",
      catalogue: { ...unlimited, sizes: () => [] },
    },
  ];
  expect(issueVmCatalog(providers)).toEqual({
    checkedAt: "2026-12-20",
    labels: { "acme-vm": "Acme VMs", "any-size": "Any Size" },
    sizes: {
      "acme-vm": [{ vcpus: 3, memoryGb: 5, diskGb: 70, hourlyUsd: 0.07, stoppedHourlyUsd: null }],
      "any-size": [],
    },
    limits: { "acme-vm": [{ vcpus: 16, memoryGb: 64, diskGb: 500 }] },
  });
  expect(issueVmProviderLabel("acme-vm", providers)).toEqual({ providerLabel: "Acme VMs" });
  expect(issueVmProviderLabel("removed", providers)).toEqual({});
});

test("dashboard and hourly spend use the same dated provider rates", () => {
  const catalog = issueVmCatalog(TEST_VMS);
  expect(catalog.checkedAt).toBe("2026-12-06");
  for (const [provider, catalogue] of [
    ["boat", boatCatalogue],
    ["exe-dev", exeDevCatalogue],
  ] as const) {
    for (const { cpu, memoryGb, diskGb, hourlyUsd, stoppedHourlyUsd } of catalogue.sizes()) {
      const provisionedSize = { vcpus: cpu, memoryGb, diskGb };
      expect(catalog.sizes[provider]).toContainEqual({
        ...provisionedSize,
        hourlyUsd,
        stoppedHourlyUsd,
      });
      expect(issueVmHourlyUsd({ provider, provisionedSize }, TEST_VMS)).toBe(hourlyUsd);
    }
  }
});
