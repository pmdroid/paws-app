import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parquetMetadata, parquetReadObjects } from "hyparquet";
import { parquetExporter } from "./plugin-sources";
import { handleCostExportRequest, registerCostExport } from "../src/cost-export";
import { openSecretAt, saveSecret, useDatabaseSecrets } from "../src/credentials";
import { setJournalSink } from "../src/journal";
import { loadRunnerTranscriptS3 } from "../src/runner-transcript-config";
import { listJobs, readSecretSteps, pgSchema, type JobContext, type JobHandler } from "../src/db";
import { type Exporter } from "../src/plugins";
import { packagedPlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { withoutForeignKeys } from "./pglite-fixtures";

const base = "/api/settings/cost-export";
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
  const secretsDir = join(home, "secrets");
  const secretName = `cost-export-${createHash("sha256").update("workspace").digest("hex")}.json`;
  const secretPath = join(secretsDir, secretName);
  const secrets = await useDatabaseSecrets(db, secretsDir);
  const storage = loadRunnerTranscriptS3(home);
  const request = (suffix: string, method = "GET", body?: unknown, target = storage) =>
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
      target,
      exporter,
    );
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
    const legacy = {
      bucket: "export-bucket",
      endpoint: "https://legacy.example.invalid",
      region: "legacy-region",
      prefix: "old-prefix",
      accessKeyId: "fake-export-key",
      secretAccessKey: "fake-export-secret",
      enabled: false,
    };
    await saveSecret(secretPath, JSON.stringify(legacy));
    expect(await (await request("")).json()).toEqual({
      enabled: false,
      available: true,
      plugin: "exporter:parquet",
    });
    const refused = await request("", "PUT", { enabled: true }, null);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      error: "Cost export needs S3 storage: set PAWS_S3_* or Workspace › Storage.",
    });
    let daily: JobHandler = () => {};
    let clock = time;
    const loop = { register: (_: string, run: JobHandler) => void (daily = run) };
    const lines: string[] = [];
    const restoreJournal = setJournalSink((line) => lines.push(line));
    await registerCostExport(db, loop, home, storage, exporter, () => clock++).finally(
      restoreJournal,
    );
    expect(lines.filter((line) => line.includes("export-bucket"))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain(legacy.secretAccessKey);
    const saved = await request("", "PUT", { ...legacy, enabled: true });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      enabled: true,
      available: true,
      plugin: "exporter:parquet",
    });
    const row = await db.run((q) => readSecretSteps(q, secretName));
    expect(JSON.parse(openSecretAt(secretPath, row!.value!))).toEqual({ enabled: true });
    expect((await request("/check", "POST")).status).toBe(200);
    expect(files.size).toBe(0);
    expect((await request("/run", "POST", { from, to: "2027-03-03" })).status).toBe(400);
    const manual = await (await request("/run", "POST", { from, to })).json();
    expect(manual).toMatchObject({ status: "ok", files: 6, rows: 5 });
    expect(files.size).toBe(6);
    expect(await (await request("/runs")).json()).toMatchObject({
      runs: [{ trigger: "manual" }],
    });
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
