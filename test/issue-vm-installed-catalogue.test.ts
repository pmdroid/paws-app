import { afterEach, expect, test } from "bun:test";
import { postgresDb, openIssueVmAwakeSteps, updateSettingSteps, type Db } from "../src/db";
import type { VmProviderCatalogue } from "../src/core";
import {
  handleIssueVmGrantRequest,
  recordIssueVmSteps,
  buildIssueVmProviders,
  issueVmWakeAdmissionSteps,
} from "../src/issue-vm";
import { fakeVmProvider } from "./fake-vm-provider";
import { tempStore } from "./pglite";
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
const closeStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closeStores.splice(0)) await close();
});

async function settings() {
  const { db, close } = await tempStore();
  closeStores.push(close);
  await withoutForeignKeys(db);
  return db;
}

async function read(
  db: Db,
  path: string,
  providers: readonly VmProviderCatalogue[],
  order?: string[],
) {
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
      db: postgresDb(db.orm, undefined, providers),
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
  const db = await settings();
  await interval(db, null);
  const installed = buildIssueVmProviders([
    {
      ...plugin,
      definition: { ...plugin.definition, vm: { label: fake.label, secret: plugin.secret } },
      catalogue: fake.catalogue,
    },
  ]);
  expect(await read(db, "spend", installed)).toMatchObject({
    prices: { fake: 0.125 },
    spentUsd: 0.25,
    catalog: {
      labels: { fake: "Test cloud", boat: "Boat" },
      limits: { fake: [{ vcpus: 5, memoryGb: 9, diskGb: 600 }], "exe-dev": expect.any(Array) },
      sizes: { fake: [{ vcpus: 5, memoryGb: 9, diskGb: 60, hourlyUsd: 0.125 }] },
    },
  });
  expect(await read(db, "spend", [])).toMatchObject({ spentUsd: null });
  const wake = (providers: readonly VmProviderCatalogue[]) =>
    postgresDb(db.orm, undefined, providers).transaction((q) =>
      q.transaction((nested) =>
        issueVmWakeAdmissionSteps(nested, { workspaceId: "w", provider: "fake", at: now }),
      ),
    );
  expect(await wake(installed)).toEqual({ ok: true });
  expect(await wake([])).toMatchObject({ ok: false, spentUsd: null });
});

async function interval(db: Db, hourlyUsd: number | null) {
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
  const db = await settings();
  await interval(db, 0.4);
  for (const providers of [[], [fake]])
    expect(await read(db, "spend", providers)).toMatchObject({ spentUsd: 0.8 });
});

test("provider order survives a missing plugin and puts newcomers last", async () => {
  const db = await settings();
  await db.run((q) =>
    updateSettingSteps(q, "issue_vm.provider_order:w", () => "fake,missing,second", now),
  );
  const second = { ...fake, id: "second" };
  const added = { ...fake, id: "new" };
  expect(await read(db, "provider-order", [added, second, fake])).toEqual([
    "fake",
    "second",
    "new",
  ]);
  expect(
    await read(db, "provider-order", [added, second, fake, { ...fake, id: "missing" }]),
  ).toEqual(["fake", "missing", "second", "new"]);
  const changed = ["new", "second", "fake"];
  expect(await read(db, "provider-order", [added, second, fake], changed)).toEqual(changed);
  expect(
    await read(db, "provider-order", [added, second, fake, { ...fake, id: "missing" }]),
  ).toEqual(["new", "missing", "second", "fake"]);
});
