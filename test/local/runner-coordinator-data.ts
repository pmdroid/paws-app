import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
} from "../../src/db";
import { initializeRunnerCoordinator, openRunnerCoordinator } from "../../src/runner-coordinator";
import { openRunnerDaemon, RunnerRequestError } from "../../src/runner-daemon";
import { RUNNER_ARTIFACT_CHUNK_BYTES } from "../../src/runner-artifacts";
import {
  createS3RunnerTranscriptObjects,
  RUNNER_TRANSCRIPT_CHUNK_BYTES,
} from "../../src/runner-transcripts";
import { S3Client } from "bun";
import { createFakeRepositoryAccess } from "../../src/git";
import { RUNNER_LEASE_GRACE_MS, type RunnerCommand } from "../../src/runner-protocol";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../../src/workspace";
import { tempStore } from "../pglite";
import { eq } from "drizzle-orm";
import { seed } from "../pglite-fixtures";
import { repositoryBinding } from "../repository-binding";

export async function probeRunnerCoordinatorData(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const { db, close } = await tempStore();
  let now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "relay-owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const bootstrap = await issueWorkspaceBootstrap(db, "relay-org", now);
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "relay-org",
    name: "Relay",
    userId,
    tokenHash: workspaceTokenHash(bootstrap),
    now,
  });
  const principal = {
    workspaceId: workspace.id,
    userId,
    role: "admin" as const,
    authenticatedAt: now,
    teamIds: [],
  };
  const key = join(root, "server.key");
  const cert = join(root, "server.pem");
  const generated = Bun.spawnSync(
    [
      "/usr/bin/openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-config",
      "/dev/null",
      "-addext",
      "subjectAltName=DNS:localhost",
    ],
    { stdout: "ignore", stderr: "pipe", env: { PATH: "/usr/bin:/bin", HOME: root } },
  );
  assert.equal(generated.exitCode, 0, generated.stderr.toString());
  const tls = { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  const issuer = join(root, "issuer");
  await initializeRunnerCoordinator(issuer);
  chmodSync(key, 0o600);
  const objectBytes = new Map<string, Uint8Array>();
  const objectRequests: string[] = [];
  const objectServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      assert(request.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 "));
      const path = new URL(request.url).pathname;
      objectRequests.push(request.method);
      if (request.method === "PUT") {
        objectBytes.set(path, new Uint8Array(await request.arrayBuffer()));
        return new Response(null, { headers: { etag: '"fixture"' } });
      }
      return new Response(objectBytes.get(path) ?? null, {
        status: objectBytes.has(path) ? 200 : 404,
      });
    },
  });
  const objects = createS3RunnerTranscriptObjects({
    bucket: "fixture-transcripts",
    client: new S3Client({
      bucket: "fixture-transcripts",
      endpoint: `http://127.0.0.1:${objectServer.port}`,
      region: "fixture",
      accessKeyId: "fixture-access",
      secretAccessKey: "fixture-secret",
    }),
  });
  const advertised = "001e# service=git-upload-pack\n0000";
  const hostRequests: string[] = [];
  const gitHost = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname, search } = new URL(request.url);
      hostRequests.push(`${request.method} ${pathname}${search}`);
      return new Response(advertised, {
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
      });
    },
  });
  const host = createFakeRepositoryAccess({
    "fixture/repository": `http://127.0.0.1:${gitHost.port}/repository.git`,
  });
  const coordinatorOptions = {
    root: issuer,
    tls,
    hostname: "127.0.0.1",
    now: () => now,
    onError: (error: unknown) => {
      throw error;
    },
    repositoryAccess: {
      host,
      github: {
        async mintInstallationToken(): Promise<never> {
          throw new Error("A runner gets no repository token");
        },
      },
      installationForRepository: async () => null,
    },
    transcripts: { objects, key: randomBytes(32) },
  };
  let coordinator = await openRunnerCoordinator({
    eventKey: Buffer.alloc(32, 7),
    ...coordinatorOptions,
    db,
    port: 0,
  });
  now = Date.now();
  const enrollment = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls,
    fetch: (request) => coordinator.hostEnrollment(request),
  });
  const options = {
    root: join(root, "daemon"),
    controlPlaneUrl: `https://localhost:${enrollment.port}`,
    runnerApiUrl: `https://localhost:${coordinator.port}`,
    serverCa: tls.cert,
    allowedRepositories: ["fixture/repository"],
    now: () => now,
  };
  let daemon = openRunnerDaemon(options);
  const gitRead = async (runId: string, repository = "fixture/repository", generation = 1) => {
    const relay = await daemon.gitRelay.open({ kind: "run", runId, generation, repository });
    try {
      const response = await fetch(`${relay.url}/info/refs?service=git-upload-pack`);
      return { status: response.status, body: await response.text() };
    } finally {
      await relay.close();
    }
  };
  const statusError = (status: number) => (error: unknown) =>
    error instanceof RunnerRequestError && error.status === status;
  try {
    const enrollmentGrant = await coordinator.control.createEnrollment(principal, {
      name: "Coordinator data",
    });
    const enrolled = await daemon.enroll("Coordinator data", enrollmentGrant.token);
    if (enrolled.phase !== "paired") throw new Error("Runner enrollment failed");
    const { runnerId } = enrolled;
    await db.run(function* (q) {
      yield* q.exec(
        q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
      );
    });
    const item = await insertQueuedItem(db, { id: "relay-item", now, sessionKey: "relay-session" });
    const { run } = await beginImplementRun(db, item.id, now);
    await recordLinearInstallation(db, {
      organizationId: "relay-org",
      oauthClientId: "fixture",
      appUserId: "app",
      sessionId: "relay-session",
      teamId: "team",
      observedAtMs: now,
    });
    await bindLinearSessionTask(db, "relay-session", item.delegationId, {
      actorId: "relay-owner",
    });
    const repository = { id: "fixture/repository", baseSha: "a".repeat(40) };
    await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: workspace.id, repository: "fixture/repository", teamId: "team" }),
    );
    const command: Extract<RunnerCommand, { type: "run" }> = {
      type: "run",
      id: workspaceId(),
      runnerId,
      workspaceId: workspace.id,
      issuedAt: now,
      expiresAt: now + 300_000,
      runId: run.id,
      itemId: item.id,
      generation: 1,
      repository,
      profile: { agent: "codex", model: "scripted" },
      prompt: "Relay fixture evidence",
    };
    await coordinator.work.assign(command);
    const grant = await daemon.issueRunGrant(run.id, { commandId: command.id, generation: 1 });
    assert.equal((await daemon.pollCommands()).rejected.length, 0);
    assert.equal(daemon.pendingCommands()[0]?.id, command.id);
    assert.deepEqual(await gitRead(run.id), { status: 200, body: advertised });
    assert.deepEqual(hostRequests, ["GET /repository.git/info/refs?service=git-upload-pack"]);
    assert.deepEqual(host.calls, ["read fixture/repository"]);
    assert.equal((await gitRead(run.id, "fixture/other")).status, 403);
    host.answers.read = { state: "refused", message: "No access" };
    assert.equal((await gitRead(run.id)).status, 403);
    host.answers = {};
    assert.equal(hostRequests.length, 1);
    observe("a normal coordinator reads a run's repository from the host for its runner", true, {
      hostRequests,
      otherRepository: 403,
    });
    const bytes = Buffer.alloc(RUNNER_ARTIFACT_CHUNK_BYTES + 19, 65);
    const artifact = {
      id: randomUUID(),
      path: "evidence/report.txt",
      displayName: "Report",
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      sha256: hash(bytes),
      attachToIssue: true,
    };
    const artifactChunk = (index: number) => ({
      generation: 1,
      artifact,
      index,
      data: bytes
        .subarray(index * RUNNER_ARTIFACT_CHUNK_BYTES, (index + 1) * RUNNER_ARTIFACT_CHUNK_BYTES)
        .toString("base64"),
    });
    await daemon.uploadArtifact(run.id, artifactChunk(0), grant.token);
    await daemon.uploadArtifact(run.id, artifactChunk(1), grant.token);
    await daemon.uploadArtifact(run.id, artifactChunk(0), grant.token);
    assert.deepEqual(
      Buffer.from(
        await (await coordinator.artifacts.snapshot(run.id, 1, artifact)).bytes.arrayBuffer(),
      ),
      bytes,
    );
    const executionId = workspaceId(now);
    const transcriptBytes = Buffer.alloc(RUNNER_TRANSCRIPT_CHUNK_BYTES + 21, 66);
    const transcriptChunk = (offset: number) => {
      const part = transcriptBytes.subarray(offset, offset + RUNNER_TRANSCRIPT_CHUNK_BYTES);
      return {
        generation: 1,
        executionId,
        offset,
        sha256: hash(part),
        data: part.toString("base64"),
      };
    };
    await daemon.uploadTranscript(run.id, transcriptChunk(0), grant.token);
    await daemon.uploadTranscript(
      run.id,
      transcriptChunk(RUNNER_TRANSCRIPT_CHUNK_BYTES),
      grant.token,
    );
    const finish = {
      generation: 1,
      executionId,
      offset: transcriptBytes.length,
      sizeBytes: transcriptBytes.length,
      sha256: hash(transcriptBytes),
    };
    const receipt = await daemon.finishTranscript(run.id, finish, grant.token);
    assert(receipt.uri.startsWith("paws-run-file:transcript/paws/transcripts/"));
    assert(
      ![...objectBytes.values()].some((stored) =>
        Buffer.from(stored).includes(transcriptBytes.subarray(0, 64)),
      ),
    );
    assert.deepEqual(
      await coordinator.transcripts!.download(run.id, 1, executionId),
      transcriptBytes,
    );
    assert(objectRequests.includes("PUT") && objectRequests.includes("GET"));
    observe(
      "normal coordinator persists artifacts and transcripts through production disk and S3 adapters",
      true,
      {
        artifactBytes: bytes.length,
        transcriptBytes: transcriptBytes.length,
        signedS3Requests: objectRequests.length,
      },
    );
    daemon.close();
    const port = coordinator.port;
    await coordinator.stop();
    coordinator = await openRunnerCoordinator({
      eventKey: Buffer.alloc(32, 7),
      ...coordinatorOptions,
      db,
      port,
    });
    daemon = openRunnerDaemon(options);
    assert.deepEqual(await daemon.uploadTranscript(run.id, transcriptChunk(0), grant.token), {
      offset: RUNNER_TRANSCRIPT_CHUNK_BYTES,
      duplicate: true,
    });
    assert.equal((await daemon.finishTranscript(run.id, finish, grant.token)).uri, receipt.uri);
    assert.deepEqual(
      Buffer.from(
        await (await coordinator.artifacts.snapshot(run.id, 1, artifact)).bytes.arrayBuffer(),
      ),
      bytes,
    );
    assert.equal((await gitRead(run.id)).status, 200);
    assert.notEqual((await gitRead(run.id, "fixture/repository", 2)).status, 200);
    await assert.rejects(
      daemon.uploadArtifact(run.id, artifactChunk(0), "A".repeat(43)),
      statusError(403),
    );
    await assert.rejects(
      daemon.uploadTranscript(run.id, { ...transcriptChunk(0), generation: 2 }, grant.token),
      statusError(409),
    );
    assert.equal(hostRequests.length, 2);
    observe(
      "coordinator reopen retains exact receipts and enforces grants and generation fences",
      true,
      { retainedArtifact: true, retainedTranscript: true, wrongGrant: 403, staleGeneration: 409 },
    );
    now += 60_001 + RUNNER_LEASE_GRACE_MS;
    assert.notEqual((await gitRead(run.id)).status, 200);
    assert.equal(hostRequests.length, 2);
    await assert.rejects(
      daemon.uploadArtifact(run.id, artifactChunk(0), grant.token),
      statusError(409),
    );
    await assert.rejects(daemon.finishTranscript(run.id, finish, grant.token), statusError(409));
    await coordinator.control.setStatus(principal, runnerId, "revoked");
    await assert.rejects(daemon.uploadArtifact(run.id, artifactChunk(0), grant.token));
    observe("every mounted coordinator data route rejects expired leases and revoked peers", true, {
      leaseStatuses: [409, 409],
      revokedPeerDenied: true,
    });
  } finally {
    daemon.close();
    await enrollment.stop(true);
    await coordinator.stop();
    await gitHost.stop(true);
    await objectServer.stop(true);
    await close();
  }
}
