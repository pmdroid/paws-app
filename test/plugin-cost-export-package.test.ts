import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { costExportEnabled, handleCostExportRequest, registerCostExport } from "../src/cost-export";
import { useDatabaseSecrets } from "../src/credentials";
import { listJobs, pgSchema, type JobContext, type JobHandler } from "../src/db";
import {
  costExporter,
  createPluginPackages,
  movedPluginChecks,
  startInstalledPlugins,
} from "../src/plugin-packages";
import { MOVED_PLUGINS, parquetExporter } from "../src/plugins";
import { createFakeNpmRegistry } from "../src/agent-catalog";
import { installPackagedPlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "cost-export-package-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const { db, close } = await tempStore();
  cleanup.push(close);
  const secrets = await useDatabaseSecrets(db, join(home, "secrets"));
  cleanup.push(() => secrets.close());
  await db.orm.insert(pgSchema.workspace).values({ id: "workspace", name: "Paws", createdAt: 0 });
  return { db, home };
}

test("the installed cost export runs instead of the bundled one", async () => {
  const { db, home } = await fixture();
  const start = () =>
    startInstalledPlugins({ store: db, folder: home, off: false, integrations: {} });
  expect(costExporter(await start())).toBe(parquetExporter);
  await installPackagedPlugin(db, "cost-export");
  const exporter = costExporter(await start());
  expect(exporter).not.toBe(parquetExporter);
  expect(exporter).toMatchObject({ definition: parquetExporter.definition });
});

test("without an exporter the settings stay, the job waits and Paws names the package", async () => {
  const { db, home } = await fixture();
  const uploads: string[] = [];
  const storage = {
    bucket: "bucket",
    redact: (message: string) => message,
    client: {
      write: async (key: string) => uploads.push(key),
      delete: async () => {},
    },
  };
  const call = async (
    exporter: typeof parquetExporter | null,
    method = "GET",
    path = "",
    body?: object,
  ) => {
    const response = await handleCostExportRequest(
      new Request(`http://localhost/api/settings/cost-export${path}`, {
        method,
        headers: { "x-paws-csrf": "test", "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      ...([db, home, undefined, "test", undefined, storage, exporter] as const),
    );
    return { status: response.status, body: await response.json() };
  };
  expect(await costExportEnabled(db, home)).toBe(false);
  await call(parquetExporter, "PUT", "", { enabled: true });
  const gone = costExporter({ exporters: [] }, null);
  expect(gone).toBeNull();
  const packages = createPluginPackages({
    store: db,
    registry: createFakeNpmRegistry().registry,
    moved: MOVED_PLUGINS.filter(({ id }) => id === "parquet"),
    bundled: [],
    usedExporters: async () => ((await costExportEnabled(db, home)) ? ["parquet"] : []),
  });
  const checks = async () => movedPluginChecks((await packages.moved()).inUse);
  expect(await checks()).toMatchObject([
    {
      ok: false,
      detail: expect.stringMatching(/The export has stopped\..*paws-plugin-cost-export/),
    },
  ]);

  expect((await call(gone)).body).toEqual({ enabled: true, available: false });
  for (const [method, path, body] of [
    ["PUT", "", { enabled: false }],
    ["POST", "/check", undefined],
    ["POST", "/run", { from: "2026-12-01", to: "2026-12-01" }],
  ] as const)
    expect(await call(gone, method, path, body)).toEqual({
      status: 409,
      body: { error: "Install the cost export plugin first." },
    });
  let daily: JobHandler = () => {};
  const jobs = { register: (_: string, run: JobHandler) => void (daily = run) };
  await registerCostExport(db, jobs, home, storage, Date.now, gone);
  const [job] = await listJobs(db);
  await daily(job!, {} as JobContext);
  expect(uploads).toEqual([]);
  expect((await call(gone, "GET", "/runs")).body).toEqual({ runs: [] });

  await installPackagedPlugin(db, "cost-export");
  expect(await checks()).toEqual([]);
  expect((await call(parquetExporter)).body).toEqual({ enabled: true, available: true });
});
