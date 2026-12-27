import assert from "node:assert/strict";
import { and, eq, sql } from "drizzle-orm";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  enrollRunner,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
  recordRunnerCapacity,
  type Db,
  type Q,
} from "../../src/db";
import { writeSecretFile } from "../../src/credentials";
import { openRunnerCoordinator } from "../../src/runner-coordinator";
import { describeRunnerCertificate } from "../../src/runner-identity";
import { verifyRunnerCommand, type RunnerHelperResult } from "../../src/runner-protocol";
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { request as https } from "node:https";
import { RUNNER_AUTHORITY, RUNNER_IDENTITIES, SERVER_TLS } from "../fixtures/runner-identity";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../../src/workspace";
import { tempStore } from "../pglite";
import { repositoryBinding } from "../repository-binding";

const write = (db: Db, query: (q: Q) => PromiseLike<unknown>) => db.run((q) => q.exec(query(q)));

export async function probeRunnerSessionHelpers(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const identity = join(root, "identity");
  mkdirSync(identity, { mode: 0o700 });
  writeSecretFile(join(identity, "runner-authority.json"), JSON.stringify(RUNNER_AUTHORITY), true);
  const { privateKey } = generateKeyPairSync("ed25519");
  writeSecretFile(
    join(identity, "runner-command-key.pem"),
    privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    true,
  );
  const signingKey = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
  const trustedKeys = new Map([
    [createHash("sha256").update(signingKey).digest("hex"), createPublicKey(signingKey)],
  ]);
  const tls = SERVER_TLS;
  const { db, close } = await tempStore();
  let now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  const principal = {
    workspaceId: workspace.id,
    userId,
    role: "admin" as const,
    authenticatedAt: now,
    teamIds: [],
  };
  const errors: unknown[] = [];
  const options = {
    root: identity,
    tls,
    hostname: "127.0.0.1",
    onError: (error: unknown) => errors.push(error),
    now: () => now,
  };
  let coordinator = await openRunnerCoordinator({
    eventKey: Buffer.alloc(32, 7),
    ...options,
    db,
    port: 0,
  });
  const runnerPort = coordinator.port;
  async function pair(name: string, runner: (typeof RUNNER_IDENTITIES)[number]) {
    const { token } = await coordinator.control.createEnrollment(principal, { name });
    const runnerId = workspaceId(now);
    await enrollRunner(db, {
      tokenHash: workspaceTokenHash(token),
      runnerId,
      name,
      certificate: describeRunnerCertificate(runner.certificate),
      now,
    });
    await coordinator.control.setStatus(principal, runnerId, "active");
    await recordRunnerCapacity(db, runnerId, 1, 1, 1);
    return runnerId;
  }
  try {
    const runnerId = await pair("Session helper runner", RUNNER_IDENTITIES[0]);
    const { key, certificate } = RUNNER_IDENTITIES[0];
    async function call(path: string, value?: unknown) {
      return await new Promise<{ status: number; body: Record<string, unknown> }>(
        (resolve, reject) => {
          const request = https(
            {
              hostname: "127.0.0.1",
              port: coordinator.port,
              path,
              method: value === undefined ? "GET" : "POST",
              ca: tls.cert,
              key,
              cert: certificate,
              agent: false,
              headers: value === undefined ? {} : { "content-type": "application/json" },
            },
            (response) => {
              const chunks: Buffer[] = [];
              response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
              response.on("end", () =>
                resolve({
                  status: response.statusCode!,
                  body: Buffer.concat(chunks).length
                    ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
                    : {},
                }),
              );
              response.on("error", reject);
            },
          );
          request.on("error", reject);
          request.end(value === undefined ? undefined : JSON.stringify(value));
        },
      );
    }
    await recordLinearInstallation(db, {
      organizationId: "org",
      oauthClientId: "app",
      appUserId: "app-user",
      sessionId: "session",
      teamId: "team",
      observedAtMs: now,
    });
    const input = {
      runnerId: runnerId,
      sessionId: "session",
      purpose: "conversation" as const,
      conversation: { itemId: "item", runId: "run", resumeSessionId: "resume" },
      profile: { agent: "codex" as const, model: null },
      prompt: "Explain this request",
    };
    assert.deepEqual(
      await db.run((q) => q.all(q.orm.select({ id: q.t.workItem.id }).from(q.t.workItem))),
      [],
    );
    const first = await coordinator.helpers.dispatch(input);
    await assert.rejects(coordinator.work.enqueue(first.command), /session assignment/);
    const queued = await call("/v1/helper-commands");
    assert.equal(queued.status, 200);
    assert(Array.isArray(queued.body.commands));
    assert.equal(queued.body.commands.length, 1);
    const verified = verifyRunnerCommand(queued.body.commands[0], {
      trustedKeys,
      runnerId: runnerId,
      workspaceId: workspace.id,
      now,
      allowedRepositories: [],
      claimCommand: () => true,
    });
    assert(verified.ok);
    assert.deepEqual(verified.command, first.command);
    observe("signed helper work is authorized before any task run or repository exists", true, {
      workItems: 0,
      purpose: first.command.purpose,
      sessionGeneration: first.command.sessionGeneration,
      mTLS: true,
    });
    await assert.rejects(coordinator.helpers.dispatch(input), /busy/);
    assert.equal((await call(`/v1/helper-commands/${first.command.id}/ack`, {})).status, 200);
    assert.equal((await call(`/v1/helper-commands/${first.command.id}/ack`, {})).status, 200);
    assert.deepEqual((await call("/v1/helper-commands")).body.commands, []);
    assert.equal(
      (await call(`/v1/helper-commands/${first.command.id}/lease`, {})).body.expiresAt,
      first.command.expiresAt,
    );
    const result: RunnerHelperResult = {
      executionId: workspaceId(),
      commandId: first.command.id,
      role: "implementer",
      stopReason: "end_turn",
      cancelled: false,
      timedOut: false,
      authRequired: false,
      agentExited: true,
      text: '{"mode":"answer"}',
    };
    assert.deepEqual((await call(`/v1/helper-commands/${first.command.id}/result`, result)).body, {
      duplicate: false,
    });
    assert.deepEqual((await call(`/v1/helper-commands/${first.command.id}/result`, result)).body, {
      duplicate: true,
    });
    assert.equal(
      (await call(`/v1/helper-commands/${first.command.id}/result`, { ...result, text: "changed" }))
        .status,
      403,
    );
    assert.equal(
      (
        await call(`/v1/helper-commands/${first.command.id}/result`, {
          ...result,
          candidateSha: "a".repeat(40),
        })
      ).status,
      403,
    );
    assert.deepEqual(await coordinator.helpers.result(first.command.id), result);
    await coordinator.stop();
    coordinator = await openRunnerCoordinator({
      eventKey: Buffer.alloc(32, 7),
      ...options,
      db,
      port: runnerPort,
    });
    assert.deepEqual(await coordinator.helpers.result(first.command.id), result);
    assert.deepEqual((await call("/v1/helper-commands")).body.commands, []);
    observe("helper acknowledgments and immutable results survive coordinator reopen", true, {
      exactRetry: true,
      changedResultDenied: true,
      candidateDenied: true,
      persisted: true,
    });
    await write(db, (q) =>
      q.orm
        .update(q.t.linearSession)
        .set({ generation: sql`${q.t.linearSession.generation} + 1` })
        .where(eq(q.t.linearSession.sessionId, "session")),
    );
    assert.equal((await call(`/v1/helper-commands/${first.command.id}/lease`, {})).status, 409);
    assert.equal(
      (await call(`/v1/helper-commands/${first.command.id}/result`, result)).status,
      409,
    );
    await assert.rejects(coordinator.helpers.result(first.command.id), /authority changed/);
    await coordinator.helpers.finish(first.command.id);
    observe("a newer request in the session fences the old helper and its result", true, {
      oldGeneration: first.command.sessionGeneration,
      leaseStatus: 409,
      resultStatus: 409,
    });
    const selected = await coordinator.helpers.dispatch(input);
    assert.equal(selected.command.sessionGeneration, 1);
    assert.equal(selected.command.purpose, "conversation");
    const item = await insertQueuedItem(db, { id: "task", sessionKey: "session", now });
    const { run } = await beginImplementRun(db, item.id, now);
    await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "owner" });
    const repository = { id: "acme/app", baseSha: "a".repeat(40) };
    await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
    await write(db, (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: workspace.id, repository: "acme/app", teamId: "team" }),
    );
    const workCommand = {
      id: workspaceId(),
      runnerId: runnerId,
      workspaceId: workspace.id,
      issuedAt: now,
      expiresAt: now + 120_000,
      type: "run" as const,
      runId: run.id,
      itemId: item.id,
      generation: 1,
      repository,
      profile: input.profile,
      prompt: "Implement task",
    };
    await coordinator.work.assign(workCommand);
    await coordinator.helpers.finish(selected.command.id);
    await coordinator.helpers.finish((await coordinator.helpers.dispatch(input)).command.id);
    await coordinator.work.finish(run.id, 1);
    observe("an open helper leaves the agent slot free", true, {
      helperThenRunAccepted: true,
      runThenConversationAccepted: true,
    });
    const stopped = await coordinator.helpers.dispatch(input);
    const stop = (stoppedAt: number | null) =>
      write(db, (q) =>
        q.orm
          .update(q.t.linearSession)
          .set({ stoppedAt })
          .where(eq(q.t.linearSession.sessionId, "session")),
      );
    await stop(now);
    assert.equal((await call(`/v1/helper-commands/${stopped.command.id}/lease`, {})).status, 409);
    await coordinator.helpers.finish(stopped.command.id);
    await stop(null);
    const expired = await coordinator.helpers.dispatch(input);
    now = expired.command.expiresAt;
    assert.equal((await call(`/v1/helper-commands/${expired.command.id}/lease`, {})).status, 409);
    assert.deepEqual((await call("/v1/helper-commands")).body.commands, []);
    await coordinator.helpers.finish(expired.command.id);
    observe("Stop and exact helper expiry fence delivery and execution authority", true, {
      stopStatus: 409,
      expiryStatus: 409,
      durationMs: 60_000,
    });
    await recordLinearInstallation(db, {
      organizationId: "other-org",
      oauthClientId: "app",
      appUserId: "app-user",
      sessionId: "other-session",
      teamId: "team",
      observedAtMs: now,
    });
    await assert.rejects(
      coordinator.helpers.dispatch({ ...input, sessionId: "other-session" }),
      /authority changed/,
    );
    const fenced = await coordinator.helpers.dispatch(input);
    await write(db, (q) =>
      q.orm
        .update(q.t.runner)
        .set({ fence: sql`${q.t.runner.fence} + 1` })
        .where(eq(q.t.runner.id, runnerId)),
    );
    await assert.rejects(coordinator.helpers.result(fenced.command.id), /identity changed/);
    await coordinator.helpers.finish(fenced.command.id);
    const removed = await coordinator.helpers.dispatch(input);
    const membership = (active: number) =>
      write(db, (q) =>
        q.orm
          .update(q.t.workspaceMember)
          .set({ active })
          .where(
            and(
              eq(q.t.workspaceMember.workspaceId, workspace.id),
              eq(q.t.workspaceMember.userId, userId),
            ),
          ),
      );
    await membership(0);
    await assert.rejects(
      coordinator.helpers.current(removed.command.id),
      /identity is unavailable/,
    );
    await membership(1);
    observe(
      "workspace membership, organization and runner fences are rechecked for helper work",
      true,
      {
        wrongOrganizationDenied: true,
        removedMemberDenied: true,
        changedFenceDenied: true,
      },
    );
    await coordinator.helpers.finish(removed.command.id);
    const replacement = await pair("Revoked helper runner", RUNNER_IDENTITIES[1]);
    const pending = await coordinator.helpers.dispatch({ ...input, runnerId: replacement });
    await coordinator.control.setStatus(principal, replacement, "revoked");
    await assert.rejects(
      coordinator.helpers.current(pending.command.id),
      /identity is unavailable/,
    );
    await assert.rejects(coordinator.helpers.commands(replacement), /identity is unavailable/);
    observe("administrative runner revocation prevents helper result acceptance", true, {
      revoked: true,
    });
    assert.deepEqual(errors, []);
  } finally {
    await coordinator.stop();
    await close();
  }
}

if (import.meta.main) {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "paws-session-helpers-"));
  const observations: unknown[] = [];
  await probeRunnerSessionHelpers(root, (name, passed, observed) =>
    observations.push({ name, passed, observed }),
  );
  writeFileSync(join(root, "observations.json"), JSON.stringify(observations, null, 2));
  process.stdout.write(JSON.stringify({ root, observations: observations.length }) + "\n");
}
