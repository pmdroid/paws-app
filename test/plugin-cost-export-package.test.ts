import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parquetExporter } from "./plugin-sources";
import { costExportEnabled, registerCostExport } from "../src/cost-export";
import { useDatabaseSecrets } from "../src/credentials";
import { setJournalSink } from "../src/journal";
import { listJobs, pgSchema, type Db, type JobContext, type JobHandler } from "../src/db";
import {
  costExporter,
  createFakeNpmRegistry,
  createPluginPackages,
  monitoringExporter,
  movedPluginChecks,
  startInstalledPlugins,
} from "../src/plugin-packages";
import { MOVED_PLUGINS } from "../src/plugins";
import { installPackagedPlugin, storePlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { savePluginValues } from "./plugin-values";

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
  {
    version = "1.0.0",
    setting = "enabled",
    part,
  }: { version?: string; setting?: string; part?: string },
  installedAt = 1,
) {
  const settings = {
    schemaVersion: 1,
    scope: "workspace",
    schema: { type: "object", properties: { [setting]: { type: "boolean" } } },
  };
  const code = new TextEncoder().encode(
    part === undefined
      ? 'throw new Error("broken");'
      : `export default () => ({ definition: { kind: "exporter", name: "${id}", apiVersion: 1, implementationVersion: "${version}", needs: [], settings: ${JSON.stringify(settings)} }, ${part} });`,
  );
  const sha256 = createHash("sha256").update(code).digest("hex");
  const manifest = {
    ...{ format: 1, package: name, version, id, kind: "exporter" as const, label: "Test export" },
    ...{ apiVersion: 1, needs: [], entry: "plugin.js", sha256 },
  };
  await storePlugin(db, manifest, code, installedAt);
}

test("the cost export runs only while its package is installed", async () => {
  const { db, home } = await fixture();
  const start = () => startInstalledPlugins({ store: db, folder: home, off: false });
  expect(costExporter(await start())).toBeNull();
  await installPackagedPlugin(db, "cost-export");
  const exporter = costExporter(await start());
  expect(exporter).toMatchObject({ definition: parquetExporter.definition });
  await storeExporter(db, "@pmdroid/paws-plugin-cost-export", "parquet", { version: "0.2.0" });
  expect(costExporter(await start())).toMatchObject({ definition: parquetExporter.definition });
});

test("a broken export package never runs, and the last one installed runs", async () => {
  const { db, home } = await fixture();
  const lines: string[] = [];
  cleanup.push(setJournalSink((line) => lines.push(line)));
  const start = () => startInstalledPlugins({ store: db, folder: home, off: false });
  await storeExporter(db, "@acme/broken", "broken", {});
  await storeExporter(db, "@acme/monitor", "monitor", {
    part: "monitoring: { open() {} }",
  });
  const installed = await start();
  expect(costExporter(installed)).toBeNull();
  await storeExporter(db, "@acme/no-switch", "no-switch", {
    part: 'costs: { extension: "csv", async export() {} }',
    setting: "folder",
  });
  expect((await start()).starts.get("@acme/no-switch")![0]!.problem).toBe(
    'The plugin is incomplete. Missing: the setting "enabled".',
  );
  expect(monitoringExporter(installed)!.definition.name).toBe("monitor");
  const part = 'costs: { extension: "csv", async export() {} }';
  await storeExporter(db, "@acme/older", "older", { part }, 1);
  await storeExporter(db, "@acme/newer", "newer", { part }, 2);
  expect(costExporter(await start())!.definition.name).toBe("newer");
  expect(lines.join("\n")).toContain('Paws uses "newer"');
});

test("without an exporter the settings stay, the job waits and Paws names the package", async () => {
  const { db } = await fixture();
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
  expect(await costExportEnabled(db, parquetExporter)).toBe(false);
  await savePluginValues(db, parquetExporter.definition, "workspace", { enabled: true });
  expect(await costExportEnabled(db, parquetExporter)).toBe(true);
  const gone = costExporter({ exporters: [] });
  expect(gone).toBeNull();
  const packages = createPluginPackages({
    store: db,
    registry: createFakeNpmRegistry().registry,
    moved: MOVED_PLUGINS.filter(({ id }) => id === "parquet"),
    usedExporters: async () => ((await costExportEnabled(db, gone)) ? ["parquet"] : []),
  });
  const checks = async () => movedPluginChecks(await packages.moved());
  expect(await checks()).toMatchObject([
    {
      ok: false,
      detail: expect.stringMatching(/The export has stopped\..*paws-plugin-cost-export/),
    },
  ]);

  let daily: JobHandler = () => {};
  const jobs = { register: (_: string, run: JobHandler) => void (daily = run) };
  await registerCostExport(db, jobs, storage, () => gone);
  expect(lines.join("\n")).toContain("The cost export has stopped");
  const [job] = await listJobs(db);
  const jobContext = { signal: new AbortController().signal } as JobContext;
  await daily(job!, jobContext);
  expect(uploads).toEqual([]);
  await installPackagedPlugin(db, "cost-export");
  expect(await checks()).toEqual([]);
  await registerCostExport(db, jobs, storage, () => parquetExporter);
  await daily(job!, jobContext);
  expect(uploads).toHaveLength(2);
});
