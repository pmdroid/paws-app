import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerCostExport } from "../src/cost-export";
import { saveSecret, useDatabaseSecrets } from "../src/credentials";
import { listJobs, pgSchema, type JobContext, type JobHandler } from "../src/db";
import { setJournalSink } from "../src/journal";
import { createFakeExporter } from "../src/plugins";
import { tempStore } from "./pglite";
import { withoutForeignKeys } from "./pglite-fixtures";

const day = "2026-12-01";
const time = Date.parse(day);

async function setup() {
  const home = await mkdtemp(join(tmpdir(), "cost-exporter-test-"));
  const { db, close } = await tempStore();
  const secrets = await useDatabaseSecrets(db, join(home, "secrets"));
  await withoutForeignKeys(db);
  const { workspace, agentUsage, runner, infraCostDay, infraCost } = pgSchema;
  await db.orm
    .insert(workspace)
    .values({ id: "workspace", name: "Paws", createdAt: 0, linearOrganizationId: "org" });
  await db.orm.insert(agentUsage).values({
    id: "a",
    commandId: "a",
    workspaceId: "workspace",
    agent: "codex",
    observedAt: time,
    reported: true,
    costMicros: 1_234_567n,
    inputTokens: 7,
  });
  await db.orm.insert(runner).values({
    id: "r",
    name: "r",
    workspaceId: "workspace",
    ownerUserId: "admin",
    status: "active",
    createdAt: 0,
  });
  await db.orm.insert(infraCostDay).values({ day });
  await db.orm
    .insert(infraCost)
    .values({ day, kind: "runner", sourceId: "r", amountMicros: 43n, seconds: 20n });
  const hash = createHash("sha256").update("workspace").digest("hex");
  await saveSecret(
    join(home, "secrets", `cost-export-${hash}.json`),
    JSON.stringify({ enabled: true }),
  );
  const files = new Map<string, string>();
  const storage = {
    bucket: "bucket",
    redact: (message: string) => message,
    client: {
      write: async (key: string, file: Blob) => (files.set(key, await file.text()), 0),
      delete: async () => {},
    },
  };
  return {
    db,
    home,
    files,
    storage,
    async cleanup() {
      await secrets.close();
      await close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

async function runDaily(
  context: Awaited<ReturnType<typeof setup>>,
  exporter: ReturnType<typeof createFakeExporter>,
  timeoutMs?: number,
) {
  let daily: JobHandler = () => {};
  const loop = { register: (_: string, run: JobHandler) => void (daily = run) };
  await registerCostExport(
    context.db,
    loop,
    context.home,
    context.storage,
    () => time,
    exporter,
    timeoutMs,
  );
  const [job] = await listJobs(context.db);
  await daily({ ...job!, payload: { day: time } }, {} as JobContext);
  return context.db.orm.select().from(pgSchema.costExportRun);
}

test("a fake exporter receives each cost table as plain rows and core uploads its file", async () => {
  const context = await setup();
  try {
    const exporter = createFakeExporter();
    const [run] = await runDaily(context, exporter);
    expect(run).toMatchObject({ status: "ok", files: 2, rows: 2, error: null });
    const [usage, infra] = exporter.received.costs;
    expect(usage).toMatchObject({ table: "agent_usage", workspaceId: "workspace", day });
    expect(infra).toMatchObject({ table: "infra_cost", workspaceId: "workspace", day });
    const value = (batch: typeof usage, name: string) =>
      batch!.rows[0]![batch!.columns.findIndex((column) => column.name === name)];
    expect(usage!.columns.some(({ name }) => name.startsWith("cum_"))).toBe(false);
    expect(usage!.columns).toContainEqual({ name: "cost_micros", type: "int64" });
    expect(value(usage, "cost")).toBe("1.234567");
    expect(value(usage, "input_tokens")).toBe(7n);
    expect(value(usage, "exported_at")).toBe(time);
    expect(infra!.columns).toContainEqual({ name: "day", type: "date" });
    expect(value(infra, "day")).toBe(time);
    expect(value(infra, "workspace_id")).toBe("workspace");
    expect([...context.files.keys()]).toEqual([
      `paws/costs/workspace/agent_usage/dt=${day}/part-0.json`,
      `paws/costs/workspace/infra_cost/dt=${day}/part-0.json`,
    ]);
  } finally {
    await context.cleanup();
  }
});

test("a hung exporter is stopped at the time limit, journaled and recorded as failed", async () => {
  const context = await setup();
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const exporter = createFakeExporter();
    exporter.hang = true;
    const [run] = await runDaily(context, exporter, 50);
    expect(run).toMatchObject({ status: "failed", files: 0, rows: 0 });
    expect(run!.error).toContain("timed out");
    expect(lines.some((line) => line.includes('Exporter "fake-exporter" did not finish'))).toBe(
      true,
    );
    expect(context.files.size).toBe(0);
  } finally {
    restore();
    await context.cleanup();
  }
});
