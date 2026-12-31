import { testTailnet } from "../packages/plugin-tailscale/test-addresses";
import { testNetwork } from "./network-fixture";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useDatabaseSecrets } from "../src/credentials";
import { createFakeRunnerTranscriptObjects } from "../src/runner-transcripts";
import {
  loadRunnerTranscriptS3,
  loadRunnerTranscriptStores,
} from "../src/runner-transcript-config";
import { handleStorageSettingsRequest, type StorageSettingsOptions } from "../src/settings";
import { describePglite } from "./pglite-fixtures";

const NAMES = [
  "PAWS_S3_BUCKET",
  "PAWS_S3_ENDPOINT",
  "PAWS_S3_REGION",
  "PAWS_S3_ACCESS_KEY_ID",
  "PAWS_S3_SECRET_ACCESS_KEY",
  "PAWS_S3_SESSION_TOKEN",
  "PAWS_SECRET_KEY",
];
const url = "http://127.0.0.1:8787/api/settings/storage";
const s3 = {
  kind: "s3",
  bucket: "paws-objects",
  endpoint: "https://objects.example.invalid",
  region: "eu-central-1",
  accessKeyId: "AKIAEXAMPLE",
};
let saved: Record<string, string | undefined>;
let home: string;
let audits: string[];
const cleanup: (() => unknown)[] = [];

beforeEach(() => {
  saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  for (const name of NAMES) delete process.env[name];
  home = mkdtempSync(join(tmpdir(), "paws-storage-settings-"));
  audits = [];
});

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  for (const name of NAMES)
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  rmSync(home, { recursive: true, force: true });
});

function options(extra: Partial<StorageSettingsOptions> = {}): StorageSettingsOptions {
  return {
    home,
    csrfToken: "csrf",
    audit: async (action, subject) => {
      audits.push(`${action}: ${subject}`);
    },
    ...extra,
  };
}

function send(method: string, body?: unknown, path = ""): Request {
  return new Request(`${url}${path}`, {
    method,
    headers: {
      "x-paws-csrf": "csrf",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function call(request: Request, extra: Partial<StorageSettingsOptions> = {}) {
  const response = (await handleStorageSettingsRequest(request, options(extra)))!;
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function roundTrip() {
  loadRunnerTranscriptStores(home);
  expect((await call(send("GET"))).body).toMatchObject({ kind: "local", source: "default" });
  const put = await call(
    send("PUT", { ...s3, secretAccessKey: "top-secret", sessionToken: "tok" }),
  );
  expect(put).toEqual({
    status: 200,
    body: {
      ...s3,
      hasSecretAccessKey: true,
      hasSessionToken: true,
      source: "settings",
      sources: expect.any(Object),
      restartRequired: true,
    },
  });
  expect((await call(send("GET"))).body).toEqual({
    ...s3,
    hasSecretAccessKey: true,
    hasSessionToken: true,
    source: "settings",
    sources: expect.any(Object),
  });
  const kept = await call(send("PUT", { ...s3, region: "us-east-1" }));
  expect(kept.body).toMatchObject({ region: "us-east-1", hasSecretAccessKey: true });
  expect(loadRunnerTranscriptS3(home)?.bucket).toBe("paws-objects");
  expect((await call(send("PUT", { ...s3, region: "us-east-1" }))).body.restartRequired).toBe(true);
  expect((await call(send("PUT", { kind: "local" }))).body.restartRequired).toBe(false);
  expect(audits).toHaveLength(4);
  expect(audits.join("\n")).not.toMatch(/top-secret|tok\b/);
  expect(audits[1]).toContain("secret access key kept");
}

test("PUT then GET round-trips everything except the secrets", roundTrip);

describePglite((connect) => {
  test("the settings save to the database secret table", async () => {
    process.env.PAWS_SECRET_KEY = randomBytes(32).toString("base64");
    const handle = await connect();
    cleanup.push(() => handle.close());
    const secrets = await useDatabaseSecrets(handle.db, join(home, "secrets"));
    cleanup.push(() => secrets.close());
    await roundTrip();
  });
});

test("with PAWS_S3_* set GET reports the environment and PUT gets 409", async () => {
  expect((await call(send("PUT", { ...s3, secretAccessKey: "saved-secret" }))).status).toBe(200);
  process.env.PAWS_S3_BUCKET = "env-bucket";
  process.env.PAWS_S3_SECRET_ACCESS_KEY = "env-secret";
  process.env.PAWS_S3_ACCESS_KEY_ID = "env-key-id";
  const get = await call(send("GET"));
  expect(get.body).toMatchObject({
    kind: "s3",
    bucket: "env-bucket",
    hasSecretAccessKey: true,
    source: "environment",
    sources: {
      bucket: { source: "environment", variable: "PAWS_S3_BUCKET" },
      secretAccessKey: { source: "environment", variable: "PAWS_S3_SECRET_ACCESS_KEY" },
      region: { source: "settings" },
    },
  });
  expect(JSON.stringify(get.body)).not.toContain("env-secret");
  expect(await call(send("PUT", { kind: "local" }))).toEqual({
    status: 409,
    body: {
      error:
        "Set by environment variable PAWS_S3_BUCKET; remove it from the service environment to edit here",
    },
  });
  const put = await call(send("PUT", s3));
  expect(put.status).toBe(409);
  expect(put.body.error).toContain("PAWS_S3_BUCKET");
  const after = await call(send("GET"));
  expect(after.body).toMatchObject({
    bucket: "env-bucket",
    region: s3.region,
    sources: {
      bucket: { source: "environment", variable: "PAWS_S3_BUCKET" },
      region: { source: "settings" },
      secretAccessKey: { source: "environment", variable: "PAWS_S3_SECRET_ACCESS_KEY" },
    },
  });
  expect(JSON.stringify([put.body, after.body])).not.toContain("env-secret");
  expect(loadRunnerTranscriptS3(home)?.bucket).toBe("env-bucket");
  const { accessKeyId: _, ...fields } = s3;
  expect((await call(send("PUT", { ...fields, bucket: "env-bucket" }))).status).toBe(200);
  delete process.env.PAWS_S3_BUCKET;
  delete process.env.PAWS_S3_SECRET_ACCESS_KEY;
  delete process.env.PAWS_S3_ACCESS_KEY_ID;
  expect((await call(send("GET"))).body).toMatchObject({
    bucket: "paws-objects",
    hasSecretAccessKey: true,
  });
  expect(loadRunnerTranscriptS3(home)?.bucket).toBe("paws-objects");
});

test("one PAWS_S3_* credential makes all three credentials read-only", async () => {
  const body = { ...s3, secretAccessKey: "saved-secret-marker", sessionToken: "saved-token" };
  expect((await call(send("PUT", body))).status).toBe(200);
  process.env.PAWS_S3_ACCESS_KEY_ID = "env-key-id";
  const lead = { source: "environment", variable: "PAWS_S3_ACCESS_KEY_ID" };
  const get = await call(send("GET"));
  expect(get.body).toMatchObject({
    accessKeyId: "env-key-id",
    hasSecretAccessKey: false,
    hasSessionToken: false,
    sources: { accessKeyId: lead, secretAccessKey: lead, sessionToken: lead },
  });
  expect(() => loadRunnerTranscriptS3(home)).toThrow();
  const { accessKeyId: _, ...fields } = s3;
  const put = await call(send("PUT", { ...fields, secretAccessKey: "new-secret-marker" }));
  expect(put.status).toBe(409);
  expect(put.body.error).toContain("PAWS_S3_ACCESS_KEY_ID");
  delete process.env.PAWS_S3_ACCESS_KEY_ID;
  expect((await call(send("GET"))).body).toMatchObject({
    accessKeyId: s3.accessKeyId,
    hasSecretAccessKey: true,
    hasSessionToken: true,
  });
  expect(JSON.stringify([get.body, put.body])).not.toMatch(/secret-marker|saved-token/);
});

test("a new endpoint or bucket needs the secret access key again", async () => {
  const body = { ...s3, secretAccessKey: "saved-secret-marker", sessionToken: "saved-token" };
  expect((await call(send("PUT", body))).status).toBe(200);
  for (const moved of [
    { endpoint: "https://elsewhere.example.invalid" },
    { bucket: "other-objects" },
  ]) {
    const put = await call(send("PUT", { ...s3, ...moved }));
    expect(put).toEqual({
      status: 400,
      body: { error: "Enter the secret access key again to use a new endpoint or bucket." },
    });
    expect((await call(send("POST", { ...s3, ...moved }, "/check"))).status).toBe(400);
  }
  expect((await call(send("GET"))).body).toMatchObject({
    bucket: s3.bucket,
    hasSessionToken: true,
  });
  const moved = { ...s3, bucket: "other-objects", secretAccessKey: "new-secret-marker" };
  expect((await call(send("PUT", moved))).body).toMatchObject({
    bucket: "other-objects",
    hasSecretAccessKey: true,
    hasSessionToken: false,
  });
});

test("a destination saved under env credentials drops the saved credentials", async () => {
  const body = { ...s3, secretAccessKey: "saved-secret-marker", sessionToken: "saved-token" };
  expect((await call(send("PUT", body))).status).toBe(200);
  process.env.PAWS_S3_ACCESS_KEY_ID = "env-key-id";
  process.env.PAWS_S3_SECRET_ACCESS_KEY = "env-secret-marker";
  const { accessKeyId: _, ...fields } = s3;
  expect((await call(send("PUT", { ...fields, bucket: "other-objects" }))).status).toBe(200);
  delete process.env.PAWS_S3_ACCESS_KEY_ID;
  delete process.env.PAWS_S3_SECRET_ACCESS_KEY;
  expect((await call(send("GET"))).body).toMatchObject({
    bucket: "other-objects",
    accessKeyId: null,
    hasSecretAccessKey: false,
    hasSessionToken: false,
  });
  expect(() => loadRunnerTranscriptS3(home)).toThrow();
});

test("objects written before a storage change still read back", async () => {
  const before = loadRunnerTranscriptStores(home);
  const bytes = new TextEncoder().encode("earlier transcript");
  await before.objects.write("runs/earlier", bytes);
  const body = { ...s3, secretAccessKey: "saved-secret-marker" };
  expect((await call(send("PUT", body))).body.restartRequired).toBe(true);
  const after = loadRunnerTranscriptStores(home);
  expect(after.stores).toHaveLength(2);
  expect(Buffer.from(await after.stores[0]!.read("runs/earlier")).toString()).toBe(
    "earlier transcript",
  );
  expect((await call(send("PUT", { kind: "local" }))).body.restartRequired).toBe(false);
});

test("the check writes, reads and deletes one object and reports an S3 failure", async () => {
  const fake = createFakeRunnerTranscriptObjects();
  const body = { ...s3, secretAccessKey: "top-secret" };
  expect(await call(send("POST", body, "/check"), { objects: () => fake })).toEqual({
    status: 200,
    body: { ok: true },
  });
  expect(fake.writes).toHaveLength(1);
  expect(fake.deletes).toEqual(fake.writes);
  expect(fake.objects.size).toBe(0);
  const failing = {
    ...fake,
    write: async () => {
      throw new Error("Access Denied");
    },
  };
  expect((await call(send("POST", body, "/check"), { objects: () => failing })).body).toEqual({
    ok: false,
    error: "Access Denied",
  });
  expect((await call(send("GET"))).body.source).toBe("default");
  expect((await call(send("POST", undefined, "/check"))).status).toBe(400);
  expect((await call(send("POST", { ...s3 }, "/check"))).body.error).toContain("secretAccessKey");
  expect(audits).toEqual([]);
});

test("members, a missing CSRF token and invalid values are refused", async () => {
  for (const method of ["GET", "PUT", "POST"])
    expect(
      (
        await call(send(method, { kind: "local" }, method === "POST" ? "/check" : ""), {
          role: "member",
        })
      ).status,
    ).toBe(403);
  const noCsrf = new Request(url, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: '{"kind":"local"}',
  });
  expect((await call(noCsrf)).status).toBe(403);
  const invalid = await call(send("PUT", { ...s3, bucket: "Bad Bucket", secretAccessKey: "x" }));
  expect(invalid).toEqual({ status: 400, body: { error: "Invalid storage settings: bucket." } });
  expect((await call(send("GET"))).body.source).toBe("default");
  expect(audits).toEqual([]);
});

describePglite((connect) => {
  test("Closeout log retention defaults to 14 days and saves without touching storage", async () => {
    const { db: store, close } = await connect();
    cleanup.push(close);
    expect((await call(send("GET"), { store })).body.closeoutLogRetentionDays).toBe(14);
    const put = await call(send("PUT", { closeoutLogRetentionDays: 0 }), { store });
    expect(put).toMatchObject({ status: 200, body: { closeoutLogRetentionDays: 0 } });
    expect((await call(send("GET"), { store })).body).toMatchObject({
      source: "default",
      closeoutLogRetentionDays: 0,
    });
    for (const days of [-1, 1.5, "7", 3651])
      expect((await call(send("PUT", { closeoutLogRetentionDays: days }), { store })).status).toBe(
        400,
      );
    expect(audits).toEqual(["settings.storage: Set Closeout log retention: keep forever"]);
  });
});

describePglite((connect) => {
  test("deleting copies that are on the pull request is off until an admin turns it on", async () => {
    const { db: store, close } = await connect();
    cleanup.push(close);
    expect((await call(send("GET"), { store })).body.deleteUploadedEvidence).toBe(false);
    const put = (value: unknown, more = {}) =>
      call(send("PUT", { deleteUploadedEvidence: value }), { store, ...more });
    expect((await put(true, { role: "member" })).status).toBe(403);
    for (const value of ["true", 1, null]) expect((await put(value)).status).toBe(400);
    expect((await call(send("GET"), { store })).body.deleteUploadedEvidence).toBe(false);
    expect(audits).toEqual([]);

    expect(await put(true)).toMatchObject({
      status: 200,
      body: { source: "default", deleteUploadedEvidence: true, closeoutLogRetentionDays: 14 },
    });
    expect((await put(true)).status).toBe(200);
    expect((await put(false)).body.deleteUploadedEvidence).toBe(false);
    expect(audits).toEqual([
      "settings.storage: Delete copies that are on the pull request: on",
      "settings.storage: Delete copies that are on the pull request: off",
    ]);
  });
});

describePglite((connect) => {
  test("invalid storage keeps retention; env-set storage is refused while retention saves", async () => {
    const { db: store, close } = await connect();
    cleanup.push(close);
    expect(
      (
        await call(send("PUT", { ...s3, bucket: "Bad Bucket", closeoutLogRetentionDays: 0 }), {
          store,
        })
      ).status,
    ).toBe(400);
    expect((await call(send("GET"), { store })).body.closeoutLogRetentionDays).toBe(14);
    process.env.PAWS_S3_BUCKET = "env-bucket";
    process.env.PAWS_S3_SECRET_ACCESS_KEY = "env-secret";
    expect(
      (await call(send("PUT", { kind: "local", closeoutLogRetentionDays: 0 }), { store })).status,
    ).toBe(409);
    expect((await call(send("GET"), { store })).body.closeoutLogRetentionDays).toBe(0);
    expect(audits).toEqual(["settings.storage: Set Closeout log retention: keep forever"]);
    expect((await call(send("PUT", { closeoutLogRetentionDays: 0 }), { store })).status).toBe(200);
  });
});

test("http endpoints must be on loopback, an admin network or the active plugin network", async () => {
  const put = (endpoint: string) =>
    call(send("PUT", { ...s3, endpoint, secretAccessKey: "secret-marker" }));
  expect((await put(`http://rustfs.${testTailnet}:9000`)).status).toBe(400);
  testNetwork({}, home);
  for (const endpoint of [
    "http://10.8.0.12:9000",
    "http://s3.wg.internal:9000",
    "http://localhost:9000",
    "http://127.0.0.1:9000",
    "http://[::1]:9000",
    "http://100.91.7.127:9000",
    `http://rustfs.${testTailnet}:9000`,
  ])
    expect((await put(endpoint)).status).toBe(200);
  for (const endpoint of [
    "http://objects.example.invalid",
    "http://10.0.0.5:9000",
    "http://100.128.0.1",
  ])
    expect(await put(endpoint)).toEqual({
      status: 400,
      body: {
        error: "The endpoint must use https, or http on localhost or a private network you listed.",
      },
    });
});
