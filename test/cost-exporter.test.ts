import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { costExportButtons, registerCostExport } from "../src/cost-export";
import { useDatabaseSecrets } from "../src/credentials";
import { listJobs, pgSchema, type JobContext, type JobHandler } from "../src/db";
import { setJournalSink } from "../src/journal";
import { createFakeExporter } from "../src/plugins";
import { tempStore } from "./pglite";
import { withoutForeignKeys } from "./pglite-fixtures";
import { savePluginValues } from "./plugin-values";
import { waitFor } from "./wait-for";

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
  await savePluginValues(db, createFakeExporter().definition, "workspace", { enabled: true });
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
    context.storage,
    () => exporter,
    () => time,
    timeoutMs,
  );
  const [job] = await listJobs(context.db);
  await daily({ ...job!, payload: { day: time } }, {
    signal: new AbortController().signal,
  } as JobContext);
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
    expect(run!.error).toContain("made no progress for 0.05 seconds");
    expect(lines.filter((line) => line.includes('"fake-exporter" failed'))).toHaveLength(1);
    await waitFor(() => exporter.stopped);
    expect(context.files.size).toBe(0);
  } finally {
    restore();
    await context.cleanup();
  }
});

test("a slow upload is not cut off by the exporter's time limit", async () => {
  const context = await setup();
  try {
    const limit = 987_654;
    const armed = new Set<unknown>();
    let limits = 0;
    const start = globalThis.setTimeout;
    const stop = globalThis.clearTimeout;
    const starts = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms?: number,
    ) => {
      const timer = start(run, ms);
      if (ms === limit) {
        limits++;
        armed.add(timer);
      }
      return timer;
    }) as typeof setTimeout);
    const stops = spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
      armed.delete(timer);
      stop(timer as Timer | undefined);
    });
    const during: number[] = [];
    const write = context.storage.client.write;
    context.storage.client.write = async (key, file) => (during.push(armed.size), write(key, file));
    const [run] = await runDaily(context, createFakeExporter(), limit).finally(() => {
      starts.mockRestore();
      stops.mockRestore();
    });
    expect(during).toEqual([0, 0]);
    expect(limits).toBeGreaterThan(0);
    expect(armed.size).toBe(0);
    expect(run).toMatchObject({ status: "ok", files: 2, error: null });
  } finally {
    await context.cleanup();
  }
});

test("an exporter that sends too early, sends nothing or throws leaves a failed run and a journal line", async () => {
  const context = await setup();
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const silent = createFakeExporter();
    silent.sendNothing = true;
    expect(await runDaily(context, silent)).toMatchObject([
      { status: "failed", files: 0, error: expect.stringContaining("sent no file") },
    ]);
    const broken = createFakeExporter();
    const exporting = (run: typeof broken.costs.export) => ({
      ...broken,
      costs: { ...broken.costs, export: run },
    });
    await runDaily(
      context,
      exporting(() => Promise.reject(new Error("no such format"))),
    );
    const runs = await runDaily(
      context,
      exporting(({ send }) => send(new Blob(["partial"]))),
    );
    for (const reason of ["sent no file", "no such format", "before it had read every row"]) {
      expect(runs.map(({ error }) => error)).toContainEqual(expect.stringContaining(reason));
      expect(lines.filter((line) => line.includes(reason))).toHaveLength(1);
    }
    expect(context.files.size).toBe(0);
  } finally {
    restore();
    await context.cleanup();
  }
});

test("a long Run now answers in time, runs once and finishes after the export is turned off", async () => {
  const context = await setup();
  try {
    const exporter = createFakeExporter();
    const gate = Promise.withResolvers<void>();
    const write = context.storage.client.write;
    context.storage.client.write = async (key, file) => (await gate.promise, write(key, file));
    const buttons = costExportButtons(context.db, context.storage, exporter, () => time, 10);
    const form = {
      workspaceId: "workspace",
      values: { enabled: true, days: 1 },
      secrets: new Map<string, string>(),
      signal: AbortSignal.timeout(20_000),
    };
    expect(await buttons.runAction("run", form)).toMatchObject({
      text: expect.stringContaining("The export is running."),
    });
    expect(await buttons.runAction("run", form)).toMatchObject({
      text: expect.stringContaining("still running"),
    });
    const facts = async () => (await buttons.settingsStatus(form)).facts!;
    expect(await facts()).toEqual([{ name: "Run now, 2026-11-30", text: "Running" }]);
    await savePluginValues(context.db, exporter.definition, "workspace", { enabled: false });
    gate.resolve();
    await waitFor(async () => (await facts())[0]!.text.startsWith("Succeeded"));
    expect(context.files.size).toBe(2);
  } finally {
    await context.cleanup();
  }
});
