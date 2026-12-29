import { TEST_AGENTS } from "./agent-facts";
import { beforeEach, afterEach, expect, test } from "bun:test";
import { postgresDb, openIssueVmAwakeSteps, updateSettingSteps, type Db } from "../src/db";
import type { VmProviderCatalogue } from "../src/core";
import {
  handleIssueVmGrantRequest,
  recordIssueVmSteps,
  buildIssueVmProviders,
  issueVmWakeAdmissionSteps,
  issueVmAdmissionSteps,
} from "../src/issue-vm";
import { fakeVmProvider } from "./fake-vm-provider";
import { tempStore } from "./pglite";
import { TEST_VMS } from "./vm-providers";
import { withoutForeignKeys } from "./pglite-fixtures";

const now = Date.UTC(2026, 11, 15);
const hour = 3_600_000;
const size = { cpu: 5, memoryGb: 9, diskGb: 60, hourlyUsd: 0.125, stoppedHourlyUsd: 0 };
const { plugin } = fakeVmProvider();
const fake = {
  id: plugin.definition.name,
  label: "Test cloud",
  catalogue: {
    billedWhile: "awake" as const,
    pricesCheckedOn: "2026-12-01",
    limits: [{ cpu: 5, memoryGb: 9, diskGb: 600 }],
    sizes: () => [size],
    smallest: () => size,
    price: () => size,
  },
};
const allocation: VmProviderCatalogue = {
  ...fake,
  catalogue: { ...fake.catalogue, billedWhile: "exists" },
};
let db: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await tempStore());
  await withoutForeignKeys(db);
});
afterEach(() => close());
async function read(path: string, providers: readonly VmProviderCatalogue[], order?: string[]) {
  const response = await handleIssueVmGrantRequest(
    new Request(
      "http://127.0.0.1:8787/api/settings/issue-vm/" + path,
      order
        ? {
            method: "PUT",
            headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
            body: JSON.stringify(order),
          }
        : undefined,
    ),
    {
      db: postgresDb(db.orm, TEST_AGENTS, providers),
      csrfToken: "csrf",
      now: () => now,
      principal: {
        workspaceId: "w",
        userId: "ada",
        role: "admin",
        authenticatedAt: 0,
        teamIds: [],
      },
    },
  );
  expect(response?.status).toBe(200);
  return response!.json();
}

test("installed VM sizes and rates appear in settings and price two awake hours", async () => {
  await interval(null);
  const installed = buildIssueVmProviders([
    {
      ...plugin,
      definition: { ...plugin.definition, vm: { label: fake.label } },
      catalogue: fake.catalogue,
    },
  ]);
  expect(await read("spend", installed)).toMatchObject({
    prices: { fake: 0.125 },
    spentUsd: 0.25,
    catalog: {
      labels: { fake: "Test cloud" },
      limits: { fake: [{ vcpus: 5, memoryGb: 9, diskGb: 600 }] },
      sizes: { fake: [{ vcpus: 5, memoryGb: 9, diskGb: 60, hourlyUsd: 0.125 }] },
    },
  });
  expect(await read("spend", [])).toMatchObject({ spentUsd: null });
  const wake = (providers: readonly VmProviderCatalogue[]) =>
    postgresDb(db.orm, TEST_AGENTS, providers).transaction((q) =>
      q.transaction((nested) =>
        issueVmWakeAdmissionSteps(nested, {
          workspaceId: "w",
          memberUserId: "ada",
          provider: "fake",
          at: now,
        }),
      ),
    );
  expect(await wake(installed)).toEqual({ ok: true });
  const unknown = { ok: false, message: expect.stringContaining("spend is unknown") };
  expect(await wake([allocation])).toMatchObject(unknown);
  expect(await wake([])).toMatchObject(unknown);
});

async function interval(hourlyUsd: number | null) {
  await db.transaction(function* (q) {
    yield* recordIssueVmSteps(q, {
      id: "vm",
      workspaceId: "w",
      itemId: "item",
      memberUserId: "ada",
      provider: fake.id,
      registry: { resolveInstalled: (_, id) => (id === fake.id ? fake : null) },
      now: now - 2 * hour,
    });
    yield* openIssueVmAwakeSteps(q, { issueVmId: "vm", now: now - 2 * hour, hourlyUsd });
  });
}

test("a removed plugin still costs its recorded price even after a price change", async () => {
  await interval(0.4);
  for (const providers of [[], [fake], [allocation]])
    expect(await read("spend", providers)).toMatchObject({ spentUsd: 0.8 });
});

test("provider order survives a missing plugin and puts newcomers last", async () => {
  await db.run((q) =>
    updateSettingSteps(q, "issue_vm.provider_order:w", () => "fake,missing,second", now),
  );
  const second = { ...fake, id: "second" };
  const added = { ...fake, id: "new" };
  const current = [added, second, fake];
  const restored = [...current, { ...fake, id: "missing" }];
  const order = (providers: VmProviderCatalogue[], change?: string[]) =>
    read("provider-order", providers, change);
  expect(await order(current)).toEqual(["fake", "second", "new"]);
  expect(await order(restored)).toEqual(["fake", "missing", "second", "new"]);
  const changed = ["new", "second", "fake"];
  expect(await order(current, changed)).toEqual(changed);
  expect(await order(restored)).toEqual(["new", "missing", "second", "fake"]);
});

test("admission prices requested capacity on create and actual capacity on wake", async () => {
  const tiny: VmProviderCatalogue = {
    ...fake,
    catalogue: {
      ...fake.catalogue,
      smallest: ({ cpu = 0 }) => (cpu <= 2 ? size : null),
      price: ({ cpu }) => (cpu === 5 ? size : null),
    },
  };
  const store = postgresDb(db.orm, TEST_AGENTS, [tiny]);
  const input = { workspaceId: "w", provider: "fake", memberUserId: "ada", at: now };
  const spec = { vcpus: 2, memoryGb: 4, diskGb: null, packages: [] };
  const provisionedSize = { vcpus: 5, memoryGb: 9, diskGb: 60 };
  expect(await store.run((q) => issueVmAdmissionSteps(q, { ...input, spec }))).toEqual({
    ok: true,
  });
  expect(
    await store.run((q) => issueVmWakeAdmissionSteps(q, { ...input, provisionedSize })),
  ).toEqual({ ok: true });
  expect(
    await store.run((q) =>
      issueVmWakeAdmissionSteps(q, {
        ...input,
        spec,
        provisionedSize: { ...provisionedSize, vcpus: 6 },
      }),
    ),
  ).toMatchObject({ ok: false, reason: "spend_limit" });
});

test("a quoted size needs the same rate for its exact capacity before admission", async () => {
  for (const price of [null, { ...size, hourlyUsd: 0.25 }]) {
    const provider = { ...fake, catalogue: { ...fake.catalogue, price: () => price } };
    const store = postgresDb(db.orm, TEST_AGENTS, [provider]);
    expect(
      await store.run((q) =>
        issueVmAdmissionSteps(q, {
          workspaceId: "w",
          provider: "fake",
          memberUserId: "ada",
          at: now,
        }),
      ),
    ).toMatchObject({ ok: false, reason: "spend_limit" });
  }
});

test("a plugin that cannot confirm its price does not block another provider", async () => {
  const catalogue = {
    ...fake.catalogue,
    price() {
      throw new Error("Quote unavailable");
    },
  };
  const providers = [...TEST_VMS, ...buildIssueVmProviders([{ ...plugin, catalogue }])];
  const store = postgresDb(db.orm, TEST_AGENTS, providers);
  const admit = (provider: string) =>
    store.run((q) =>
      issueVmAdmissionSteps(q, { workspaceId: "w", memberUserId: "ada", provider, at: now }),
    );
  expect(await admit("boat")).toEqual({ ok: true });
  expect(await admit("fake")).toMatchObject({ ok: false, reason: "spend_limit" });
});
