import { afterEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createRetro,
  getArtifactSteps,
  getRetro,
  insertQueuedItem,
  listArtifacts,
  markArtifact,
  recordRetroArtifactSteps,
  saveArtifact,
  saveRetroSettingsRevision,
  storeArtifactObjectSteps,
  type Db,
  type RetroArtifactKind,
} from "../src/db";
import { createLinearFileTransfer } from "../src/linear";
import {
  backfillLinearSnapshots,
  createLinearArtifactPublisher,
  createLinearArtifactReader,
} from "../src/loop";
import { createRetroArtifacts, createSharedRetroArtifactObjects } from "../src/retros";
import {
  createFakeRunFileObjects,
  withSealedRunFileObjects,
  type RunFileObjects,
} from "../src/run-files";
import {
  backfillSharedStorage,
  formatStorageBackfillReport,
  storageBackfillComplete,
} from "../src/storage-backfill";
import { storageBackfillMain } from "../src/index";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const ASSET = "https://uploads.linear.app/workspace/pending.png";
const SIGNED = "https://storage.example/upload?signature=private-secret";
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const LOCAL = id(1);
const PENDING = id(2);
const SHARED = id(3);
const CORRUPT = id(4);
const MISSING = id(5);
const UNREADABLE_MANIFEST = id(6);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const text = (value: string) => new TextEncoder().encode(value);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function useSharedKey() {
  const previous = process.env.PAWS_SECRET_KEY;
  process.env.PAWS_SECRET_KEY = randomBytes(32).toString("base64");
  cleanups.push(() => {
    if (previous === undefined) delete process.env.PAWS_SECRET_KEY;
    else process.env.PAWS_SECRET_KEY = previous;
  });
}

async function originalHost() {
  useSharedKey();
  const { db, close } = await tempStore();
  cleanups.push(close);
  const home = tempHome();
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const secretsDir = join(home, "secrets");
  const snapshots = join(secretsDir, "linear-artifacts");
  mkdirSync(snapshots, { recursive: true, mode: 0o700 });
  const raw = createFakeRunFileObjects();
  const bucket = withSealedRunFileObjects(raw, randomBytes(32));
  await insertQueuedItem(db, { id: "item", sessionKey: "session" });

  const artifact = async (artifactId: string, content: string, local: string | null) => {
    const bytes = text(content);
    await saveArtifact(
      db,
      {
        id: artifactId,
        itemId: "item",
        runId: "run-1",
        path: `${artifactId}.png`,
        displayName: `${artifactId}.png`,
        mimeType: "image/png",
        sizeBytes: bytes.byteLength,
        sha256: sha256(bytes),
        state: "pending",
        assetUrl: null,
      },
      1,
    );
    if (local !== null)
      writeFileSync(join(snapshots, `${artifactId}.bytes`), text(local), { mode: 0o600 });
    return bytes;
  };
  const bytes = {
    local: await artifact(LOCAL, "local-only snapshot", "local-only snapshot"),
    pending: await artifact(PENDING, "pending upload snapshot", "pending upload snapshot"),
    shared: await artifact(SHARED, "already shared snapshot", null),
  };
  await artifact(CORRUPT, "recorded snapshot", "altered snapshot!");
  await artifact(MISSING, "lost snapshot", null);
  await markArtifact(db, LOCAL, "https://uploads.linear.app/workspace/local.png");
  await bucket.write(`linear-artifacts/${SHARED}/0`, bytes.shared);
  await db.run((q) => storeArtifactObjectSteps(q, SHARED, `linear-artifacts/${SHARED}`));
  writeFileSync(
    join(snapshots, `${PENDING}.upload`),
    JSON.stringify({ assetUrl: ASSET, uploadUrl: SIGNED, headers: [] }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(snapshots, `${UNREADABLE_MANIFEST}.upload`),
    JSON.stringify({ filename: "x.png" }),
    { mode: 0o600 },
  );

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
  const retros = join(home, "retros");
  mkdirSync(retros, { recursive: true, mode: 0o700 });
  const retroFile = async (
    retroId: string,
    kind: RetroArtifactKind,
    content: string,
    where: { local?: string; shared?: boolean },
  ) => {
    const recorded = text(content);
    const fileName = `${retroId}.${kind}.${sha256(recorded)}`;
    await db.run((q) =>
      recordRetroArtifactSteps(q, {
        retroId,
        kind,
        sha256: sha256(recorded),
        sizeBytes: recorded.byteLength,
        fileName,
        createdAt: 11,
      }),
    );
    if (where.local !== undefined) writeFileSync(join(retros, fileName), text(where.local));
    if (where.shared) await createSharedRetroArtifactObjects(bucket).write(fileName, recorded);
  };
  for (const [index, retroId] of ["r1", "r2"].entries())
    await createRetro(db, {
      id: retroId,
      workspaceId: "ws",
      windowStart: index * 10,
      windowEnd: index * 10 + 10,
      origin: "manual",
      settingsRevision: revision,
      now: 10,
    });
  const completed: Record<string, string> = {
    digest: "r1 digest",
    manifest: "r1 manifest",
    prompt: "r1 prompt",
    report: "r1 report",
  };
  for (const [kind, content] of Object.entries(completed))
    await retroFile("r1", kind as RetroArtifactKind, content, { local: content });
  await seed(db, (q) =>
    q.orm
      .update(q.t.retro)
      .set({
        state: "published",
        digestSha256: sha256(text(completed.digest!)),
        manifestSha256: sha256(text(completed.manifest!)),
        result: { items: [] },
        resultSha256: sha256(text(completed.report!)),
      })
      .where(eq(q.t.retro.id, "r1")),
  );
  await retroFile("r2", "digest", "r2 digest", {});
  await retroFile("r2", "manifest", "r2 manifest", { local: "r2 manifest, edited" });
  await retroFile("r2", "prompt", "r2 prompt", { shared: true });

  return { db, home, secretsDir, snapshots, retros, raw, bucket, bytes, completed };
}

const expectedReport = (copied: { linear: string[]; retro: string[] }) => ({
  linearSnapshots: {
    copied: copied.linear,
    alreadyShared: [LOCAL, PENDING, SHARED].filter((one) => !copied.linear.includes(one)),
    missing: [MISSING],
    corrupt: [CORRUPT],
    unreadable: [],
    failed: [],
  },
  retroArtifacts: {
    copied: copied.retro,
    alreadyShared: ["r1/digest", "r1/manifest", "r1/prompt", "r1/report", "r2/prompt"].filter(
      (one) => !copied.retro.includes(one),
    ),
    missing: ["r2/digest"],
    corrupt: ["r2/manifest"],
    unreadable: [],
    failed: [],
  },
});

test("a mixed backfill copies local-only files, keeps shared ones and reports the rest by id", async () => {
  const host = await originalHost();
  const report = await backfillSharedStorage({ ...host, store: host.db, objects: host.bucket });
  expect(report).toEqual({
    ...expectedReport({
      linear: [LOCAL, PENDING],
      retro: ["r1/digest", "r1/manifest", "r1/prompt", "r1/report"],
    }),
    linearUploads: { imported: 1, unresolved: [UNREADABLE_MANIFEST] },
  });
  expect(storageBackfillComplete(report)).toBe(false);
  const printed = formatStorageBackfillReport(report);
  expect(printed).toContain("Linear snapshots: 2 copied, 1 already shared, 1 missing, 1 corrupt");
  expect(printed).toContain(`missing ${MISSING}`);
  expect(printed).toContain(`corrupt ${CORRUPT}`);
  expect(printed).toContain(`unresolved ${UNREADABLE_MANIFEST}`);
  expect(printed).toContain("Retro files: 4 copied, 1 already shared, 1 missing, 1 corrupt");
  expect(printed).toContain("missing r2/digest");
  expect(printed).toContain("corrupt r2/manifest");
  for (const secret of [
    "private-secret",
    ASSET,
    "local-only snapshot",
    "altered snapshot!",
    "r1 digest",
    process.env.PAWS_SECRET_KEY!,
  ])
    expect(printed).not.toContain(secret);

  const rows = new Map((await listArtifacts(host.db, "item")).map((row) => [row.id, row]));
  expect(rows.get(LOCAL)?.objectKey).toBe(`linear-artifacts/${LOCAL}`);
  expect(rows.get(PENDING)?.objectKey).toBe(`linear-artifacts/${PENDING}`);
  expect(rows.get(CORRUPT)?.objectKey).toBeNull();
  expect(rows.get(MISSING)?.objectKey).toBeNull();
  expect([...host.raw.objects.keys()].some((key) => key.includes(CORRUPT))).toBe(false);
  expect([...host.raw.objects.keys()].some((key) => key.includes(MISSING))).toBe(false);
  expect(new TextDecoder().decode(await readFile(join(host.snapshots, `${CORRUPT}.bytes`)))).toBe(
    "altered snapshot!",
  );
});

test("an interrupted backfill resumes without rewriting verified objects or touching originals", async () => {
  const host = await originalHost();
  const failing: RunFileObjects = {
    ...host.bucket,
    async write(key, bytes) {
      if (!key.includes(PENDING)) return host.bucket.write(key, bytes);
      host.raw.objects.set(key, bytes.subarray(0, 3));
      throw new Error("connection reset");
    },
  };
  const interrupted = await backfillSharedStorage({ ...host, store: host.db, objects: failing });
  expect(interrupted.linearSnapshots).toMatchObject({ copied: [LOCAL], failed: [PENDING] });
  expect(formatStorageBackfillReport(interrupted)).toContain(`failed ${PENDING}`);
  expect(storageBackfillComplete(interrupted)).toBe(false);
  expect((await host.db.run((q) => getArtifactSteps(q, LOCAL)))?.objectKey).toBe(
    `linear-artifacts/${LOCAL}`,
  );
  expect((await host.db.run((q) => getArtifactSteps(q, PENDING)))?.objectKey).toBeNull();
  const firstWrites = [...host.raw.writes];

  const report = await backfillSharedStorage({ ...host, store: host.db, objects: host.bucket });
  expect(report).toEqual({
    ...expectedReport({ linear: [PENDING], retro: [] }),
    linearUploads: { imported: 0, unresolved: [UNREADABLE_MANIFEST] },
  });
  expect(host.raw.writes.slice(0, firstWrites.length)).toEqual(firstWrites);
  expect(host.raw.writes.slice(firstWrites.length).some((key) => key.includes(LOCAL))).toBe(false);

  const again = await backfillSharedStorage({ ...host, store: host.db, objects: host.bucket });
  expect(again).toEqual({
    ...expectedReport({ linear: [], retro: [] }),
    linearUploads: { imported: 0, unresolved: [UNREADABLE_MANIFEST] },
  });
  for (const kept of [LOCAL, PENDING, CORRUPT])
    expect(existsSync(join(host.snapshots, `${kept}.bytes`))).toBe(true);
  expect(existsSync(join(host.snapshots, `${MISSING}.bytes`))).toBe(false);
  expect([...host.raw.objects.keys()].some((key) => key.includes(MISSING))).toBe(false);
  expect([...host.raw.objects.keys()].some((key) => key.includes("r2.digest"))).toBe(false);
});

test("a damaged shared copy is replaced from the intact original instead of stopping the run", async () => {
  const host = await originalHost();
  await backfillSharedStorage({ ...host, store: host.db, objects: host.bucket });
  const digestName = `r1.digest.${sha256(text(host.completed.digest!))}`;
  const damaged = [`linear-artifacts/${LOCAL}/0`, `retros/${digestName}/0`];
  for (const key of damaged) {
    expect(host.raw.objects.has(key)).toBe(true);
    host.raw.objects.set(key, host.raw.objects.get(key)!.subarray(0, 5));
  }
  const report = await backfillSharedStorage({ ...host, store: host.db, objects: host.bucket });
  expect(report).toEqual({
    ...expectedReport({ linear: [LOCAL], retro: ["r1/digest"] }),
    linearUploads: { imported: 0, unresolved: [UNREADABLE_MANIFEST] },
  });
  const reader = createRetroArtifacts({
    store: host.db,
    objects: createSharedRetroArtifactObjects(host.bucket),
  });
  expect(await reader.read("r1", "digest")).toMatchObject({ ok: true, bytes: text("r1 digest") });
});

test("a database or bucket error on one snapshot is reported for that file and the rest still copy", async () => {
  const host = await originalHost();
  let recorded = 0;
  const flaky: Db = Object.assign(Object.create(host.db) as Db, {
    run: ((work: Parameters<Db["run"]>[0]) => {
      if (String(work).includes("storeArtifactObjectSteps") && ++recorded === 1)
        return Promise.reject(new Error("connection terminated"));
      return host.db.run(work);
    }) as Db["run"],
  });
  const outage: RunFileObjects = {
    ...host.bucket,
    async read(key) {
      if (key.includes(SHARED)) throw new Error("socket hang up");
      return host.bucket.read(key);
    },
  };
  rmSync(join(host.snapshots, `${LOCAL}.bytes`));
  const empty = id(7);
  await saveArtifact(
    host.db,
    {
      id: empty,
      itemId: "item",
      runId: "run-1",
      path: "empty.png",
      displayName: "empty.png",
      mimeType: "image/png",
      sizeBytes: 0,
      sha256: sha256(new Uint8Array()),
      state: "pending",
      assetUrl: null,
    },
    1,
  );
  writeFileSync(join(host.snapshots, `${empty}.bytes`), new Uint8Array(), { mode: 0o600 });

  const report = await backfillLinearSnapshots({
    store: flaky,
    secretsDir: host.secretsDir,
    objects: outage,
  });
  expect(report).toEqual({
    copied: [empty],
    alreadyShared: [],
    missing: [LOCAL, MISSING],
    corrupt: [CORRUPT],
    unreadable: [],
    failed: [PENDING, SHARED],
  });
  expect((await host.db.run((q) => getArtifactSteps(q, PENDING)))?.objectKey).toBeNull();
  expect((await host.db.run((q) => getArtifactSteps(q, empty)))?.objectKey).toBe(
    `linear-artifacts/${empty}`,
  );
  expect(host.raw.objects.has(`linear-artifacts/${empty}/0`)).toBe(true);

  const rerun = await backfillLinearSnapshots({
    store: host.db,
    secretsDir: host.secretsDir,
    objects: host.bucket,
  });
  expect(rerun).toMatchObject({ copied: [PENDING], alreadyShared: [SHARED, empty], failed: [] });
});

test("an empty home reads every migrated file and finishes the pending upload with the original disk gone", async () => {
  const host = await originalHost();
  await backfillSharedStorage({ ...host, store: host.db, objects: host.bucket });
  rmSync(host.home, { recursive: true, force: true });
  const replacement = tempHome();
  cleanups.push(() => rmSync(replacement, { recursive: true, force: true }));
  const secretsDir = join(replacement, "secrets");
  const objects = () => host.bucket;

  const read = createLinearArtifactReader({ store: host.db, secretsDir, objects });
  for (const [artifactId, bytes] of [
    [LOCAL, host.bytes.local],
    [PENDING, host.bytes.pending],
    [SHARED, host.bytes.shared],
  ] as const)
    expect((await read(artifactId))?.bytes).toEqual(bytes);

  const puts: { url: string; body: Uint8Array }[] = [];
  let prepares = 0;
  let uploaded: Uint8Array | null = null;
  const files = createLinearFileTransfer({
    client: {
      async query() {
        prepares++;
        throw new Error("the pending upload should reuse its stored grant");
      },
    },
    auth: { ensureFresh: async () => "host-only-token" },
    fetch: async (url, request) => {
      if (request?.method === "PUT") {
        uploaded = new Uint8Array(request.body as Uint8Array);
        puts.push({ url: String(url), body: uploaded });
        return new Response(null, { status: 200 });
      }
      return uploaded === null ? new Response(null, { status: 404 }) : new Response(uploaded);
    },
  });
  const publisher = await createLinearArtifactPublisher({
    store: host.db,
    files,
    secretsDir,
    objects,
    itemId: "item",
    issueId: "issue",
    sessionId: "session",
  });
  const snapshot = host.bytes.pending;
  expect(
    await publisher.publish(
      {
        path: `${PENDING}.png`,
        displayName: `${PENDING}.png`,
        mimeType: "image/png",
        sizeBytes: snapshot.byteLength,
        sha256: sha256(snapshot),
        bytes: new Blob([snapshot]),
      },
      {
        itemId: "item",
        runId: "run-2",
        worktreePath: "/unused",
        role: "implementer",
        signal: new AbortController().signal,
      },
    ),
  ).toMatchObject({ url: ASSET });
  expect(prepares).toBe(0);
  expect(puts).toEqual([{ url: SIGNED, body: snapshot }]);
  expect(existsSync(join(secretsDir, "linear-artifacts"))).toBe(false);

  expect((await getRetro(host.db, "r1"))?.state).toBe("published");
  const retros = createRetroArtifacts({
    store: host.db,
    objects: createSharedRetroArtifactObjects(host.bucket),
  });
  for (const [kind, content] of Object.entries(host.completed))
    expect(await retros.read("r1", kind as RetroArtifactKind)).toMatchObject({
      ok: true,
      bytes: text(content),
    });
  expect(await retros.read("r2", "prompt")).toMatchObject({ ok: true, bytes: text("r2 prompt") });
  expect(await retros.read("r2", "digest")).toEqual({ ok: false, reason: "missing_artifact" });
});

test("paws storage backfill refuses to run without the shared deployment's database and key", async () => {
  const home = tempHome();
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => stderr.mockRestore());
  const printed: string[] = [];
  expect(await storageBackfillMain([], { PAWS_HOME: home }, (line) => printed.push(line))).toBe(1);
  expect(String(stderr.mock.calls[0]?.[0])).toContain("PAWS_DATABASE_URL");
  expect(await storageBackfillMain(["--force"], { PAWS_HOME: home })).toBe(1);
  expect(String(stderr.mock.calls[1]?.[0])).toBe("usage: paws storage backfill");
  expect(printed).toEqual([]);
  expect(existsSync(join(home, "pglite"))).toBe(false);
});
