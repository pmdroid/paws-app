import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { decodeSecretEnvelope } from "../src/credentials";
import {
  SHARED_KEY_CHECK_FILE,
  SharedStorageError,
  localStorageNote,
  requireSharedSettings,
  storageModeOf,
} from "../src/shared-storage";
import { FAKE_S3_SECRET, startFakeS3 } from "./fake-s3";
import { tempHome } from "./helpers";
import { pgliteServer } from "./pglite";

const ROOT = new URL("..", import.meta.url).pathname;
const KEY_CHECK_OBJECT = "paws/shared/key-check";
const STRIPPED =
  /^(LINEAR_|PAWS_S3_|PAWS_SECRET_KEY$|PAWS_DATABASE_URL$|PAWS_STORAGE$|PAWS_ROLE$|PAWS_EXECUTION$|PAWS_PUBLIC_URL$)/;

type Env = Record<string, string | undefined>;

function spawnPaws(home: string, env: Env) {
  const merged: Env = {};
  for (const [name, value] of Object.entries(process.env))
    if (!STRIPPED.test(name)) merged[name] = value;
  Object.assign(merged, {
    PAWS_HOME: home,
    PAWS_PORT: "0",
    PAWS_HOST: "127.0.0.1",
  });
  for (const [name, value] of Object.entries(env))
    if (value === undefined) delete merged[name];
    else merged[name] = value;
  const proc = Bun.spawn(["bun", "src/index.ts"], {
    cwd: ROOT,
    env: merged,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  running.push(proc);
  return proc;
}

type Spawned = Bun.Subprocess<"ignore", "pipe", "pipe">;
const running: Spawned[] = [];

async function ready(proc: Spawned): Promise<string> {
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const match = /paws ready · (http:\/\/127\.0\.0\.1:\d+)/.exec(text);
    if (match) {
      reader.releaseLock();
      return match[1]!;
    }
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value);
  }
  throw new Error(`Paws did not print ready: ${text}${await new Response(proc.stderr).text()}`);
}

async function refused(proc: Spawned): Promise<string> {
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  expect(stdout).not.toContain("paws ready");
  expect(code).toBe(1);
  return stderr;
}

function openSharedObject(secretKey: string, name: string, sealed: Uint8Array): string {
  const subkey = Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(secretKey, "base64"),
      Buffer.alloc(0),
      "paws-shared-objects",
      32,
    ),
  );
  const bytes = Buffer.from(sealed);
  const decipher = createDecipheriv("aes-256-gcm", subkey, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(`${name}|0|0|`));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString();
}

describe("shared storage", () => {
  const s3 = startFakeS3();
  const key = randomBytes(32).toString("base64");
  let database: Awaited<ReturnType<typeof pgliteServer>>;
  const shared = (env: Env = {}): Env => ({
    ...s3.env,
    PAWS_DATABASE_URL: database.url,
    PAWS_SECRET_KEY: key,
    PAWS_STORAGE: "shared",
    ...env,
  });
  const noS3 = () => Object.fromEntries(Object.keys(s3.env).map((name) => [name, undefined]));
  const keyCheckRow = () =>
    database.store.run((q) =>
      q.one(
        q.orm
          .select({ ciphertext: q.t.secret.ciphertext })
          .from(q.t.secret)
          .where(eq(q.t.secret.name, SHARED_KEY_CHECK_FILE)),
      ),
    );

  beforeAll(async () => {
    database = await pgliteServer();
  });
  afterEach(() => {
    for (const proc of running.splice(0)) proc.kill("SIGKILL");
  });
  afterAll(async () => {
    await database.close();
    s3.stop();
  });

  test("shared storage is chosen only by PAWS_STORAGE, for every role", () => {
    expect(storageModeOf({})).toBe("local");
    expect(storageModeOf({ PAWS_STORAGE: "local" })).toBe("local");
    expect(storageModeOf({ PAWS_STORAGE: "shared" })).toBe("shared");
    expect(localStorageNote("all")).toBeNull();
    expect(localStorageNote("worker")).toContain("Set PAWS_STORAGE=shared");
    expect(() => storageModeOf({ PAWS_STORAGE: "disk" })).toThrow(
      "PAWS_STORAGE must be local or shared, got disk.",
    );
  });

  test("the key check reads the process environment and never writes it", () => {
    const before = process.env.PAWS_SECRET_KEY;
    const url = "postgres://paws@127.0.0.1:5432/paws";
    try {
      delete process.env.PAWS_SECRET_KEY;
      expect(() => requireSharedSettings({ PAWS_SECRET_KEY: key }, url)).toThrow(
        "Shared storage reads PAWS_SECRET_KEY from the process environment",
      );
      expect(process.env.PAWS_SECRET_KEY).toBeUndefined();
      process.env.PAWS_SECRET_KEY = randomBytes(32).toString("base64");
      expect(() => requireSharedSettings({ PAWS_SECRET_KEY: key }, url)).toThrow(
        SharedStorageError,
      );
      process.env.PAWS_SECRET_KEY = key;
      expect(() => requireSharedSettings({ PAWS_SECRET_KEY: key }, url)).not.toThrow();
    } finally {
      if (before === undefined) delete process.env.PAWS_SECRET_KEY;
      else process.env.PAWS_SECRET_KEY = before;
    }
  });

  test("two instances with empty homes decrypt the same secret and the same object", async () => {
    const webHome = tempHome();
    const workerHome = tempHome();
    await ready(spawnPaws(webHome, shared({ PAWS_ROLE: "web" })));
    const row = await keyCheckRow();
    expect(row).not.toBeNull();
    const written = s3.objects.get(KEY_CHECK_OBJECT);
    expect(written).toBeDefined();
    expect(Buffer.from(written!).toString("latin1")).not.toContain("paws shared key check");

    await ready(spawnPaws(workerHome, shared({ PAWS_ROLE: "worker" })));
    expect(await keyCheckRow()).toEqual(row);
    expect(s3.objects.get(KEY_CHECK_OBJECT)).toEqual(written!);

    expect(
      decodeSecretEnvelope(SHARED_KEY_CHECK_FILE, row!.ciphertext, Buffer.from(key, "base64")),
    ).toBe("paws shared key check v1");
    expect(openSharedObject(key, "key-check", written!)).toBe("paws shared key check v1");
    for (const home of [webHome, workerHome]) {
      expect(existsSync(join(home, "secrets", ".envelope-key"))).toBe(false);
      expect(existsSync(join(home, "pglite"))).toBe(false);
    }
    expect([...s3.objects.keys()].filter((name) => name.includes("storage-check"))).toEqual([]);
  });

  test("a different key is refused without saying the key", async () => {
    await ready(spawnPaws(tempHome(), shared({ PAWS_ROLE: "web" })));
    const other = randomBytes(32).toString("base64");
    const output = await refused(
      spawnPaws(tempHome(), shared({ PAWS_ROLE: "worker", PAWS_SECRET_KEY: other })),
    );
    expect(output).toContain("PAWS_SECRET_KEY does not decrypt the secrets in the database");
    expect(output).toContain("base64 < ~/.paws/secrets/.envelope-key");
    expect(output).not.toContain(other);
    expect(output).not.toContain(key);
  });

  test("a bucket sealed by another deployment's key is refused", async () => {
    await ready(spawnPaws(tempHome(), shared({ PAWS_ROLE: "web" })));
    const fresh = await pgliteServer();
    try {
      const other = randomBytes(32).toString("base64");
      const output = await refused(
        spawnPaws(
          tempHome(),
          shared({ PAWS_ROLE: "worker", PAWS_SECRET_KEY: other, PAWS_DATABASE_URL: fresh.url }),
        ),
      );
      expect(output).toContain(`PAWS_SECRET_KEY does not decrypt ${KEY_CHECK_OBJECT}`);
      expect(output).not.toContain(other);
    } finally {
      await fresh.close();
    }
  });

  test("a failed read of the key-check object is reported as the bucket, not the key", async () => {
    await ready(spawnPaws(tempHome(), shared({ PAWS_ROLE: "web" })));
    /* Invariant: One GET fails and the next would succeed: the failure must not be blamed on the
     * key.
     */
    s3.failingReads.set(KEY_CHECK_OBJECT, 1);
    try {
      const output = await refused(spawnPaws(tempHome(), shared({ PAWS_ROLE: "worker" })));
      expect(output).toContain("Paws could not write, read and delete a test object");
      expect(output).not.toContain("does not decrypt");
    } finally {
      s3.failingReads.delete(KEY_CHECK_OBJECT);
    }
  });

  test("missing settings are refused before a local key or PGlite takes over", async () => {
    const noKeyHome = tempHome();
    expect(
      await refused(spawnPaws(noKeyHome, shared({ PAWS_ROLE: "web", PAWS_SECRET_KEY: undefined }))),
    ).toContain("Shared storage needs PAWS_SECRET_KEY");
    expect(existsSync(join(noKeyHome, "secrets", ".envelope-key"))).toBe(false);

    const noDatabaseHome = tempHome();
    expect(
      await refused(
        spawnPaws(noDatabaseHome, shared({ PAWS_ROLE: "worker", PAWS_DATABASE_URL: undefined })),
      ),
    ).toContain("Shared storage needs PAWS_DATABASE_URL");
    expect(existsSync(join(noDatabaseHome, "pglite"))).toBe(false);

    expect(
      await refused(spawnPaws(tempHome(), shared({ PAWS_ROLE: "web", PAWS_SECRET_KEY: "short" }))),
    ).toContain("PAWS_SECRET_KEY must be 32 bytes in base64.");

    const noBucket = Object.fromEntries(Object.keys(s3.env).map((name) => [name, undefined]));
    expect(
      await refused(spawnPaws(tempHome(), shared({ PAWS_ROLE: "worker", ...noBucket }))),
    ).toContain("Shared storage needs an S3-compatible bucket");
  });

  test("a worker without PAWS_STORAGE keeps starting in local mode, as before", async () => {
    await ready(
      spawnPaws(tempHome(), shared({ PAWS_ROLE: "worker", PAWS_STORAGE: undefined, ...noS3() })),
    );
  });

  test("an unreachable bucket is refused with the credentials redacted", async () => {
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = closed.port;
    await closed.stop(true);
    const output = await refused(
      spawnPaws(
        tempHome(),
        shared({ PAWS_ROLE: "worker", PAWS_S3_ENDPOINT: `http://127.0.0.1:${port}` }),
      ),
    );
    expect(output).toContain(
      `Paws could not write, read and delete a test object in bucket ${s3.env.PAWS_S3_BUCKET} at 127.0.0.1:${port}`,
    );
    expect(output).not.toContain(FAKE_S3_SECRET);
    expect(output).not.toContain(key);
  });

  test("a single instance in shared mode follows the same rules", async () => {
    expect(
      await refused(
        spawnPaws(tempHome(), shared({ PAWS_STORAGE: "shared", PAWS_SECRET_KEY: undefined })),
      ),
    ).toContain("Shared storage needs PAWS_SECRET_KEY");
    const home = tempHome();
    await ready(spawnPaws(home, shared({ PAWS_STORAGE: "shared" })));
    expect(existsSync(join(home, "secrets", ".envelope-key"))).toBe(false);
  });
});
