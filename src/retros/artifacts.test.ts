import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRetro, retroArtifact, saveRetroSettingsRevision, type Db } from "../db";
import {
  createFakeRunFileObjects,
  RUN_FILE_CHUNK_BYTES,
  withSealedRunFileObjects,
} from "../run-files";
import {
  createLocalRetroArtifactObjects,
  createRetroArtifacts,
  createSharedRetroArtifactObjects,
  RetroArtifactConflictError,
  type RetroArtifactObjects,
} from "./index";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

const closes: (() => Promise<void>)[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const text = (value: string) => new TextEncoder().encode(value);

async function store() {
  const { db, close } = await tempStore();
  closes.push(close);
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: 0 }),
  );
  const { revision } = await saveRetroSettingsRevision(db, {
    workspaceId: "ws",
    prompt: "Review {{digest}}",
    agentProfile: { agent: "codex" },
    repositories: ["acme/app"],
    outputLimits: {},
    executionLimits: {},
    schedule: {},
    createdBy: "admin",
    now: 1,
  });
  await createRetro(db, {
    id: "r1",
    workspaceId: "ws",
    windowStart: 0,
    windowEnd: 10,
    origin: "manual",
    settingsRevision: revision,
    now: 10,
  });
  return db;
}

function bucket() {
  const raw = createFakeRunFileObjects();
  const key = randomBytes(32);
  return { raw, host: () => createSharedRetroArtifactObjects(withSealedRunFileObjects(raw, key)) };
}

const writeDigest = (db: Db, objects: RetroArtifactObjects, bytes: Uint8Array) =>
  createRetroArtifacts({ store: db, objects }).write({
    retroId: "r1",
    kind: "digest",
    bytes,
    now: 11,
  });

describe("shared retro artifacts", () => {
  test("a second host reads bytes the first wrote, sealed and split into pieces", async () => {
    const db = await store();
    const shared = bucket();
    const bytes = randomBytes(RUN_FILE_CHUNK_BYTES * 2 + 17);
    const record = await writeDigest(db, shared.host(), bytes);
    expect(record).toMatchObject({ sha256: sha256(bytes), sizeBytes: bytes.length });
    expect([...shared.raw.objects.keys()].sort()).toEqual(
      [0, 1, 2].map((index) => `retros/r1.digest.${sha256(bytes)}/${index}`),
    );
    for (const sealed of shared.raw.objects.values())
      expect(Buffer.from(sealed).includes(bytes.subarray(0, 64))).toBe(false);

    const fresh = createRetroArtifacts({ store: db, objects: shared.host() });
    const read = await fresh.read("r1", "digest");
    expect(read.ok && Buffer.from(read.bytes).equals(bytes)).toBe(true);
    expect(await fresh.state("r1", "digest")).toBe("stored");
    expect(await fresh.read("r1", "report")).toEqual({ ok: false, reason: "unrecorded" });
  });

  test("an identical retry restores missing bytes and a different digest is refused", async () => {
    const db = await store();
    const shared = bucket();
    const bytes = text("digest r1");
    const record = await writeDigest(db, shared.host(), bytes);
    shared.raw.objects.clear();
    const replacement = createRetroArtifacts({ store: db, objects: shared.host() });
    expect(await replacement.read("r1", "digest")).toEqual({
      ok: false,
      reason: "missing_artifact",
    });
    expect(await replacement.state("r1", "digest")).toBe("unavailable");

    expect(await writeDigest(db, shared.host(), bytes)).toEqual(record);
    const restored = await replacement.read("r1", "digest");
    expect(restored.ok && new TextDecoder().decode(restored.bytes)).toBe("digest r1");

    await expect(writeDigest(db, shared.host(), text("other"))).rejects.toBeInstanceOf(
      RetroArtifactConflictError,
    );
    expect(await retroArtifact(db, "r1", "digest")).toEqual(record);
  });

  test("an interrupted upload records nothing, and a retry completes it", async () => {
    const db = await store();
    const shared = bucket();
    const bytes = randomBytes(RUN_FILE_CHUNK_BYTES + 5);
    let writes = 0;
    const failing = withSealedRunFileObjects(
      {
        ...shared.raw,
        write: async (name, sealed) => {
          if (++writes === 2) throw new Error("connection reset");
          await shared.raw.write(name, sealed);
        },
      },
      randomBytes(32),
    );
    await expect(writeDigest(db, createSharedRetroArtifactObjects(failing), bytes)).rejects.toThrow(
      "connection reset",
    );
    expect(shared.raw.objects.size).toBe(1);
    const reader = createRetroArtifacts({ store: db, objects: shared.host() });
    expect(await reader.read("r1", "digest")).toEqual({ ok: false, reason: "unrecorded" });

    await writeDigest(db, shared.host(), bytes);
    const read = await reader.read("r1", "digest");
    expect(read.ok && Buffer.from(read.bytes).equals(bytes)).toBe(true);
  });

  test("a damaged, truncated or swapped piece is never returned and a retry repairs it", async () => {
    const db = await store();
    const shared = bucket();
    const bytes = randomBytes(RUN_FILE_CHUNK_BYTES + 5);
    await writeDigest(db, shared.host(), bytes);
    const reader = createRetroArtifacts({ store: db, objects: shared.host() });
    const [first, second] = [...shared.raw.objects.keys()].sort();
    const original = new Map(shared.raw.objects);
    const damage: ((objects: Map<string, Uint8Array>) => void)[] = [
      (objects) => {
        const flipped = new Uint8Array(objects.get(first!)!);
        flipped[40]! ^= 1;
        objects.set(first!, flipped);
      },
      (objects) => objects.set(second!, objects.get(second!)!.subarray(0, 20)),
      (objects) => {
        const one = objects.get(first!)!;
        objects.set(first!, objects.get(second!)!);
        objects.set(second!, one);
      },
    ];
    for (const change of damage) {
      shared.raw.objects.clear();
      for (const [name, sealed] of original) shared.raw.objects.set(name, sealed);
      change(shared.raw.objects);
      expect(await reader.read("r1", "digest")).toEqual({ ok: false, reason: "unreadable" });
      await writeDigest(db, shared.host(), bytes);
      const read = await reader.read("r1", "digest");
      expect(read.ok && Buffer.from(read.bytes).equals(bytes)).toBe(true);
    }
  });

  test("two concurrent identical writes record one row and both succeed", async () => {
    const db = await store();
    const shared = bucket();
    const bytes = randomBytes(RUN_FILE_CHUNK_BYTES + 5);
    const [a, b] = await Promise.all([
      writeDigest(db, shared.host(), bytes),
      writeDigest(db, shared.host(), bytes),
    ]);
    expect(a).toEqual(b);
    const rows = await db.run((q) => q.all(q.orm.select().from(q.t.retroArtifact)));
    expect(rows).toHaveLength(1);
    const read = await createRetroArtifacts({ store: db, objects: shared.host() }).read(
      "r1",
      "digest",
    );
    expect(read.ok && Buffer.from(read.bytes).equals(bytes)).toBe(true);
  });

  test("a concurrent write with different bytes leaves one digest and refuses the other", async () => {
    const db = await store();
    const shared = bucket();
    const settled = await Promise.allSettled([
      writeDigest(db, shared.host(), text("one")),
      writeDigest(db, shared.host(), text("two")),
    ]);
    expect(settled.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const kept = (await retroArtifact(db, "r1", "digest"))!;
    const read = await createRetroArtifacts({ store: db, objects: shared.host() }).read(
      "r1",
      "digest",
    );
    expect(read.ok && sha256(read.bytes)).toBe(kept.sha256);
  });
});

describe("local retro artifacts", () => {
  test("files are private, checked against their hash and repaired by an identical retry", async () => {
    const db = await store();
    const root = join(mkdtempSync(join(tmpdir(), "paws-retro-artifacts-")), "retros");
    roots.push(join(root, ".."));
    const objects = createLocalRetroArtifactObjects(root);
    const artifacts = createRetroArtifacts({ store: db, objects });
    const record = await writeDigest(db, objects, text("digest r1"));
    const path = join(root, record.fileName);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(root)).toEqual([record.fileName]);

    writeFileSync(path, "tampered");
    expect(await artifacts.read("r1", "digest")).toEqual({ ok: false, reason: "hash_mismatch" });
    unlinkSync(path);
    expect(await artifacts.read("r1", "digest")).toEqual({
      ok: false,
      reason: "missing_artifact",
    });
    expect(await artifacts.state("r1", "digest")).toBe("unavailable");
    await writeDigest(db, objects, text("digest r1"));
    expect((await artifacts.read("r1", "digest")).ok).toBe(true);
    expect(readdirSync(root)).toEqual([record.fileName]);
  });
});
