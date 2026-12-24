import { expect, test } from "bun:test";
import {
  boatCatalogue,
  exeDevCatalogue,
  hetznerCatalogue,
  createHetznerVmPlugin,
} from "../src/plugins";
import { ISSUE_VM_CATALOG, issueVmHourlyUsd } from "../src/issue-vm";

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
  expect(issueVmHourlyUsd({ provider: "hetzner" })).toBeNull();
  expect(issueVmHourlyUsd({ provider: "removed" })).toBeNull();
});

test("dashboard and hourly spend use the same dated provider rates", () => {
  expect(ISSUE_VM_CATALOG.checkedAt).toBe("2026-12-06");
  for (const [provider, catalogue] of [
    ["boat", boatCatalogue],
    ["exe-dev", exeDevCatalogue],
  ] as const) {
    for (const { cpu, memoryGb, diskGb, hourlyUsd, stoppedHourlyUsd } of catalogue.sizes()) {
      const provisionedSize = { vcpus: cpu, memoryGb, diskGb };
      expect(ISSUE_VM_CATALOG.sizes[provider]).toContainEqual({
        ...provisionedSize,
        hourlyUsd,
        stoppedHourlyUsd,
      });
      expect(issueVmHourlyUsd({ provider, provisionedSize })).toBe(hourlyUsd);
    }
  }
});
