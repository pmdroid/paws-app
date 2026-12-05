import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parquetMetadata, parquetReadObjects } from "hyparquet";
import { handleCostExportRequest, registerCostExport } from "../src/cost-export";
import { listJobs, pgSchema, type JobContext, type JobHandler } from "../src/db";
import { tempStore } from "./pglite";
import { withoutForeignKeys } from "./pglite-fixtures";

const base = "/api/settings/cost-export";
const from = "2026-12-01";
const to = "2026-12-03";
const time = Date.parse(from);
const secret = "fake-export-secret";

test("admin export writes typed daily Parquet and records redacted failures", async () => {
  const home = await mkdtemp(join(tmpdir(), "cost-export-test-"));
  const { db, close } = await tempStore();
  const files = new Map<string, ArrayBuffer>();
  let fail = false;
  const objects = () => ({
    async write(key: string, data: string | Bun.BunFile) {
      if (fail) throw new Error(`S3 bucket denied access for ${secret}`);
      files.set(key, await new Blob([data]).arrayBuffer());
    },
    async delete(key: string) {
      files.delete(key);
    },
  });
  const request = (suffix: string, method = "GET", body?: unknown) =>
    handleCostExportRequest(
      new Request(`http://localhost${base}${suffix}`, {
        method,
        headers: { "x-paws-csrf": "test", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      db,
      home,
      undefined,
      "test",
      undefined,
      objects,
    );
  const parquet = (table: string, day = from) =>
    files.get(`paws/costs/${table}/dt=${day}/part-0.parquet`)!;
  try {
    await withoutForeignKeys(db);
    const { workspace, agentUsage, runner, infraCostDay, infraCost } = pgSchema;
    await db.orm.insert(workspace).values({
      id: "workspace",
      name: "Paws",
      createdAt: 0,
      linearOrganizationId: "org",
    });
    const usage = { agent: "codex", observedAt: time, reported: true, costMicros: 1_234_567n };
    await db.orm.insert(agentUsage).values(
      ["a", "b", "c", "other"].map((id) => ({
        ...usage,
        id,
        commandId: id,
        workspaceId: id === "other" ? "other" : "workspace",
      })),
    );
    await db.orm.insert(runner).values({
      id: "r",
      name: "r",
      workspaceId: "workspace",
      ownerUserId: "admin",
      status: "active",
      createdAt: 0,
    });
    await db.orm.insert(infraCostDay).values({ day: from });
    const cost = {
      day: from,
      kind: "runner" as const,
      sourceId: "r",
      amountMicros: 43n,
      seconds: 20n,
    };
    await db.orm.insert(infraCost).values([cost, { ...cost, itemId: "PAS-1" }]);
    const saved = await request("", "PUT", {
      bucket: "export-bucket",
      accessKeyId: "fake-export-key",
      secretAccessKey: secret,
      enabled: true,
    });
    expect(saved.status).toBe(200);
    const settings = await (await request("")).json();
    expect(settings).toMatchObject({ prefix: "paws/costs", hasSecretAccessKey: true });
    expect(settings).not.toHaveProperty("secretAccessKey");
    expect((await request("/check", "POST")).status).toBe(200);
    expect(files.size).toBe(0);
    expect((await request("/run", "POST", { from, to: "2027-03-03" })).status).toBe(400);
    const manual = await (await request("/run", "POST", { from, to })).json();
    expect(manual).toMatchObject({ status: "ok", files: 6, rows: 5 });
    expect(files.size).toBe(6);
    expect(await (await request("/runs")).json()).toMatchObject({ runs: [{ trigger: "manual" }] });
    for (const [table, count] of [
      ["agent_usage", 3],
      ["infra_cost", 2],
    ] as const) {
      const buffer = parquet(table);
      const metadata = parquetMetadata(buffer);
      const rows = await parquetReadObjects({ file: buffer });
      expect(rows).toHaveLength(count);
      expect(rows[0]).toMatchObject({ workspace_id: "workspace", exported_at: expect.any(Date) });
      expect(rows[0]).toMatchObject(
        table === "agent_usage"
          ? { cost: "1.234567", cost_micros: 1_234_567n, reported: true }
          : { amount_micros: 43n, seconds: 20n, day: new Date(from), item_id: null },
      );
      expect(metadata.schema.some(({ name }) => name.startsWith("cum_"))).toBe(false);
      expect(metadata.row_groups[0]?.columns[0]?.meta_data?.codec).toBe("SNAPPY");
      const empty = parquet(table, to);
      expect(parquetMetadata(empty).schema).toEqual(metadata.schema);
      expect(await parquetReadObjects({ file: empty })).toEqual([]);
    }
    let daily: JobHandler = () => {};
    let clock = time;
    const loop = { register: (_: string, run: JobHandler) => void (daily = run) };
    await registerCostExport(db, loop, home, () => clock++, objects);
    const [job] = await listJobs(db);
    expect(job?.runAt).toBe(time + 3_600_000);
    fail = true;
    await daily(job!, {} as JobContext);
    fail = false;
    for (let i = 0; i < 50; i++) await request("/run", "POST", { from: to, to });
    files.clear();
    await daily({ ...job!, payload: { day: Date.parse(to) } }, {} as JobContext);
    expect(files.size).toBe(8);
    files.clear();
    await daily({ ...job!, payload: { day: Date.parse("2026-12-06") } }, {} as JobContext);
    expect(files.size).toBe(6);
    expect(parquet("agent_usage", "2026-12-04")).toBeDefined();
    fail = true;
    const failed = await request("/run", "POST", { from, to });
    expect(await failed.json()).toMatchObject({
      status: "failed",
      error: "S3 bucket denied access for [redacted]",
    });
    expect(JSON.stringify(await (await request("/runs")).json())).not.toContain(secret);
  } finally {
    await close();
    await rm(home, { recursive: true, force: true });
  }
});
