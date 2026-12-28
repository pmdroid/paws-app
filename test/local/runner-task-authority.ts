import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  changeLinearTeamAccess,
  consumeWorkspaceBootstrap,
  getLinearSessionAccess,
  insertQueuedItem,
  recordLinearInstallation,
  revokeLinearInstallation,
  saveTaskMode,
  saveTaskModeSteps,
  type Q,
} from "../../src/db";
import { RUNNER_ARTIFACT_CHUNK_BYTES } from "../../src/runner-artifacts";
import { initializeRunnerCoordinator, openRunnerCoordinator } from "../../src/runner-coordinator";
import { openRunnerDaemon, RunnerRequestError } from "../../src/runner-daemon";
import {
  RunnerCommandSchema,
  type RunnerCommand,
  type RunnerResult,
} from "../../src/runner-protocol";
import { createFakeRunnerTranscriptObjects } from "../../src/runner-transcripts";
import { saveAndStartWork } from "../../src/work-start";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../../src/workspace";
import { tempStore } from "../pglite";
import { repositoryBinding } from "../repository-binding";
import { repositorySourceFor } from "../../src/local-repositories";

const fakeTool = { name: "fake_consult", description: "Ask a fake agent.", inputSchema: {} };

export async function probeRunnerTaskAuthority(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
  scenario: "linear" | "paws" | "inputs" = "linear",
) {
  const downloadInputs = scenario === "inputs";
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const { db, close } = await tempStore();
  const write = (query: (q: Q) => PromiseLike<unknown>) => db.run((q) => q.exec(query(q)));
  let now = Date.now();
  const userId = workspaceId();
  await write((q) =>
    q.orm.insert(q.t.workspaceUser).values({
      id: userId,
      ...(scenario === "paws" ? { githubId: 1 } : { linearUserId: "task-owner" }),
      name: "Owner",
      email: "owner@example.invalid",
    }),
  );
  // Why: Only an empty Paws can claim its first admin. The second workspace tests cross-workspace denial.
  const firstWorkspace =
    scenario === "paws"
      ? await consumeWorkspaceBootstrap(db, {
          id: workspaceId(),
          organizationId: null,
          name: "Standalone",
          userId,
          tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, null, now)),
          now,
        })
      : null;
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "task-org",
    name: "Tasks",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "task-org", now)),
    now,
  });
  const identity = join(root, "identity");
  await initializeRunnerCoordinator(identity);
  const key = join(root, "server.key");
  const cert = join(root, "server.pem");
  const certificate = Bun.spawnSync([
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
    "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ]);
  assert.equal(certificate.exitCode, 0, certificate.stderr.toString());
  chmodSync(key, 0o600);
  const tls = { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  const objects = createFakeRunnerTranscriptObjects();
  const hostReads: string[] = [];
  let onRead: (() => Promise<unknown>) | undefined;
  const gitHost = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response("0000", {
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
      }),
  });
  const coordinator = await openRunnerCoordinator({
    eventKey: Buffer.alloc(32, 7),
    root: identity,
    db,
    tls,
    hostname: "127.0.0.1",
    port: 0,
    now: () => now,
    transcripts: { objects, key: randomBytes(32) },
    repositoryAccess: {
      source: repositorySourceFor({
        async gitAccess(repository, mode) {
          hostReads.push(`${mode} ${repository}`);
          await onRead?.();
          const url = `http://127.0.0.1:${gitHost.port}/repository.git`;
          return { state: "ready", value: { url, signIn: null } };
        },
      }),
    },
    onError(error) {
      throw error;
    },
  });
  now = Date.now();
  const enrollment = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls,
    fetch: (request) => coordinator.hostEnrollment(request),
  });
  const openDaemon = (name: string) =>
    openRunnerDaemon({
      root: join(root, name),
      controlPlaneUrl: `https://localhost:${enrollment.port}`,
      runnerApiUrl: `https://localhost:${coordinator.port}`,
      serverCa: tls.cert,
      allowedRepositories: ["fixture/repository"],
      now: () => now,
    });
  const daemon = openDaemon("daemon");
  const gitRead = async (runId: string) => {
    const target = { kind: "run" as const, runId, generation: 1, repository: "fixture/repository" };
    const relay = await daemon.gitRelay.open(target);
    try {
      return (await fetch(`${relay.url}/info/refs?service=git-upload-pack`)).status;
    } finally {
      await relay.close();
    }
  };
  const status = (code: number) => (error: unknown) =>
    error instanceof RunnerRequestError && error.status === code;
  const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
  async function probeStandalone(runnerId: string, standalone: { id: string }) {
    const actor = { workspaceId: standalone.id, userId };
    const pairing = await coordinator.control.createEnrollment(
      { ...actor, role: "admin", authenticatedAt: now, teamIds: [] },
      { name: "Standalone runner" },
    );
    let local = openDaemon("standalone");
    try {
      const paired = await local.enroll("Standalone runner", pairing.token);
      assert(paired.phase === "paired");
      await write((q) =>
        q.orm
          .update(q.t.runner)
          .set({ status: "active" })
          .where(eq(q.t.runner.id, paired.runnerId)),
      );
      const member = (active: number, role = "admin") =>
        write((q) =>
          q.orm
            .update(q.t.workspaceMember)
            .set({ active, role })
            .where(
              and(
                eq(q.t.workspaceMember.workspaceId, standalone.id),
                eq(q.t.workspaceMember.userId, userId),
              ),
            ),
        );
      for (const purpose of ["answer", "plan", "artifact"] as const) {
        const started = await saveAndStartWork(db, {
          actor,
          title: purpose,
          brief: "Respond in Paws",
          mode: purpose,
          idempotencyKey: purpose,
          now,
        });
        assert(started.ok);
        const { item } = started;
        const { run } = await beginImplementRun(db, item.id, now);
        const scope = () => coordinator.work.scopeTask(run.id, standalone.id, userId);
        const task = await scope();
        assert.equal(task.sessionId, item.sessionId);
        assert.equal(task.sessionGeneration, 0);
        assert.equal(task.repository, undefined);
        assert.equal(task.purpose, purpose);
        assert.equal(task.publishArtifacts, purpose === "artifact");
        const command: Extract<RunnerCommand, { type: "task" }> = {
          type: "task",
          id: workspaceId(),
          runnerId: paired.runnerId,
          workspaceId: standalone.id,
          issuedAt: now,
          expiresAt: now + 300_000,
          runId: run.id,
          itemId: item.id,
          generation: 1,
          sessionId: task.sessionId,
          sessionGeneration: task.sessionGeneration,
          taskModeGeneration: task.taskModeGeneration,
          purpose,
          profile: { agent: "codex", model: "scripted" },
          prompt: "Respond in Paws",
        };
        await assert.rejects(
          coordinator.work.assign({ ...command, workspaceId: workspace.id, runnerId }),
          /Paws response task authority changed/,
        );
        await assert.rejects(
          coordinator.work.scopeTask(run.id, standalone.id, "other-user"),
          /Paws response task authority changed/,
        );
        await assert.rejects(coordinator.work.assign({ ...command, sessionGeneration: 1 }));
        const assigned = await coordinator.work.assign(command);
        assert((await local.pollCommands()).commands.some((c) => c.id === command.id));
        local.close();
        local = openDaemon("standalone");
        now += 1000;
        const live = { runId: run.id, generation: 1 };
        const renewed = await local.heartbeat(undefined, undefined, undefined, [live]);
        assert(
          renewed.leases.some(
            (lease) => lease.runId === run.id && lease.expiresAt > assigned.leaseUntil,
          ),
        );
        const grant = await local.issueRunGrant(run.id, { commandId: command.id, generation: 1 });
        const result: RunnerResult = {
          executionId: workspaceId(),
          commandId: command.id,
          role: "implementer",
          stopReason: "end_turn",
          timedOut: false,
          cancelled: false,
          authRequired: false,
          agentExited: true,
        };
        const submit = () => local.postResult(run.id, 1, result, grant.token);
        await member(0);
        await assert.rejects(scope(), /Paws response task authority changed/);
        await assert.rejects(
          coordinator.results.submit({
            ...live,
            runnerId: paired.runnerId,
            token: grant.token,
            result,
          }),
          /Runner identity is unavailable/,
        );
        await member(1, "observer");
        await assert.rejects(submit(), status(409));
        await member(1, "member");
        const updateTask = (generation: number, mode: string = purpose) =>
          write((q) =>
            q.orm
              .update(q.t.workItemTask)
              .set({ generation, mode })
              .where(eq(q.t.workItemTask.itemId, item.id)),
          );
        await updateTask(task.taskModeGeneration + 1);
        await assert.rejects(submit(), status(409));
        await updateTask(task.taskModeGeneration, purpose === "answer" ? "plan" : "answer");
        await assert.rejects(submit(), status(409));
        await updateTask(task.taskModeGeneration);
        const bytes = Buffer.from("a,b\n".repeat(RUNNER_ARTIFACT_CHUNK_BYTES / 4 + 1));
        const artifact = {
          id: randomUUID(),
          path: "report.csv",
          displayName: "report.csv",
          mimeType: "text/csv",
          sizeBytes: bytes.length,
          sha256: hash(bytes),
          attachToIssue: false,
        };
        const upload = (index: number) => {
          const start = index * RUNNER_ARTIFACT_CHUNK_BYTES;
          return local.uploadArtifact(
            run.id,
            {
              generation: 1,
              artifact,
              index,
              data: bytes.subarray(start, start + RUNNER_ARTIFACT_CHUNK_BYTES).toString("base64"),
            },
            grant.token,
          );
        };
        if (purpose === "artifact") await upload(0);
        else await assert.rejects(upload(0), status(403));
        const updateItem = (currentRunId: string, cancelRequested = 0) =>
          write((q) =>
            q.orm
              .update(q.t.workItem)
              .set({ currentRunId, cancelRequested })
              .where(eq(q.t.workItem.id, item.id)),
          );
        await updateItem(workspaceId());
        await assert.rejects(submit(), status(403));
        await updateItem(run.id, 1);
        if (purpose === "artifact") await assert.rejects(upload(1), status(403));
        await assert.rejects(submit(), status(403));
        await updateItem(run.id);
        if (purpose === "artifact") {
          await upload(1);
          await local.sendEvent(
            { ...live, sequence: 1, event: { type: "artifact", artifact } },
            grant.token,
          );
          assert.deepEqual(
            Buffer.from(
              await (await coordinator.artifacts.snapshot(run.id, 1, artifact)).bytes.arrayBuffer(),
            ),
            bytes,
          );
        }
        assert.deepEqual(await submit(), { duplicate: false });
        assert.deepEqual(await coordinator.results.read(run.id, 1, command.id), result);
        await coordinator.work.finish(run.id, 1);
        await assert.rejects(submit(), status(409));
        await local.acknowledgeCommand(command.id);
        await member(1);
        assert.equal(hostReads.length, 0);
        observe(`standalone ${purpose} keeps its Paws session and checks live access`, true, {
          purpose,
        });
      }
      const sourced = await saveAndStartWork(db, {
        actor,
        title: "From Linear",
        brief: "Missing session",
        mode: "answer",
        idempotencyKey: "missing",
        source: { provider: "linear", externalId: "issue-1", key: "EX-1" },
        now,
      });
      assert(sourced.ok);
      const missing = await beginImplementRun(db, sourced.item.id, now);
      await assert.rejects(
        coordinator.work.scopeTask(missing.run.id, standalone.id, userId),
        /Linear task access is unavailable/,
      );
      await write((q) =>
        q.orm
          .update(q.t.workItem)
          .set({ sessionKey: "gone" })
          .where(eq(q.t.workItem.id, sourced.item.id)),
      );
      await assert.rejects(
        coordinator.work.scopeTask(missing.run.id, standalone.id, userId),
        /Linear task access is unavailable/,
      );
    } finally {
      local.close();
    }
  }
  try {
    const enrollmentGrant = await coordinator.control.createEnrollment(
      { workspaceId: workspace.id, userId, role: "admin", authenticatedAt: now, teamIds: [] },
      { name: "Response task proof" },
    );
    const enrolled = await daemon.enroll("Response task proof", enrollmentGrant.token);
    if (enrolled.phase !== "paired") throw new Error("Runner enrollment failed");
    const { runnerId } = enrolled;
    await write((q) =>
      q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
    );
    if (firstWorkspace) return await probeStandalone(runnerId, firstWorkspace);
    const repository = { id: "fixture/repository", baseSha: "a".repeat(40) };
    await write((q) =>
      q.orm.insert(q.t.workspaceRepository).values({
        workspaceId: workspace.id,
        repository: "fixture/repository",
        teamId: "team",
      }),
    );
    let taskCount = 0;
    let linearAccessAt = now;
    for (const purpose of ["answer", "plan", "artifact"] as const) {
      for (const withRepository of [false, true]) {
        const sessionId = `task-session-${++taskCount}`;
        const item = await insertQueuedItem(db, {
          id: `task-item-${taskCount}`,
          now,
          sessionKey: sessionId,
        });
        const { run } = await beginImplementRun(db, item.id, now);
        await recordLinearInstallation(db, {
          organizationId: "task-org",
          oauthClientId: "fixture",
          appUserId: "app",
          sessionId,
          teamId: "team",
          observedAtMs: now,
        });
        await bindLinearSessionTask(db, sessionId, item.delegationId, {
          actorId: "task-owner",
        });
        await saveTaskMode(db, item.id, purpose, 0, withRepository);
        if (withRepository)
          await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
        const scope = await coordinator.work.scopeTask(run.id, workspace.id);
        const command: Extract<RunnerCommand, { type: "task" }> = {
          id: workspaceId(),
          type: "task",
          runnerId,
          workspaceId: workspace.id,
          issuedAt: now,
          expiresAt: now + 300_000,
          runId: run.id,
          itemId: item.id,
          generation: 1,
          sessionId,
          sessionGeneration: scope.sessionGeneration,
          taskModeGeneration: scope.taskModeGeneration,
          purpose,
          profile: { agent: "codex", model: "scripted" },
          prompt: "Respond in Linear",
          ...(withRepository ? { repository } : {}),
        };
        command.inputFiles = await coordinator.inputs.stage(command.id, [
          {
            path: ".paws-linear-inputs/task/data.txt",
            mimeType: "text/plain",
            bytes: Buffer.from("Private task attachment"),
          },
        ]);
        const preparedTaskPrompt =
          "Full prepared task prompt 日本語" +
          (downloadInputs && purpose === "answer" && !withRepository ? "x".repeat(20_972_002) : "");
        command.promptContext = await coordinator.inputs.stagePrompt(
          command.id,
          preparedTaskPrompt,
        );
        assert.equal(scope.purpose, purpose);
        assert.equal(scope.repository !== undefined, withRepository);
        await assert.rejects(
          coordinator.work.assign({
            ...command,
            taskModeGeneration: command.taskModeGeneration + 1,
          }),
        );
        await assert.rejects(
          coordinator.work.assign({ ...command, sessionGeneration: command.sessionGeneration + 1 }),
        );
        await assert.rejects(coordinator.work.assign({ ...command, sessionId: "other-session" }));
        await assert.rejects(
          coordinator.work.assign({
            ...command,
            purpose: purpose === "answer" ? "artifact" : "answer",
          }),
        );
        await assert.rejects(
          coordinator.work.assign({
            ...command,
            repository: withRepository ? undefined : repository,
          }),
        );
        await assert.rejects(coordinator.work.assign({ ...command, tools: [fakeTool] }));
        assert.equal(
          RunnerCommandSchema.safeParse({ ...command, candidateSha: repository.baseSha }).success,
          false,
        );
        await coordinator.work.assign(command);
        const poll = await daemon.pollCommands();
        assert(poll.commands.some((value) => value.type === "task" && value.id === command.id));
        assert.equal(poll.rejected.length, 0);
        const grant = await daemon.issueRunGrant(run.id, { commandId: command.id, generation: 1 });
        const access = { runnerId, runId: run.id, generation: 1, token: grant.token };
        assert.equal((await coordinator.work.authorizeAsync(access)).branch, null);
        if (downloadInputs) {
          let grantReads = 0;
          const downloaded = await daemon.readInputs(
            command,
            async () => {
              grantReads++;
              return grant.token;
            },
            new AbortController().signal,
          );
          assert.equal(
            Buffer.from(downloaded.inputFiles[0]!).toString("utf8"),
            "Private task attachment",
          );
          assert.equal(Buffer.from(downloaded.promptContext!).toString("utf8"), preparedTaskPrompt);
          assert.equal(grantReads, 1 + Math.ceil(Buffer.byteLength(preparedTaskPrompt) / 524_288));
          await assert.rejects(
            daemon.readInputs(
              { ...command, prompt: "forged" },
              async () => grant.token,
              new AbortController().signal,
            ),
          );
          const readContext = coordinator.inputs.readContext;
          try {
            for (const alter of [
              (value: Awaited<ReturnType<typeof readContext>>) => ({
                ...value,
                commandId: "other-command",
              }),
              (value: Awaited<ReturnType<typeof readContext>>) => ({
                ...value,
                offset: value.offset + 1,
              }),
              (value: Awaited<ReturnType<typeof readContext>>) => ({ ...value, data: "AAAA" }),
              (value: Awaited<ReturnType<typeof readContext>>) => {
                const bytes = Buffer.alloc(Buffer.from(value.data, "base64").length, 120);
                return { ...value, data: bytes.toString("base64"), sha256: hash(bytes) };
              },
            ]) {
              coordinator.inputs.readContext = async (...args) => alter(await readContext(...args));
              await assert.rejects(
                daemon.readInputs(command, async () => grant.token, new AbortController().signal),
              );
            }
          } finally {
            coordinator.inputs.readContext = readContext;
          }
          const interrupted = new AbortController();
          await assert.rejects(
            daemon.readInputs(
              command,
              async () => {
                interrupted.abort();
                return grant.token;
              },
              interrupted.signal,
            ),
          );
          const stopped = new AbortController();
          stopped.abort();
          await assert.rejects(daemon.readInputs(command, async () => grant.token, stopped.signal));
        }
        const inputRequest = { commandId: command.id, generation: 1, offset: 0 };
        assert.equal(
          Buffer.from(
            (await coordinator.inputs.read(access, { ...inputRequest, fileId: 0 })).data,
            "base64",
          ).toString("utf8"),
          "Private task attachment",
        );
        assert.equal(
          Buffer.from(
            (await coordinator.inputs.readContext(access, inputRequest)).data,
            "base64",
          ).toString("utf8"),
          Buffer.from(preparedTaskPrompt).subarray(0, 524_288).toString("utf8"),
        );
        const readsBefore = hostReads.length;
        assert.equal(await gitRead(run.id), withRepository ? 200 : 403);
        assert.equal(hostReads.length, readsBefore + Number(withRepository));
        await assert.rejects(
          daemon.sendEvent(
            {
              runId: run.id,
              generation: 1,
              sequence: 1,
              event: { type: "candidate", sha: repository.baseSha },
            },
            grant.token,
          ),
          status(403),
        );
        await daemon.sendEvent(
          {
            runId: run.id,
            generation: 1,
            sequence: 1,
            event: { type: "question", text: "Which format?", options: ["Text"] },
          },
          grant.token,
        );
        await coordinator.results.answer({
          runId: run.id,
          generation: 1,
          sequence: 1,
          answer: "Text",
        });
        assert.deepEqual(await daemon.answers(run.id, 1, 0, grant.token), {
          answers: [{ sequence: 1, answer: "Text" }],
        });
        const bytes = Buffer.from("Complete answer\n");
        const executionId = workspaceId();
        const chunk = {
          generation: 1,
          executionId,
          offset: 0,
          sha256: hash(bytes),
          data: bytes.toString("base64"),
        };
        await daemon.uploadTranscript(run.id, chunk, grant.token);
        await daemon.finishTranscript(
          run.id,
          {
            generation: 1,
            executionId,
            offset: bytes.length,
            sha256: hash(bytes),
            sizeBytes: bytes.length,
          },
          grant.token,
        );
        assert.deepEqual(await coordinator.transcripts!.download(run.id, 1, executionId), bytes);
        const artifact = {
          id: randomUUID(),
          path: "deliverables/report.txt",
          displayName: "Report",
          mimeType: "text/plain",
          sizeBytes: bytes.length,
          sha256: hash(bytes),
          attachToIssue: true,
        };
        if (purpose === "artifact") {
          await daemon.uploadArtifact(
            run.id,
            { generation: 1, artifact, index: 0, data: bytes.toString("base64") },
            grant.token,
          );
          await daemon.sendEvent(
            { runId: run.id, generation: 1, sequence: 2, event: { type: "artifact", artifact } },
            grant.token,
          );
          assert.deepEqual(
            Buffer.from(
              await (await coordinator.artifacts.snapshot(run.id, 1, artifact)).bytes.arrayBuffer(),
            ),
            bytes,
          );
        } else
          await assert.rejects(
            daemon.sendEvent(
              { runId: run.id, generation: 1, sequence: 2, event: { type: "artifact", artifact } },
              grant.token,
            ),
            status(403),
          );
        const result: RunnerResult = {
          executionId,
          commandId: command.id,
          role: "implementer",
          stopReason: "end_turn",
          timedOut: false,
          cancelled: false,
          authRequired: false,
          agentExited: true,
        };
        await assert.rejects(
          daemon.postResult(
            run.id,
            1,
            { ...result, candidateSha: repository.baseSha },
            grant.token,
          ),
          status(403),
        );
        await assert.rejects(
          daemon.postResult(run.id, 1, { ...result, reviewText: "[]" }, grant.token),
          status(403),
        );
        await assert.rejects(
          daemon.postResult(run.id, 1, { ...result, role: "reviewer" }, grant.token),
          status(403),
        );
        const accessEvent = () => ({
          organizationId: "task-org",
          oauthClientId: "fixture",
          eventKey: randomUUID(),
          createdAtMs: ++linearAccessAt,
        });
        const teamAccess = (addedTeamIds: string[], removedTeamIds: string[]) =>
          changeLinearTeamAccess(db, {
            ...accessEvent(),
            appUserId: "app",
            canAccessAllPublicTeams: false,
            addedTeamIds,
            removedTeamIds,
          });
        const losses: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
          [
            "revoked",
            () => revokeLinearInstallation(db, accessEvent()),
            () =>
              write((q) =>
                q.orm.update(q.t.linearAppRevocation).set({ restoredAfter: ++linearAccessAt }),
              ),
          ],
          ["team_removed", () => teamAccess([], ["team"]), () => teamAccess(["team"], [])],
        ];
        for (const [lost, lose, restore] of losses) {
          await lose();
          assert.equal(await getLinearSessionAccess(db, sessionId), lost);
          for (const claim of [
            () => coordinator.work.scopeTask(run.id, workspace.id),
            () => coordinator.work.assign(command),
          ])
            await assert.rejects(claim, /Linear task access is unavailable/);
          await assert.rejects(
            daemon.issueRunGrant(run.id, { commandId: command.id, generation: 1 }),
            status(403),
          );
          await assert.rejects(daemon.postResult(run.id, 1, result, grant.token), status(403));
          await restore();
          assert.equal(await getLinearSessionAccess(db, sessionId), "allowed");
          assert.equal(await coordinator.results.read(run.id, 1, command.id), null);
        }
        assert.deepEqual(await daemon.postResult(run.id, 1, result, grant.token), {
          duplicate: false,
        });
        assert.deepEqual(await daemon.postResult(run.id, 1, result, grant.token), {
          duplicate: true,
        });
        const task = (q: Q) => eq(q.t.workItemTask.itemId, item.id);
        const taskSet = (set: (q: Q) => Record<string, unknown>) => () =>
          write((q) => q.orm.update(q.t.workItemTask).set(set(q)).where(task(q)));
        const taskGeneration = (step: number) =>
          taskSet((q) => ({ generation: sql`${q.t.workItemTask.generation} + ${step}` }));
        if (withRepository) {
          onRead = taskGeneration(1);
          assert.equal(await gitRead(run.id), 409);
          onRead = undefined;
          await taskGeneration(-1)();
        }
        const session = (set: (q: Q) => Record<string, unknown>) => () =>
          write((q) =>
            q.orm
              .update(q.t.linearSession)
              .set(set(q))
              .where(eq(q.t.linearSession.sessionId, sessionId)),
          );
        const flipContext = taskSet((q) => ({
          repositoryContext: sql`1 - ${q.t.workItemTask.repositoryContext}`,
        }));
        const flipMode = taskSet((q) => ({
          mode: sql`CASE ${q.t.workItemTask.mode} WHEN 'answer' THEN 'artifact' ELSE 'answer' END`,
        }));
        const cancel = (cancelRequested: number) => () =>
          write((q) =>
            q.orm.update(q.t.workItem).set({ cancelRequested }).where(eq(q.t.workItem.id, item.id)),
          );
        const fences: [() => Promise<unknown>, () => Promise<unknown>, boolean][] = [
          [
            session((q) => ({ generation: sql`${q.t.linearSession.generation} + 1` })),
            session((q) => ({ generation: sql`${q.t.linearSession.generation} - 1` })),
            true,
          ],
          [session(() => ({ stoppedAt: 1 })), session(() => ({ stoppedAt: null })), true],
          [
            session(() => ({ organizationId: "other" })),
            session(() => ({ organizationId: "task-org" })),
            true,
          ],
          [taskGeneration(1), taskGeneration(-1), false],
          [flipContext, flipContext, false],
          [flipMode, flipMode, false],
          [cancel(1), cancel(0), false],
        ];
        for (const [change, restore, conflict] of fences) {
          await change();
          const issued = daemon.issueRunGrant(run.id, { commandId: command.id, generation: 1 });
          await (conflict ? assert.rejects(issued, status(409)) : assert.rejects(issued));
          await restore();
        }
        await coordinator.work.finish(run.id, 1);
        await daemon.acknowledgeCommand(command.id);
        observe(
          `signed ${purpose} task ${withRepository ? "with" : "without"} repository retains questions, sealed response and exact result authority`,
          true,
          {
            purpose,
            withRepository,
            noCandidate: true,
            authorityFences: 7,
            lostLinearAccess: losses.length,
            resultDuplicate: true,
          },
        );
        now = Date.now();
      }
    }
    {
      const sessionId = `task-session-${++taskCount}`;
      const item = await insertQueuedItem(db, {
        id: `task-item-${taskCount}`,
        now,
        sessionKey: sessionId,
      });
      const { run } = await beginImplementRun(db, item.id, now);
      await recordLinearInstallation(db, {
        organizationId: "task-org",
        oauthClientId: "fixture",
        appUserId: "app",
        sessionId,
        teamId: "team",
        observedAtMs: now,
      });
      await bindLinearSessionTask(db, sessionId, item.delegationId, { actorId: "task-owner" });
      await db.transaction((q) => saveTaskModeSteps(q, item.id, "plan", 0, false));
      const scope = await coordinator.work.scopeTask(run.id, workspace.id);
      assert.equal(scope.publishArtifacts, false);
      const command: Extract<RunnerCommand, { type: "task" }> = {
        id: workspaceId(),
        type: "task",
        runnerId,
        workspaceId: workspace.id,
        issuedAt: now,
        expiresAt: now + 300_000,
        runId: run.id,
        itemId: item.id,
        generation: 1,
        sessionId,
        sessionGeneration: scope.sessionGeneration,
        taskModeGeneration: scope.taskModeGeneration,
        purpose: "plan",
        profile: { agent: "codex", model: "scripted" },
        prompt: "Plan in Linear",
      };
      await assert.rejects(coordinator.work.assign({ ...command, publishArtifacts: true }));
      await assert.rejects(coordinator.work.assign({ ...command, tools: [fakeTool] }));
      await coordinator.work.assign(command);
      assert((await daemon.pollCommands()).commands.some((value) => value.id === command.id));
      const grant = await daemon.issueRunGrant(run.id, { commandId: command.id, generation: 1 });
      const bytes = Buffer.from("mock");
      const artifact = {
        id: randomUUID(),
        path: "mocks/screen.png",
        displayName: "screen.png",
        mimeType: "image/png",
        sizeBytes: bytes.length,
        sha256: hash(bytes),
        attachToIssue: false,
      };
      const event = {
        runId: run.id,
        generation: 1,
        sequence: 1,
        event: { type: "artifact" as const, artifact },
      };
      await assert.rejects(daemon.sendEvent(event, grant.token), status(403));
      await assert.rejects(
        daemon.sendEvent(
          { ...event, event: { type: "tool", name: fakeTool.name, arguments: {} } },
          grant.token,
        ),
        status(403),
      );
      await coordinator.work.finish(run.id, 1);
      await daemon.acknowledgeCommand(command.id);
      now = Date.now();
    }
    assert.deepEqual(new Set(hostReads), new Set(["read fixture/repository"]));
    assert.equal(hostReads.length, 6);
    await write((q) =>
      q.orm
        .update(q.t.workspaceMember)
        .set({ active: 0 })
        .where(
          and(
            eq(q.t.workspaceMember.workspaceId, workspace.id),
            eq(q.t.workspaceMember.userId, userId),
          ),
        ),
    );
    await assert.rejects(daemon.heartbeat());
    observe("membership removal fences the enrolled task runner", true, {
      heartbeatDenied: true,
    });
    if (downloadInputs)
      observe(
        "daemon downloads complete signed input and prompt bytes over current mTLS grants",
        true,
        {
          largestPromptBytes: Buffer.byteLength("Full prepared task prompt 日本語") + 20_972_002,
          repositoryVariants: 6,
          forgedCommandDenied: true,
          chunkAndFullDigestDenied: true,
          cancellationDenied: true,
        },
      );
  } finally {
    daemon.close();
    await enrollment.stop(true);
    await gitHost.stop(true);
    await coordinator.stop();
    await close();
  }
}
