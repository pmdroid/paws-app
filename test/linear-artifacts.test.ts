import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, readFile, readdir, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ArtifactRejectedError,
  type ArtifactSnapshot,
  type PublishArtifactContext,
} from "../src/acp";
import {
  artifactPublicationReady,
  claimOutboxHeads,
  completeOutbox,
  enqueueOutbox,
  insertQueuedItem,
  listArtifacts,
  listOutbox,
  saveArtifact,
  markArtifact,
  openPawsStore,
  OutboxDispatcher,
  stopOutboxSession,
  type Db,
} from "../src/db";
import { createLinearFileTransfer } from "../src/linear";
import {
  createLinearArtifactPublisher,
  createLinearArtifactReader,
  importLinearUploadManifests,
  type LinearArtifactObjects,
} from "../src/loop";
import { createFakeRunFileObjects, withSealedRunFileObjects } from "../src/run-files";
import { saveSecret } from "../src/credentials";
import { handleStatusRequest } from "../src/dashboard";
import { tempHome } from "./helpers";
import { copyMigratedPglite, tempStore } from "./pglite";

const URL = "https://uploads.linear.app/workspace/proof.png";
const SIGNED = "https://storage.example/upload?signature=private-secret";
const bytes = new TextEncoder().encode("snapshot bytes");
const artifact: ArtifactSnapshot = {
  path: "proof.png",
  displayName: "proof.png",
  mimeType: "image/png",
  sizeBytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  bytes: new Blob([bytes]),
};
const context: PublishArtifactContext = {
  itemId: "ENG-1",
  runId: "run-1",
  worktreePath: "/unused",
  role: "implementer",
  signal: new AbortController().signal,
};

async function setup(
  options: {
    failAfterUpload?: boolean;
    fail?: boolean;
    expired?: boolean;
    objects?: LinearArtifactObjects;
  } = {},
  database?: { db: Db; close(): Promise<void> },
) {
  const { db, close } = database ?? (await tempStore());
  await insertQueuedItem(db, { id: "item", sessionKey: "session" });
  const secretsDir = join(tempHome(), "secrets");
  let prepares = 0;
  let uploads = 0;
  let stored: Uint8Array | null = null;
  let lostResponse = options.failAfterUpload;
  const files = createLinearFileTransfer({
    client: {
      async query() {
        return {
          fileUpload: {
            success: true,
            uploadFile: {
              uploadUrl: `${SIGNED}&attempt=${++prepares}`,
              assetUrl: URL,
              headers: [],
            },
          },
        };
      },
    },
    auth: {
      async ensureFresh() {
        return "host-only-token";
      },
    },
    fetch: async (url, request) => {
      if (request?.method === "PUT") {
        uploads++;
        if (options.fail) return new Response(null, { status: 503 });
        if (options.expired && String(url).includes("attempt=1"))
          return new Response(null, { status: 403 });
        stored = new Uint8Array(request.body as Uint8Array);
        if (lostResponse) {
          lostResponse = false;
          throw new Error("lost response private-secret");
        }
        return new Response(null, { status: 200 });
      }
      return stored === null ? new Response(null, { status: 404 }) : new Response(stored);
    },
  });
  const publisher = (store = db, now = Date.now, home = secretsDir) =>
    createLinearArtifactPublisher({
      store,
      files,
      secretsDir: home,
      ...(options.objects ? { objects: options.objects } : {}),
      itemId: "item",
      issueId: "issue",
      sessionId: "session",
      now,
    });
  return {
    db,
    close,
    publisher,
    secretsDir,
    objects: options.objects,
    prepares: () => prepares,
    uploads: () => uploads,
  };
}

test("artifact publication persists immutable bytes privately and a durable inline image", async () => {
  const env = await setup();
  expect(await (await env.publisher()).publish(artifact, context)).toEqual({
    url: URL,
    displayName: "proof.png",
  });
  const rows = await listArtifacts(env.db, "item");
  expect(rows[0]?.state).toBe("uploaded");
  expect(await artifactPublicationReady(env.db, "item")).toBe(true);
  expect(JSON.stringify(rows)).not.toContain("private-secret");
  const directory = join(env.secretsDir, "linear-artifacts");
  expect((await stat(directory)).mode & 0o777).toBe(0o700);
  for (const filename of await readdir(directory))
    expect((await stat(join(directory, filename))).mode & 0o777).toBe(0o600);
  expect(new Uint8Array(await readFile(join(directory, `${rows[0]!.id}.bytes`)))).toEqual(bytes);
  expect((await listOutbox(env.db, "session"))[0]?.payload).toMatchObject({
    body: `![proof.png](<${URL}>)`,
  });
  expect(await (await env.publisher()).publish(artifact, context)).toMatchObject({ url: URL });
  expect(env.prepares()).toBe(1);
  expect(env.uploads()).toBe(1);
  expect(await listOutbox(env.db, "session")).toHaveLength(1);
  await env.close();
});

test("a Markdown deliverable marked for the pull request is stored with the flag, and a PNG is refused", async () => {
  const env = await setup();
  const markdown = new TextEncoder().encode("# Report\n");
  const report: ArtifactSnapshot = {
    path: "report.md",
    displayName: "report.md",
    mimeType: "text/markdown",
    sizeBytes: markdown.length,
    sha256: createHash("sha256").update(markdown).digest("hex"),
    bytes: new Blob([markdown]),
  };
  const publisher = await env.publisher();
  await publisher.publish(report, {
    ...context,
    request: { path: "report.md", pullRequest: true },
  });
  const refused = await publisher
    .publish(artifact, { ...context, request: { path: "proof.png", pullRequest: true } })
    .catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ArtifactRejectedError);
  expect((refused as Error).message).toBe("pullRequest publishes only Markdown or HTML files");
  await publisher.publish(artifact, context);
  const rows = await listArtifacts(env.db, "item");
  expect(Object.fromEntries(rows.map((row) => [row.path, row.pullRequest]))).toEqual({
    "report.md": true,
    "proof.png": false,
  });
  await env.close();
});

test("dashboard artifact reads return the private snapshot rather than mutable workspace bytes or signed manifests", async () => {
  const env = await setup();
  await (await env.publisher()).publish(artifact, context);
  const row = (await listArtifacts(env.db, "item"))[0]!;
  const read = createLinearArtifactReader({ ...env, store: env.db });
  expect(await read(row.id)).toEqual({ bytes, displayName: "proof.png", mimeType: "image/png" });
  expect(await read("../../secrets")).toBeNull();
  expect(await read(crypto.randomUUID())).toBeNull();
  expect(JSON.stringify(await read(row.id))).not.toContain("private-secret");
  const path = join(env.secretsDir, "linear-artifacts", `${row.id}.bytes`);
  await writeFile(path, new Uint8Array(bytes.length));
  await expect(read(row.id)).rejects.toThrow("integrity");
  await writeFile(path, bytes);
  await chmod(path, 0o644);
  await expect(read(row.id)).rejects.toThrow("invalid");
  await chmod(path, 0o600);
  await unlink(path);
  await symlink(join(env.secretsDir, "linear-artifacts", `${row.id}.upload`), path);
  await expect(read(row.id)).rejects.toThrow();
  await env.close();
});

test("dashboard can read a prepared artifact while publication retries without exposing upload credentials", async () => {
  const env = await setup({ fail: true });
  await expect((await env.publisher()).publish(artifact, context)).rejects.toThrow();
  const row = (await listArtifacts(env.db, "item"))[0]!;
  expect(row.state).toBe("failed");
  expect(await createLinearArtifactReader({ ...env, store: env.db })(row.id)).toEqual({
    bytes,
    displayName: "proof.png",
    mimeType: "image/png",
  });
  await env.close();
});

test("restart reconciles an uploaded asset after losing the PUT response", async () => {
  const pgliteDir = join(tempHome(), "pglite");
  await copyMigratedPglite(pgliteDir);
  const opened = await openPawsStore({ url: null, pgliteDir });
  const env = await setup({ failAfterUpload: true }, { db: opened.store, close: opened.close });
  await expect((await env.publisher()).publish(artifact, context)).rejects.toThrow(
    "upload request failed",
  );
  expect((await listArtifacts(env.db, "item"))[0]?.state).toBe("failed");
  expect(await artifactPublicationReady(env.db, "item")).toBe(false);
  expect(await listOutbox(env.db, "session")).toHaveLength(0);
  await env.close();
  const reopened = await openPawsStore({ url: null, pgliteDir });
  try {
    expect(await (await env.publisher(reopened.store)).publish(artifact, context)).toMatchObject({
      url: URL,
    });
    expect(env.prepares()).toBe(1);
    expect(env.uploads()).toBe(1);
    expect((await listArtifacts(reopened.store, "item"))[0]?.state).toBe("uploaded");
  } finally {
    await reopened.close();
  }
});

test("concurrent identical publications share one upload and durable result", async () => {
  const env = await setup();
  const publisher = await env.publisher();
  const results = await Promise.all([
    publisher.publish(artifact, context),
    publisher.publish(artifact, context),
  ]);
  expect(results[0]).toEqual(results[1]);
  expect(env.uploads()).toBe(1);
  await env.close();
});

test("failed uploads remain incomplete and never publish a link", async () => {
  const env = await setup({ fail: true });
  await expect((await env.publisher()).publish(artifact, context)).rejects.toThrow("HTTP 503");
  expect(await artifactPublicationReady(env.db, "item")).toBe(false);
  expect(await listOutbox(env.db, "session")).toHaveLength(0);
  await env.close();
});

test("Stop fences a captured artifact callback from posting a late success", async () => {
  const env = await setup();
  const publisher = await env.publisher();
  await stopOutboxSession(env.db, "linear", "session", 1);
  await publisher.publish(artifact, context);
  expect((await listOutbox(env.db, "session"))[0]?.status).toBe("dropped");
  await env.close();
});

test("recovery refuses tampered snapshot bytes before a second upload", async () => {
  const env = await setup({ fail: true });
  await expect((await env.publisher()).publish(artifact, context)).rejects.toThrow();
  const row = (await listArtifacts(env.db, "item"))[0]!;
  await writeFile(join(env.secretsDir, "linear-artifacts", `${row.id}.bytes`), "tampered");
  await expect((await env.publisher()).publish(artifact, context)).rejects.toThrow("integrity");
  expect(env.uploads()).toBe(1);
  await env.close();
});

test("expired restored destinations refresh after confirming the old asset is absent", async () => {
  const env = await setup({ expired: true });
  await expect((await env.publisher()).publish(artifact, context)).rejects.toThrow("HTTP 403");
  expect(await (await env.publisher()).publish(artifact, context)).toMatchObject({ url: URL });
  expect(env.prepares()).toBe(2);
  expect(await artifactPublicationReady(env.db, "item")).toBe(true);
  await env.close();
});

test("a successful replacement resolves a failed artifact at the same path", async () => {
  const options = { fail: true };
  const env = await setup(options);
  await expect((await env.publisher()).publish(artifact, context)).rejects.toThrow("HTTP 503");
  const replacementBytes = new TextEncoder().encode("replacement bytes");
  const replacement = {
    ...artifact,
    sizeBytes: replacementBytes.length,
    bytes: new Blob([replacementBytes]),
    sha256: createHash("sha256").update(replacementBytes).digest("hex"),
  };
  options.fail = false;
  await (await env.publisher()).publish(replacement, context);
  expect(await artifactPublicationReady(env.db, "item")).toBe(true);
  expect(await listArtifacts(env.db, "item")).toHaveLength(2);
  await env.close();
});

test("a pending artifact link survives final response and is delivered first", async () => {
  const env = await setup();
  await (await env.publisher()).publish(artifact, context);
  await enqueueOutbox(env.db, {
    target: "linear",
    op: "activity",
    orderingKey: "session",
    idempotencyKey: "final",
    payload: { sessionId: "session", kind: "response", body: "Done" },
  });
  const pending = await listOutbox(env.db, "session");
  expect(pending[0]?.status).toBe("pending");
  expect((await claimOutboxHeads(env.db, { now: Date.now() }))[0]?.id).toBe(pending[0]?.id);
  await env.close();
});

test.each([false, true])(
  "exhausted artifact delivery cannot trap completion, final already queued: %s",
  async (finalAlreadyQueued) => {
    const env = await setup();
    try {
      await (await env.publisher()).publish(artifact, context);
      await env.db.run((q) => q.exec(q.orm.update(q.t.outbox).set({ maxAttempts: 1 })));
      const final = async () =>
        await enqueueOutbox(env.db, {
          target: "linear",
          op: "activity",
          orderingKey: "session",
          idempotencyKey: "final",
          payload: { sessionId: "session", kind: "response", body: "Done" },
        });
      if (finalAlreadyQueued) await final();
      const dispatcher = new OutboxDispatcher(env.db, { now: Date.now, mono: Date.now });
      dispatcher.setHandler(async () => {
        throw new Error("delivery exhausted");
      });
      await dispatcher.tick();
      await dispatcher.idle();
      if (!finalAlreadyQueued) await final();
      await enqueueOutbox(env.db, {
        target: "linear",
        op: "status",
        orderingKey: "session",
        idempotencyKey: "completed-status",
        payload: { sessionId: "session", stateType: "completed" },
      });
      expect((await listOutbox(env.db, "session"))[0]?.status).toBe("dead");
      const response = (await claimOutboxHeads(env.db))[0]!;
      expect(response.idempotencyKey).toBe("final");
      expect(await completeOutbox(env.db, response)).toBe(true);
      expect((await claimOutboxHeads(env.db))[0]?.idempotencyKey).toBe("completed-status");
    } finally {
      await env.close();
    }
  },
);

test("an uploaded replacement still resolves a legacy failed artifact by its exact path", async () => {
  const env = await setup();
  await saveArtifact(
    env.db,
    {
      id: "legacy",
      itemId: "item",
      runId: "old-run",
      path: artifact.path,
      displayName: artifact.displayName,
      mimeType: artifact.mimeType,
      sizeBytes: 0,
      sha256: "legacy",
      state: "failed",
      assetUrl: null,
    },
    1,
  );
  await markArtifact(env.db, "legacy", null);
  expect(await artifactPublicationReady(env.db, "item")).toBe(false);
  await (await env.publisher()).publish(artifact, context);
  expect(await artifactPublicationReady(env.db, "item")).toBe(true);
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

test("the signed upload grant stays sealed in Postgres while retrying and is removed on completion", async () => {
  const options = { fail: true };
  const env = await setup(options);
  await expect((await env.publisher()).publish(artifact, context)).rejects.toThrow("HTTP 503");
  const row = (await listArtifacts(env.db, "item"))[0]!;
  const state = await uploadState(env.db);
  expect(state.uploads).toEqual([
    {
      artifactId: row.id,
      assetUrl: URL,
      expiresAt: expect.any(Number),
      preparedAt: expect.any(Number),
    },
  ]);
  expect(state.grants.map((grant) => grant.artifactId)).toEqual([row.id]);
  expect(JSON.stringify(state)).not.toContain("private-secret");
  expect(await plaintext(env.secretsDir)).not.toContain("private-secret");
  expect(existsSync(join(env.secretsDir, "linear-artifacts", `${row.id}.upload`))).toBe(false);
  options.fail = false;
  expect(await (await env.publisher()).publish(artifact, context)).toMatchObject({ url: URL });
  expect(env.prepares()).toBe(1);
  expect((await uploadState(env.db)).grants).toEqual([]);
  expect(JSON.stringify(await listOutbox(env.db, "session"))).not.toContain("private-secret");
  await env.close();
});

test("a retry after the upload grant expired asks Linear for a fresh one", async () => {
  const options = { fail: true };
  const env = await setup(options);
  await expect((await env.publisher()).publish(artifact, context)).rejects.toThrow("HTTP 503");
  options.fail = false;
  const later = () => Date.now() + 60 * 60 * 1000;
  expect(await (await env.publisher(env.db, later)).publish(artifact, context)).toMatchObject({
    url: URL,
  });
  expect(env.prepares()).toBe(2);
  await env.close();
});

test.each([false, true])(
  "startup imports a legacy manifest into Postgres and the retry replays its grant, grant in a secret file: %s",
  async (separateGrant) => {
    const options = { fail: true };
    const env = await setup(options);
    await expect((await env.publisher()).publish(artifact, context)).rejects.toThrow("HTTP 503");
    const row = (await listArtifacts(env.db, "item"))[0]!;
    await env.db.run((q) => q.exec(q.orm.delete(q.t.linearArtifactUpload)));
    const legacy = { filename: "proof.png", contentType: "image/png", size: bytes.length };
    const grant = { uploadUrl: `${SIGNED}&attempt=0`, headers: [] };
    const grantPath = join(env.secretsDir, `linear-upload-${row.id}`);
    if (separateGrant) await saveSecret(grantPath, JSON.stringify(grant));
    const manifest = join(env.secretsDir, "linear-artifacts", `${row.id}.upload`);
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
    expect(JSON.stringify(await uploadState(env.db))).not.toContain("private-secret");
    options.fail = false;
    expect(await (await env.publisher()).publish(artifact, context)).toMatchObject({ url: URL });
    expect(env.prepares()).toBe(1);
    expect(env.uploads()).toBe(2);
    expect((await uploadState(env.db)).grants).toEqual([]);
    await env.close();
  },
);

test("startup keeps a legacy manifest without an asset URL and its grant, and stores nothing", async () => {
  const options = { fail: true };
  const env = await setup(options);
  await expect((await env.publisher()).publish(artifact, context)).rejects.toThrow("HTTP 503");
  const row = (await listArtifacts(env.db, "item"))[0]!;
  await env.db.run((q) => q.exec(q.orm.delete(q.t.linearArtifactUpload)));
  const grantPath = join(env.secretsDir, `linear-upload-${row.id}`);
  await saveSecret(grantPath, JSON.stringify({ uploadUrl: `${SIGNED}&attempt=0`, headers: [] }));
  const manifest = join(env.secretsDir, "linear-artifacts", `${row.id}.upload`);
  await writeFile(manifest, JSON.stringify({ filename: "proof.png" }), { mode: 0o600 });
  expect(await importLinearUploadManifests(env.db, env.secretsDir)).toBe(0);
  expect(existsSync(manifest)).toBe(true);
  expect(existsSync(grantPath)).toBe(true);
  expect((await uploadState(env.db)).uploads).toEqual([]);
  expect(JSON.stringify(await uploadState(env.db))).not.toContain("undefined");
  await env.close();
});

function sharedObjects() {
  const raw = createFakeRunFileObjects();
  const sealed = withSealedRunFileObjects(raw, Buffer.alloc(32, 7));
  return { raw, objects: () => sealed };
}

test("a file published to shared storage downloads from another host after the writer's home is gone", async () => {
  const shared = sharedObjects();
  const env = await setup({ objects: shared.objects });
  await (await env.publisher()).publish(artifact, context);
  const row = (await listArtifacts(env.db, "item"))[0]!;
  expect(row.objectKey).toBe(`linear-artifacts/${row.id}`);
  expect(existsSync(join(env.secretsDir, "linear-artifacts", `${row.id}.bytes`))).toBe(false);
  expect(shared.raw.writes).toEqual([`linear-artifacts/${row.id}/0`]);
  expect(
    Buffer.from(shared.raw.objects.get(`linear-artifacts/${row.id}/0`)!).toString(),
  ).not.toContain("snapshot bytes");
  await rm(dirname(env.secretsDir), { recursive: true, force: true });
  const otherHost = join(tempHome(), "secrets");
  const read = createLinearArtifactReader({
    store: env.db,
    secretsDir: otherHost,
    objects: shared.objects,
  });
  expect(await read(row.id)).toEqual({ bytes, displayName: "proof.png", mimeType: "image/png" });
  const response = (await handleStatusRequest(
    new Request(`http://127.0.0.1:8787/api/linear/artifacts/${row.id}?download=1`, {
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

test("large snapshots go to shared storage in chunks and read back whole", async () => {
  const shared = sharedObjects();
  const env = await setup({ objects: shared.objects });
  const large = new Uint8Array(1_300_000).map((_, n) => n % 251);
  await (
    await env.publisher()
  ).publish(
    {
      ...artifact,
      sizeBytes: large.length,
      sha256: createHash("sha256").update(large).digest("hex"),
      bytes: new Blob([large]),
    },
    context,
  );
  const row = (await listArtifacts(env.db, "item"))[0]!;
  expect(shared.raw.writes).toHaveLength(3);
  const read = createLinearArtifactReader({ ...env, store: env.db, objects: shared.objects });
  expect((await read(row.id))?.bytes).toEqual(large);
  await env.close();
});

test("another worker finishes an upload whose PUT response was lost, with one attachment and one activity", async () => {
  const shared = sharedObjects();
  const env = await setup({ failAfterUpload: true, objects: shared.objects });
  const first = await env.publisher();
  const request = { path: artifact.path, attachToIssue: true };
  await first.begin!(request, { ...context, request });
  await expect(first.publish(artifact, { ...context, request })).rejects.toThrow(
    "upload request failed",
  );
  await rm(dirname(env.secretsDir), { recursive: true, force: true });
  const otherWorker = join(tempHome(), "secrets");
  const second = await env.publisher(env.db, Date.now, otherWorker);
  expect(await second.publish(artifact, { ...context, request })).toMatchObject({ url: URL });
  expect(await second.publish(artifact, { ...context, request })).toMatchObject({ url: URL });
  expect(env.prepares()).toBe(1);
  expect(env.uploads()).toBe(1);
  const outbox = await listOutbox(env.db, "session");
  expect(outbox.filter((row) => row.op === "linear.attachment")).toHaveLength(1);
  expect(outbox.filter((row) => row.op === "activity")).toHaveLength(1);
  expect((await listArtifacts(env.db, "item"))[0]?.state).toBe("uploaded");
  await env.close();
});

test("a missing shared object is reported and a retry with the original bytes restores it", async () => {
  const shared = sharedObjects();
  const env = await setup({ objects: shared.objects });
  await (await env.publisher()).publish(artifact, context);
  const row = (await listArtifacts(env.db, "item"))[0]!;
  const read = createLinearArtifactReader({ ...env, store: env.db, objects: shared.objects });
  shared.raw.objects.clear();
  await expect(read(row.id)).rejects.toThrow(
    `Artifact ${row.id} snapshot is missing from shared storage at linear-artifacts/${row.id}. Publishing the same file again restores it.`,
  );
  const tampered = { ...artifact, bytes: new Blob([new TextEncoder().encode("snapshot bytez")]) };
  await expect((await env.publisher()).publish(tampered, context)).rejects.toThrow("invalid");
  await expect(read(row.id)).rejects.toThrow("missing");
  expect(await (await env.publisher()).publish(artifact, context)).toMatchObject({ url: URL });
  expect(await read(row.id)).toEqual({ bytes, displayName: "proof.png", mimeType: "image/png" });
  expect(env.uploads()).toBe(1);
  expect(await listOutbox(env.db, "session")).toHaveLength(1);
  await env.close();
});

test("publication refuses a snapshot whose size or digest disagrees, and reads refuse an altered object", async () => {
  const shared = sharedObjects();
  const env = await setup({ objects: shared.objects });
  const publisher = await env.publisher();
  await expect(
    publisher.publish({ ...artifact, sizeBytes: artifact.sizeBytes + 1 }, context),
  ).rejects.toThrow("Artifact snapshot is invalid");
  await expect(publisher.publish({ ...artifact, sha256: "0".repeat(64) }, context)).rejects.toThrow(
    "Artifact snapshot is invalid",
  );
  expect(await listArtifacts(env.db, "item")).toEqual([]);
  expect(shared.raw.writes).toEqual([]);
  await publisher.publish(artifact, context);
  const row = (await listArtifacts(env.db, "item"))[0]!;
  const key = `linear-artifacts/${row.id}/0`;
  const stored = shared.raw.objects.get(key)!;
  stored[stored.length - 1]! ^= 1;
  const read = createLinearArtifactReader({ ...env, store: env.db, objects: shared.objects });
  await expect(read(row.id)).rejects.toThrow("authenticate");
  await expect(
    createLinearArtifactReader({ store: env.db, secretsDir: env.secretsDir })(row.id),
  ).rejects.toThrow("no shared storage configured");
  await env.close();
});
