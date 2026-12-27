import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, readdir, symlink, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { insertQueuedItem, type Db } from "../src/db";
import { createLinearArtifactReader, importLinearUploadManifests } from "../src/loop";
import {
  createFakeRunFileObjects,
  RUN_FILE_CHUNK_BYTES,
  withSealedRunFileObjects,
  type RunFileObjects,
} from "../src/run-files";
import { openSecret, saveSecret } from "../src/credentials";
import { handleStatusRequest } from "../src/dashboard";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const URL = "https://uploads.linear.app/workspace/proof.png";
const SIGNED = "https://storage.example/upload?signature=private-secret";
const bytes = new TextEncoder().encode("snapshot bytes");
const ID = "2f0c1b4e-6d1a-4c55-9a59-1c7a3f0f9e21";

/* Why: An artifact an older Paws published, with its snapshot on this host or in shared storage. */
async function setup(objects?: RunFileObjects, content: Uint8Array = bytes) {
  const { db, close } = await tempStore();
  await insertQueuedItem(db, { id: "item" });
  const secretsDir = join(tempHome(), "secrets");
  const directory = join(secretsDir, "linear-artifacts");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(secretsDir, 0o700);
  const objectKey = objects ? `linear-artifacts/${ID}` : null;
  if (objects)
    for (let n = 0; n * RUN_FILE_CHUNK_BYTES < content.byteLength; n++)
      await objects.write(
        `${objectKey}/${n}`,
        content.subarray(n * RUN_FILE_CHUNK_BYTES, (n + 1) * RUN_FILE_CHUNK_BYTES),
      );
  else await writeFile(join(directory, `${ID}.bytes`), content, { mode: 0o600 });
  await seed(db, (q) =>
    q.orm.insert(q.t.linearArtifact).values({
      id: ID,
      itemId: "item",
      runId: "run-1",
      path: "proof.png",
      displayName: "proof.png",
      mimeType: "image/png",
      sizeBytes: content.byteLength,
      sha256: createHash("sha256").update(content).digest("hex"),
      state: "failed",
      assetUrl: null,
      objectKey,
      createdAt: 1,
    }),
  );
  return { db, close, secretsDir, directory };
}

test("artifact reads return the private snapshot rather than mutable bytes", async () => {
  const env = await setup();
  const read = createLinearArtifactReader({ store: env.db, secretsDir: env.secretsDir });
  expect(await read(ID)).toEqual({ bytes, displayName: "proof.png", mimeType: "image/png" });
  expect(await read("../../secrets")).toBeNull();
  expect(await read(crypto.randomUUID())).toBeNull();
  const path = join(env.directory, `${ID}.bytes`);
  await writeFile(path, new Uint8Array(bytes.length));
  await expect(read(ID)).rejects.toThrow("integrity");
  await writeFile(path, bytes);
  await chmod(path, 0o644);
  await expect(read(ID)).rejects.toThrow("invalid");
  await chmod(path, 0o600);
  expect((await read(ID))?.bytes).toEqual(bytes);
  await unlink(path);
  const elsewhere = join(env.directory, "elsewhere");
  await writeFile(elsewhere, bytes, { mode: 0o600 });
  await symlink(elsewhere, path);
  await expect(read(ID)).rejects.toThrow();
  await unlink(path);
  await expect(read(ID)).rejects.toThrow(
    `Artifact ${ID} snapshot is missing from local storage under secrets/linear-artifacts on this host.`,
  );
  await env.close();
});

async function plaintext(dir: string): Promise<string> {
  const names = await readdir(dir, { recursive: true });
  return (
    await Promise.all(names.map((name) => readFile(join(dir, name), "utf8").catch(() => "")))
  ).join("\n");
}

async function uploadState(db: Db) {
  return await db.run(function* (q) {
    const uploads = yield* q.all(q.orm.select().from(q.t.linearArtifactUpload));
    const grants = yield* q.all(q.orm.select().from(q.t.linearArtifactUploadGrant));
    return { uploads, grants };
  });
}

test.each([false, true])(
  "startup imports a legacy manifest into Postgres with its grant sealed, grant in a secret file: %s",
  async (separateGrant) => {
    const env = await setup();
    const legacy = { filename: "proof.png", contentType: "image/png", size: bytes.length };
    const grant = { uploadUrl: SIGNED, headers: [] };
    const grantPath = join(env.secretsDir, `linear-upload-${ID}`);
    if (separateGrant) await saveSecret(grantPath, JSON.stringify(grant));
    const manifest = join(env.directory, `${ID}.upload`);
    await writeFile(
      manifest,
      JSON.stringify({ ...legacy, assetUrl: URL, ...(separateGrant ? {} : grant) }),
      { mode: 0o600 },
    );
    expect(await importLinearUploadManifests(env.db, env.secretsDir)).toBe(1);
    expect(await importLinearUploadManifests(env.db, env.secretsDir)).toBe(0);
    expect(existsSync(manifest)).toBe(false);
    expect(existsSync(grantPath)).toBe(false);
    expect(await plaintext(env.secretsDir)).not.toContain("private-secret");
    const state = await uploadState(env.db);
    expect(state.uploads).toEqual([
      {
        artifactId: ID,
        assetUrl: URL,
        expiresAt: expect.any(Number),
        preparedAt: expect.any(Number),
      },
    ]);
    expect(state.grants.map((row) => row.artifactId)).toEqual([ID]);
    expect(JSON.stringify(state)).not.toContain("private-secret");
    expect(
      JSON.parse(openSecret(env.secretsDir, `linear-upload-${ID}`, state.grants[0]!.sealed)),
    ).toEqual(grant);
    await env.close();
  },
);

test("startup keeps a legacy manifest without an asset URL and its grant, and stores nothing", async () => {
  const env = await setup();
  const grantPath = join(env.secretsDir, `linear-upload-${ID}`);
  await saveSecret(grantPath, JSON.stringify({ uploadUrl: SIGNED, headers: [] }));
  const manifest = join(env.directory, `${ID}.upload`);
  await writeFile(manifest, JSON.stringify({ filename: "proof.png" }), { mode: 0o600 });
  expect(await importLinearUploadManifests(env.db, env.secretsDir)).toBe(0);
  expect(existsSync(manifest)).toBe(true);
  expect(existsSync(grantPath)).toBe(true);
  expect(await uploadState(env.db)).toEqual({ uploads: [], grants: [] });
  await env.close();
});

function sharedObjects() {
  const raw = createFakeRunFileObjects();
  return { raw, objects: withSealedRunFileObjects(raw, Buffer.alloc(32, 7)) };
}

test("a file in shared storage downloads from another host", async () => {
  const shared = sharedObjects();
  const env = await setup(shared.objects);
  const read = createLinearArtifactReader({
    store: env.db,
    secretsDir: join(tempHome(), "secrets"),
    objects: () => shared.objects,
  });
  expect(await read(ID)).toEqual({ bytes, displayName: "proof.png", mimeType: "image/png" });
  const response = (await handleStatusRequest(
    new Request(`http://127.0.0.1:8787/api/linear/artifacts/${ID}?download=1`, {
      headers: { origin: "http://127.0.0.1:8787" },
    }),
    { readLinearArtifact: read },
  ))!;
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(response.headers.get("content-disposition")).toContain('filename="proof.png"');
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  await env.close();
});

test("large snapshots in shared storage read back whole from their chunks", async () => {
  const shared = sharedObjects();
  const large = new Uint8Array(1_300_000).map((_, n) => n % 251);
  const env = await setup(shared.objects, large);
  expect(shared.raw.writes).toHaveLength(3);
  const read = createLinearArtifactReader({
    store: env.db,
    secretsDir: env.secretsDir,
    objects: () => shared.objects,
  });
  expect((await read(ID))?.bytes).toEqual(large);
  await env.close();
});

test("a missing shared object is reported, and reads refuse an altered one", async () => {
  const shared = sharedObjects();
  const env = await setup(shared.objects);
  const read = createLinearArtifactReader({
    store: env.db,
    secretsDir: env.secretsDir,
    objects: () => shared.objects,
  });
  const stored = shared.raw.objects.get(`linear-artifacts/${ID}/0`)!;
  stored[stored.length - 1]! ^= 1;
  await expect(read(ID)).rejects.toThrow("authenticate");
  await expect(
    createLinearArtifactReader({ store: env.db, secretsDir: env.secretsDir })(ID),
  ).rejects.toThrow("no shared storage configured");
  shared.raw.objects.clear();
  await expect(read(ID)).rejects.toThrow(
    `Artifact ${ID} snapshot is missing from shared storage at linear-artifacts/${ID}. Publishing the same file again restores it.`,
  );
  await env.close();
});
