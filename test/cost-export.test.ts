import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parquetMetadata, parquetReadObjects } from "hyparquet";
import { parquetExporter } from "./plugin-sources";
import { costExportButtons, registerCostExport } from "../src/cost-export";
import { useDatabaseSecrets } from "../src/credentials";
import { loadRunnerTranscriptS3 } from "../src/runner-transcript-config";
import { listJobs, pgSchema, type JobContext, type JobHandler } from "../src/db";
import { type Exporter } from "../src/plugins";
import { packagedPlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { withoutForeignKeys } from "./pglite-fixtures";
import { savePluginValues } from "./plugin-values";

const from = "2026-12-01";
const to = "2026-12-03";
const time = Date.parse(from);
const secret = "fake-shared-key-secret";

const title = "admin export (%s) writes typed daily Parquet and records redacted failures";
test.each(["bundled", "packaged"])(title, async (copy) => {
  const exporter =
    copy === "bundled"
      ? parquetExporter
      : ((await packagedPlugin("cost-export")) as { default: () => Exporter }).default();
  const home = await mkdtemp(join(tmpdir(), "cost-export-test-"));
  const { db, close } = await tempStore();
  const files = new Map<string, ArrayBuffer>();
  let fail = false;
  const fakeS3 = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const key = decodeURIComponent(new URL(request.url).pathname);
      const auth = request.headers.get("authorization");
      if (
        !key.startsWith("/shared-bucket/paws/costs/") ||
        !auth?.includes("Credential=fake-shared-key/") ||
        !auth.includes("/test-region/s3/aws4_request") ||
        request.headers.get("x-amz-security-token") !== "fake-shared-token"
      )
        return new Response(null, { status: 400 });
      if (fail)
        return new Response(
          `<Error><Code>AccessDenied</Code><Message>S3 bucket denied access for ${secret}</Message></Error>`,
          { status: 403 },
        );
      if (request.method === "DELETE") files.delete(key);
      else if (request.method === "PUT") files.set(key, await request.arrayBuffer());
      else return new Response(null, { status: 405 });
      return new Response(null, { status: 200 });
    },
  });
  const env = {
    PAWS_S3_BUCKET: "shared-bucket",
    PAWS_S3_ENDPOINT: fakeS3.url.origin,
    PAWS_S3_REGION: "test-region",
    PAWS_S3_ACCESS_KEY_ID: "fake-shared-key",
    PAWS_S3_SECRET_ACCESS_KEY: secret,
    PAWS_S3_SESSION_TOKEN: "fake-shared-token",
  };
  const previous = Object.entries(env).map(([name]) => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  const secrets = await useDatabaseSecrets(db, join(home, "secrets"));
  const storage = loadRunnerTranscriptS3(home);
  const context = (days: number) => ({
    workspaceId: "workspace",
    values: { enabled: false, days },
    secrets: new Map<string, string>(),
    signal: AbortSignal.timeout(20_000),
  });
  // Why: `days` counts back from yesterday, so the test sets the day of the press.
  let presses = 0;
  const press = (id: string, days = 1, today = "2026-12-04", target = storage) =>
    costExportButtons(db, target, exporter, () => Date.parse(today) + presses++).runAction(
      id,
      context(days),
    );
  const facts = async () =>
    (await costExportButtons(db, storage, exporter).settingsStatus(context(1))).facts;
  const parquet = (table: string, day = from) =>
    files.get(`/shared-bucket/paws/costs/workspace/${table}/dt=${day}/part-0.parquet`)!;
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
    expect(await press("run", 3, "2026-12-04", null)).toEqual({
      kind: "status",
      state: "limited",
      facts: [
        {
          name: "Storage",
          text: "Cost export needs S3 storage: set PAWS_S3_* or Workspace › Storage.",
        },
      ],
    });
    expect(await facts()).toEqual([{ name: "Latest runs", text: "No exports yet." }]);
    let daily: JobHandler = () => {};
    let clock = time;
    const jobContext = { signal: new AbortController().signal } as JobContext;
    const loop = {
      register: (_: string, run: JobHandler, maxMs?: number) => {
        expect(maxMs).toBe(60 * 60_000);
        daily = run;
      },
    };
    await registerCostExport(
      db,
      loop,
      storage,
      () => exporter,
      () => clock++,
    );
    const [job] = await listJobs(db);
    expect(job?.runAt).toBe(time + 3_600_000);
    await daily(job!, jobContext);
    expect(files.size).toBe(0);
    await savePluginValues(db, exporter.definition, "workspace", { enabled: true });
    expect(await press("check")).toMatchObject({ state: "working" });
    expect(files.size).toBe(0);
    expect(await press("run", 3)).toEqual({ kind: "message", text: "Exported 5 rows in 6 files." });
    expect(files.size).toBe(6);
    expect(await facts()).toEqual([
      { name: `Run now, ${from} to ${to}`, text: "Succeeded, 5 rows in 6 files" },
    ]);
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
    fail = true;
    await daily(job!, jobContext);
    fail = false;
    for (let i = 0; i < 12; i++) await press("run");
    expect(await facts()).toHaveLength(10);
    files.clear();
    await daily({ ...job!, payload: { day: Date.parse(to) } }, jobContext);
    expect(files.size).toBe(8);
    files.clear();
    await daily({ ...job!, payload: { day: Date.parse("2026-12-06") } }, jobContext);
    expect(files.size).toBe(6);
    expect(parquet("agent_usage", "2026-12-04")).toBeDefined();
    fail = true;
    const denied = "S3 bucket denied access for [redacted]";
    expect(await press("check")).toEqual({
      kind: "status",
      state: "unreachable",
      facts: [{ name: "Storage", text: denied }],
    });
    expect(await press("run", 3)).toEqual({
      kind: "message",
      text: `The export failed: ${denied}`,
    });
    expect((await facts())![0]!.text).toBe(`Failed: ${denied}`);
    expect(JSON.stringify(await facts())).not.toContain(secret);
  } finally {
    await fakeS3.stop(true);
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await secrets.close();
    await close();
    await rm(home, { recursive: true, force: true });
  }
});
