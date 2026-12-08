import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  openPawsStore,
  putWorkspaceUser,
  recordLinearInstallation,
  type Db,
} from "../../src/db";
import { createRunnerControl } from "../../src/runner-control";
import { createRunnerKey, initializeRunnerAuthority } from "../../src/runner-identity";
import { createRunnerWork } from "../../src/runner-work";
import { RUNNER_LEASE_GRACE_MS, type RunnerCommand } from "../../src/runner-protocol";
import {
  createRunnerTranscripts,
  createRunnerTranscriptsHttp,
  createFakeRunnerTranscriptObjects,
  RUNNER_TRANSCRIPT_CHUNK_BYTES,
  type RunnerTranscriptObjects,
} from "../../src/runner-transcripts";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../../src/workspace";
import { copyMigratedPglite } from "../pglite";

export async function probeRunnerTranscripts(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
  providedObjects?: RunnerTranscriptObjects,
) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = join(root, "pglite");
  await copyMigratedPglite(path);
  const { store: db, close } = await openPawsStore({ url: null, pgliteDir: path });
  let unavailable = false;
  const refuse = () =>
    Promise.reject(Object.assign(new Error("Database unavailable"), { name: "TimeoutError" }));
  const faultStore: Db = {
    ...db,
    run: (body) => (unavailable ? refuse() : db.run(body)),
    transaction: (body) => (unavailable ? refuse() : db.transaction(body)),
  } as Db;
  let now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const bootstrap = await issueWorkspaceBootstrap(db, "transcript-org", now);
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "transcript-org",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(bootstrap),
    now,
  });
  const authorityRoot = join(root, "issuer");
  const authority = await initializeRunnerAuthority(authorityRoot);
  const control = createRunnerControl({
    store: db,
    authority,
    disconnect() {},
    now: () => now,
  });
  const client = await createRunnerKey(join(root, "client"));
  const pending = { name: "VM", csr: client.csr };
  const principal = {
    workspaceId: workspace.id,
    userId,
    role: "admin" as const,
    authenticatedAt: now,
    teamIds: [],
  };
  const { runnerId } = await control.enroll({
    ...pending,
    token: (await control.createEnrollment(principal, pending)).token,
  });
  await db.run((q) =>
    q.exec(q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId))),
  );
  const keys = generateKeyPairSync("ed25519");
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: keys.privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => now,
  });
  const item = await insertQueuedItem(db, {
    id: "transcript-item",
    now,
    sessionKey: "transcript-session",
  });
  const { run } = await beginImplementRun(db, item.id, now);
  await recordLinearInstallation(db, {
    organizationId: "transcript-org",
    oauthClientId: "app",
    appUserId: "app-user",
    sessionId: "transcript-session",
    teamId: "team",
    observedAtMs: now,
  });
  await bindLinearSessionTask(db, "transcript-session", item.delegationId, {
    actorId: "owner",
  });
  const repository = {
    owner: "fixture",
    repo: "repository",
    remoteUrl: "https://github.com/fixture/repository.git",
    baseSha: "a".repeat(40),
  };
  await bindWorkItemRepository(db, item.id, repository);
  await db.run((q) =>
    q.exec(
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: workspace.id, repository: "fixture/repository", teamId: "team" }),
    ),
  );
  const command: Extract<RunnerCommand, { type: "run" }> = {
    id: workspaceId(),
    runnerId,
    workspaceId: workspace.id,
    issuedAt: now,
    expiresAt: now + 300_000,
    type: "run",
    runId: run.id,
    itemId: item.id,
    generation: 1,
    repository,
    profile: { agent: "codex", model: "scripted" },
    prompt: "Produce the fixture.",
  };
  await work.assign(command);
  const token = (
    await work.issueGrant({
      runnerId,
      runId: run.id,
      commandId: command.id,
      generation: 1,
    })
  ).token;
  const access = { runnerId, runId: run.id, token };
  const objects = providedObjects ?? createFakeRunnerTranscriptObjects();
  let readFault: "throw" | "short" | "long" | "digest" | undefined;
  const faultObjects: RunnerTranscriptObjects = {
    ...objects,
    async read(name) {
      if (readFault === "throw") throw new Error("Injected object read outage");
      const bytes = Buffer.from(await objects.read(name));
      if (readFault === "short") return bytes.subarray(0, bytes.length - 1);
      if (readFault === "long") return Buffer.concat([bytes, Buffer.from("x")]);
      if (readFault === "digest") bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
      return bytes;
    },
  };
  const key = randomBytes(32);
  let transcripts = createRunnerTranscripts({
    store: db,
    work,
    objects: faultObjects,
    key,
  });
  const execution = { id: workspaceId(now) };
  const marker = "RAW_TRANSCRIPT_ONLY_1ab8f9";
  const line = Buffer.from(
    `${JSON.stringify({ type: "acp", event: { type: "session_update", sessionId: "session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${"x".repeat(8000)}${marker}` } } } })}\n`,
  );
  const bytes = Buffer.concat(
    Array.from({ length: Math.ceil(10_485_760 / line.length) }, () => line),
  );
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  try {
    let lastChunk: Parameters<typeof transcripts.upload>[1] | undefined;
    for (let offset = 0; offset < bytes.length; offset += RUNNER_TRANSCRIPT_CHUNK_BYTES) {
      const part = bytes.subarray(offset, offset + RUNNER_TRANSCRIPT_CHUNK_BYTES);
      const chunk = {
        generation: 1,
        executionId: execution.id,
        offset,
        sha256: createHash("sha256").update(part).digest("hex"),
        data: part.toString("base64"),
      };
      const receipt = await transcripts.upload(access, chunk);
      assert.equal(receipt.offset, offset + part.length);
      assert.equal(receipt.duplicate, false);
      assert.equal((await transcripts.upload(access, chunk)).duplicate, true);
      assert.equal((await transcripts.upload(access, chunk)).duplicate, true);
      lastChunk = chunk;
    }
    assert(lastChunk);
    await assert.rejects(
      transcripts.upload(access, {
        ...lastChunk,
        data: Buffer.from("changed").toString("base64"),
        sha256: createHash("sha256").update("changed").digest("hex"),
      }),
    );
    transcripts = createRunnerTranscripts({
      store: faultStore,
      work,
      objects: faultObjects,
      key,
    });
    const finish = {
      generation: 1,
      executionId: execution.id,
      offset: bytes.length,
      sizeBytes: bytes.length,
      sha256,
    };
    const storageHttp = createRunnerTranscriptsHttp(transcripts);
    const storageRequest = () =>
      new Request(`https://runner.invalid/v1/runs/${run.id}/transcript/finish`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(finish),
      });
    const faultStatuses: unknown[] = [];
    for (const fault of ["throw", "short", "long", "digest"] as const) {
      readFault = fault;
      const failed = await storageHttp(storageRequest(), runnerId);
      assert.equal(failed!.status, 503);
      assert.equal((await transcripts.read(run.id, 1))!.uri, null);
      faultStatuses.push({ fault, status: failed!.status });
    }
    readFault = undefined;
    unavailable = true;
    try {
      assert.equal((await storageHttp(storageRequest(), runnerId))!.status, 503);
    } finally {
      unavailable = false;
    }
    assert.equal((await storageHttp(storageRequest(), runnerId))!.status, 200);
    observe("storage reads and database unavailability preserve same-grant finish retry", true, {
      faults: faultStatuses,
      databaseUnavailableStatus: 503,
      recoveredStatus: 200,
    });
    const result = await transcripts.finish(access, finish);
    const prefix = `paws/transcripts/${workspace.id}/${command.id}/${finish.executionId}/chunks`;
    assert.equal(result.uri, `paws-run-file:transcript/${prefix}`);
    const firstChunk = `${prefix}/0-${createHash("sha256")
      .update(bytes.subarray(0, RUNNER_TRANSCRIPT_CHUNK_BYTES))
      .digest("hex")}`;
    const stored = Buffer.from(await objects.read(firstChunk));
    assert(!stored.includes(Buffer.from(marker)));
    assert.equal((await transcripts.finish(access, finish)).uri, result.uri);
    const readBack = await transcripts.download(run.id, 1);
    for (const fault of ["throw", "short", "long", "digest"] as const) {
      readFault = fault;
      await assert.rejects(transcripts.download(run.id, 1), {
        message: "Runner transcript storage is unavailable",
      });
    }
    readFault = undefined;
    assert.deepEqual(await transcripts.download(run.id, 1), bytes);
    await assert.rejects(transcripts.download(run.id, 1, workspaceId()));
    assert.deepEqual(readBack, bytes);
    const rawDb = Buffer.concat(
      readdirSync(path, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => readFileSync(join(entry.parentPath, entry.name))),
    );
    assert(!rawDb.includes(Buffer.from(marker)));
    observe(
      "a ten-megabyte raw transcript is retrievable while the database holds only metadata",
      true,
      {
        transcriptBytes: bytes.length,
        metadataChunks: Math.ceil(bytes.length / RUNNER_TRANSCRIPT_CHUNK_BYTES),
        sha256,
        rawMarkerAbsentFromDatabaseAndWal: true,
        rawMarkerAbsentFromStoredChunk: true,
        uri: result.uri,
        storage: providedObjects ? "provided object storage" : "in-memory fake object storage",
      },
    );
    await assert.rejects(transcripts.upload({ ...access, token: "A".repeat(43) }, lastChunk));
    await assert.rejects(transcripts.upload({ ...access, runnerId: "another-runner" }, lastChunk));
    await assert.rejects(transcripts.upload({ ...access, runId: "another-run" }, lastChunk));
    await assert.rejects(transcripts.upload(access, { ...lastChunk, offset: 1 }));
    await assert.rejects(transcripts.finish(access, { ...finish, executionId: workspaceId() }));
    const http = createRunnerTranscriptsHttp(transcripts);
    const response = await http(
      new Request(`https://fixture.invalid/v1/runs/${run.id}/transcript/chunks`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(lastChunk),
      }),
      runnerId,
    );
    assert.equal(response!.status, 200);
    assert.deepEqual(await response!.json(), { offset: bytes.length, duplicate: true });
    const oversized = await http(
      new Request(`https://fixture.invalid/v1/runs/${run.id}/transcript/chunks`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: "x".repeat(737_281),
      }),
      runnerId,
    );
    assert.equal(oversized!.status, 403);
    observe(
      "transcript retries are immutable and current runner, assignment and grant checks cannot be bypassed",
      true,
      {
        exactReplayAcceptedThreeTimes: true,
        changedReplayDenied: true,
        crossRunDenied: true,
        crossRunnerDenied: true,
        wrongGrantDenied: true,
        changedExecutionDenied: true,
        oversizedStatus: oversized!.status,
      },
    );
    now += 60_001;
    await assert.rejects(transcripts.finish(access, finish));
    await assert.rejects(transcripts.upload(access, lastChunk));
    observe(
      "an expired lease cannot republish a transcript or replay a formerly valid chunk",
      true,
      { expiredAfterMs: 60_001 },
    );
    await objects.write(firstChunk, Buffer.from("changed object"));
    await assert.rejects(transcripts.download(run.id, 1));
    observe(
      "retrieving a changed transcript object fails its accepted byte count and digest",
      true,
      { changedObjectDenied: true },
    );
    now += RUNNER_LEASE_GRACE_MS;
    const emptyCommand = {
      ...command,
      id: workspaceId(now),
      issuedAt: now,
      expiresAt: now + 300_000,
      generation: 2,
    };
    await work.assign(emptyCommand);
    const emptyToken = (
      await work.issueGrant({
        runnerId,
        runId: run.id,
        commandId: emptyCommand.id,
        generation: 2,
      })
    ).token;
    await transcripts.finish(
      { ...access, token: emptyToken },
      {
        generation: 2,
        executionId: workspaceId(now),
        offset: 0,
        sizeBytes: 0,
        sha256: createHash("sha256").update("").digest("hex"),
      },
    );
    assert.equal((await transcripts.download(run.id, 2)).length, 0);
    await work.finish(run.id, 2);
    observe("an empty transcript produces a complete retrievable zero-byte object", true, {
      transcriptBytes: 0,
    });
    const partial = { ...emptyCommand, id: workspaceId(now), generation: 3 };
    await work.assign(partial);
    const partialAccess = {
      ...access,
      token: (await work.issueGrant({ ...access, commandId: partial.id, generation: 3 })).token,
    };
    const executionId = workspaceId(now);
    const piece = (offset: number, data: Buffer) => ({
      generation: 3,
      executionId,
      offset,
      sha256: createHash("sha256").update(data).digest("hex"),
      data: data.toString("base64"),
    });
    const parts = [
      Buffer.alloc(10 * 1024, "a"),
      Buffer.alloc(7 * 1024, "b"),
      Buffer.alloc(RUNNER_TRANSCRIPT_CHUNK_BYTES, "c"),
    ];
    assert.deepEqual(await transcripts.upload(partialAccess, piece(0, parts[0]!)), {
      offset: 10 * 1024,
      duplicate: false,
    });
    await assert.rejects(transcripts.upload(partialAccess, piece(10 * 1024 + 1, parts[1]!)));
    await assert.rejects(
      transcripts.upload(
        partialAccess,
        piece(10 * 1024, Buffer.alloc(RUNNER_TRANSCRIPT_CHUNK_BYTES + 1)),
      ),
    );
    assert.deepEqual(await transcripts.upload(partialAccess, piece(10 * 1024, parts[1]!)), {
      offset: 17 * 1024,
      duplicate: false,
    });
    const last = piece(17 * 1024, parts[2]!);
    const joined = Buffer.concat(parts);
    assert.deepEqual(await transcripts.upload(partialAccess, last), {
      offset: joined.length,
      duplicate: false,
    });
    assert.deepEqual(await transcripts.upload(partialAccess, last), {
      offset: joined.length,
      duplicate: true,
    });
    await assert.rejects(
      transcripts.upload(partialAccess, piece(last.offset, Buffer.alloc(parts[2]!.length, "d"))),
    );
    const sealed = await transcripts.finish(partialAccess, {
      generation: 3,
      executionId,
      offset: joined.length,
      sizeBytes: joined.length,
      sha256: createHash("sha256").update(joined).digest("hex"),
    });
    assert(sealed.uri);
    assert.deepEqual(await transcripts.download(run.id, 3), joined);
    await work.finish(run.id, 3);
    observe(
      "contiguous unaligned transcript pieces seal and read back with immutable receipts",
      true,
      {
        offsets: [0, 10 * 1024, 17 * 1024],
        sizeBytes: joined.length,
      },
    );

    const next = { ...emptyCommand, id: workspaceId(now), generation: 4 };
    await work.assign(next);
    const nextToken = (
      await work.issueGrant({
        runnerId,
        runId: run.id,
        commandId: next.id,
        generation: 4,
      })
    ).token;
    let release: () => void = () => undefined;
    let entered: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const interrupted = createRunnerTranscripts({
      store: db,
      work,
      key,
      objects: {
        ...objects,
        async write(name, content) {
          entered();
          await held;
          await objects.write(name, content);
        },
      },
    });
    const tiny = Buffer.from("fixture");
    const pendingWrite = interrupted.upload(
      { ...access, token: nextToken },
      {
        generation: 4,
        executionId: workspaceId(now),
        offset: 0,
        sha256: createHash("sha256").update(tiny).digest("hex"),
        data: tiny.toString("base64"),
      },
    );
    const deniedWrite = assert.rejects(pendingWrite);
    await writing;
    await control.setStatus(principal, runnerId, "revoked");
    release();
    await deniedWrite;
    assert.equal((await interrupted.read(run.id, 4))!.sizeBytes, 0);
    assert.equal((await interrupted.read(run.id, 4))!.uri, null);
    observe(
      "revocation during object storage I/O prevents durable acceptance after the write returns",
      true,
      { acceptedBytes: 0, transcriptUri: null },
    );
  } finally {
    await close();
  }
}
