import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { costExportEnabled, handleCostExportRequest, registerCostExport } from "../src/cost-export";
import { useDatabaseSecrets } from "../src/credentials";
import { setJournalSink } from "../src/journal";
import { listJobs, pgSchema, type Db, type JobContext, type JobHandler } from "../src/db";
import {
  costExporter,
  createPluginPackages,
  installedPluginChecks,
  movedPluginChecks,
  startInstalledPlugins,
} from "../src/plugin-packages";
import { MOVED_PLUGINS, parquetExporter } from "../src/plugins";
import { createFakeNpmRegistry } from "../src/agent-catalog";
import { installPackagedPlugin, storePlugin } from "./packaged-plugin";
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

async function storeExporter(
  db: Db,
  name: string,
  id: string,
  { version = "1.0.0", part }: { version?: string; part?: string },
  installedAt = 1,
) {
  const code = new TextEncoder().encode(
    part === undefined
      ? 'throw new Error("broken");'
      : `export default () => ({ definition: { kind: "exporter", name: "${id}", apiVersion: 1, implementationVersion: "${version}", needs: [], configSchema: false }, ${part} });`,
  );
  const sha256 = createHash("sha256").update(code).digest("hex");
  const manifest = {
    ...{ format: 1, package: name, version, id, kind: "exporter", label: "Test export" },
    ...{ apiVersion: 1, needs: [], entry: "plugin.js", sha256 },
  };
  await storePlugin(db, manifest, code, installedAt);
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
  await storeExporter(db, "@pmdroid/paws-plugin-cost-export", "parquet", { version: "0.2.0" });
  expect(costExporter(await start())).toMatchObject({ definition: parquetExporter.definition });
});

test("a broken export package leaves the bundled one in place, and the last one installed runs", async () => {
  const { db, home } = await fixture();
  const lines: string[] = [];
  cleanup.push(setJournalSink((line) => lines.push(line)));
  const start = () =>
    startInstalledPlugins({ store: db, folder: home, off: false, integrations: {} });
  await storeExporter(db, "@acme/broken", "broken", {});
  await storeExporter(db, "@acme/monitor", "monitor", {
    part: "monitoring: { check() {}, open() {} }",
  });
  const installed = await start();
  expect(costExporter(installed)).toBe(parquetExporter);
  expect(installedPluginChecks(installed)).toContainEqual({
    name: "Plugin @acme/monitor",
    ok: false,
    detail: "Version 1.0.0: Paws can only run cost exports from a package yet.",
  });
  const part = 'costs: { extension: "csv", async export() {} }';
  await storeExporter(db, "@acme/older", "older", { part }, 1);
  await storeExporter(db, "@acme/newer", "newer", { part }, 2);
  expect(costExporter(await start())!.definition.name).toBe("newer");
  expect(lines.join("\n")).toContain('Paws uses "newer"');
});

test("without an exporter the settings stay, the job waits and Paws names the package", async () => {
  const { db, home } = await fixture();
  const uploads: string[] = [];
  const lines: string[] = [];
  cleanup.push(setJournalSink((line) => lines.push(line)));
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
    ["PUT", "", { enabled: true }],
    ["POST", "/check", undefined],
    ["POST", "/run", { from: "2026-12-01", to: "2026-12-01" }],
  ] as const)
    expect(await call(gone, method, path, body)).toEqual({
      status: 409,
      body: { error: "The cost export plugin isn't running." },
    });
  let daily: JobHandler = () => {};
  const jobs = { register: (_: string, run: JobHandler) => void (daily = run) };
  await registerCostExport(db, jobs, home, storage, gone);
  expect(lines.join("\n")).toContain("The cost export has stopped");
  const [job] = await listJobs(db);
  await daily(job!, {} as JobContext);
  expect(uploads).toEqual([]);
  expect((await call(gone, "GET", "/runs")).body).toEqual({ runs: [] });

  await installPackagedPlugin(db, "cost-export");
  expect(await checks()).toEqual([]);
  expect((await call(parquetExporter)).body).toEqual({ enabled: true, available: true });
  expect(await call(gone, "PUT", "", { enabled: false })).toEqual({
    status: 200,
    body: { enabled: false, available: false },
  });
});
