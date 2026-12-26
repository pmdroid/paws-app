import { answeredCandidate } from "../published-candidate";
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { and, asc, count, eq } from "drizzle-orm";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
  saveTaskMode,
} from "../../src/db";
import { createRunnerControl } from "../../src/runner-control";
import { createRunnerKey, initializeRunnerAuthority } from "../../src/runner-identity";
import {
  runnerReleaseAtLeast,
  verifyRunnerCommand,
  RunnerResultSchema,
  MINIMUM_RUNNER_VERSION,
  type RunnerCommand,
  type RunnerResult,
} from "../../src/runner-protocol";
import { createRunnerResults } from "../../src/runner-results";
import { createRunnerWork } from "../../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../../src/workspace";
import { seed } from "../pglite-fixtures";
import { tempStore } from "../pglite";
import { repositoryBinding } from "../repository-binding";

type Observe = (name: string, passed: boolean, observed: unknown) => void;
export async function probeRunnerResults(root: string, observe: Observe) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const { db, close } = await tempStore();
  try {
    const now = Date.now();
    const userId = await putWorkspaceUser(db, {
      id: workspaceId(),
      linearUserId: "owner",
      name: "Owner",
      email: "owner@example.invalid",
    });
    const bootstrap = await issueWorkspaceBootstrap(db, "fixture-org", now);
    const workspace = await consumeWorkspaceBootstrap(db, {
      id: workspaceId(),
      organizationId: "fixture-org",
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
    });
    const client = await createRunnerKey(join(root, "client"));
    const pending = { name: "Result channel proof", csr: client.csr };
    const runnerId = (
      await control.enroll({
        ...pending,
        token: (
          await control.createEnrollment(
            { workspaceId: workspace.id, userId, role: "admin", authenticatedAt: now, teamIds: [] },
            pending,
          )
        ).token,
      })
    ).runnerId;
    await db.run(function* (q) {
      yield* q.exec(
        q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
      );
    });
    const item = await insertQueuedItem(db, {
      id: "result-item",
      now,
      sessionKey: "result-session",
    });
    const { run } = await beginImplementRun(db, item.id, now);
    await recordLinearInstallation(db, {
      organizationId: "fixture-org",
      oauthClientId: "fixture",
      appUserId: "app",
      sessionId: "result-session",
      teamId: "team",
      observedAtMs: now,
    });
    await bindLinearSessionTask(db, "result-session", item.delegationId, {
      actorId: "owner",
    });
    const repository = { id: "fixture/repository", baseSha: "a".repeat(40) };
    await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
    await seed(db, (q) =>
      q.orm.insert(q.t.workspaceRepository).values({
        workspaceId: workspace.id,
        repository: "fixture/repository",
        teamId: "team",
      }),
    );
    const keys = generateKeyPairSync("ed25519");
    const work = createRunnerWork({
      store: db,
      keyId: "fixture",
      privateKey: keys.privateKey,
      eventKey: Buffer.alloc(32, 7),
    });
    const results = createRunnerResults({ store: db, work });
    let generation = 0;
    function verify(envelope: unknown) {
      const verified = verifyRunnerCommand(envelope, {
        trustedKeys: new Map([["fixture", createPublicKey(keys.privateKey)]]),
        runnerId,
        workspaceId: workspace.id,
        now: Date.now(),
        allowedRepositories: ["fixture/repository"],
        claimCommand: () => true,
      });
      assert(verified.ok);
      return verified.command;
    }
    const toolReport = {
      name: "scan",
      exitCode: 1,
      durationMs: 5,
      stderrTail: "",
      output: {
        id: randomUUID(),
        path: "scan.out",
        displayName: "scan.out",
        mimeType: "application/octet-stream",
        sizeBytes: 0,
        sha256: "e".repeat(64),
        attachToIssue: false,
      },
    };
    const toolChecks = {
      type: "checks" as const,
      id: workspaceId(),
      runnerId,
      workspaceId: workspace.id,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 300000,
      runId: run.id,
      itemId: item.id,
      generation: ++generation,
      repository,
      closeoutRulesFirst: true as const,
      rulecheckMode: "shadow" as const,
      tool: {
        name: "scan",
        url: "https://tools.example/scan",
        sha256: "f".repeat(64),
        args: ["."],
        timeoutSeconds: 60,
      },
    };
    const assigned = verify((await work.assign(toolChecks)).envelope);
    assert.deepEqual(assigned.type === "checks" && assigned.tool, toolChecks.tool);
    const grant = { runnerId, runId: run.id, generation, commandId: toolChecks.id };
    const submission = {
      ...{ runnerId, runId: run.id, generation },
      token: (await work.issueGrant(grant)).token,
      result: {
        ...{ executionId: workspaceId(), commandId: toolChecks.id, role: "implementer" as const },
        ...{ stopReason: "end_turn" as const, timedOut: false, cancelled: false },
        ...{ authRequired: false, agentExited: true, toolReport },
      },
    };
    await assert.rejects(
      results.submit({
        ...submission,
        result: { ...submission.result, toolReport: { ...toolReport, name: "other" } },
      }),
      /binding is invalid/,
    );
    assert.deepEqual(await results.submit(submission), { duplicate: false });
    assert.deepEqual(
      (await results.read(run.id, generation, toolChecks.id))?.toolReport,
      toolReport,
    );
    await work.finish(run.id, generation);
    for (const type of ["run", "review", "task"] as const) {
      if (type === "task") await saveTaskMode(db, item.id, "answer");
      const fields = {
        id: workspaceId(),
        runnerId,
        workspaceId: workspace.id,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 300000,
        runId: run.id,
        itemId: item.id,
        generation: ++generation,
        profile: { agent: "codex" as const, model: "scripted" },
        prompt: "Result fixture",
      };
      const command: Extract<RunnerCommand, { type: "run" | "review" | "task" }> =
        type === "task"
          ? {
              ...fields,
              type,
              sessionId: "result-session",
              sessionGeneration: 0,
              taskModeGeneration: 0,
              purpose: "answer",
            }
          : { ...fields, type, repository };
      const assignment = await work.assign(command);
      assert.equal(verify(assignment.envelope).type, type);
      const access = {
        runnerId,
        runId: run.id,
        generation,
        token: (
          await work.issueGrant({ runnerId, runId: run.id, commandId: command.id, generation })
        ).token,
      };
      const result: RunnerResult = {
        executionId: workspaceId(),
        commandId: command.id,
        role: type === "review" ? "reviewer" : "implementer",
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        ...(type === "run"
          ? { candidateSha: "b".repeat(40) }
          : type === "review"
            ? { reviewText: "[]" }
            : {}),
      };
      if (type === "review") {
        assert.equal(
          RunnerResultSchema.safeParse({ ...result, reviewText: "界".repeat(400000) }).success,
          false,
        );
        assert.equal(
          RunnerResultSchema.safeParse({ ...result, reviewText: "\u0000".repeat(180000) }).success,
          false,
        );
        assert(
          RunnerResultSchema.safeParse({ ...result, reviewText: "\u0000".repeat(150000) }).success,
        );
        result.reviewText = "界".repeat(300000);
        assert(RunnerResultSchema.safeParse(result).success);
      }
      const request = (body: unknown, token = access.token) =>
        new Request(`https://runner.invalid/v1/runs/${run.id}/result`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });
      assert.equal(
        (await results.fetch(request({ generation, result: { ...result, toolReport } }), runnerId))!
          .status,
        403,
      );
      if (result.candidateSha) {
        // Security: A commit that Paws didn't publish for this run is refused.
        const unpublished = await results.fetch(request({ generation, result }), runnerId);
        assert.equal(unpublished!.status, 403);
        await answeredCandidate(db, { runId: run.id, generation }, result.candidateSha);
      }
      const first = await results.fetch(request({ generation, result }), runnerId);
      assert.equal(first!.status, 200);
      assert.deepEqual(await first!.json(), { duplicate: false });
      const replay = await results.fetch(request({ generation, result }), runnerId);
      assert.deepEqual(await replay!.json(), { duplicate: true });
      assert.deepEqual(await results.read(run.id, generation, command.id), result);
      assert.equal(
        (await results.fetch(
          request({ generation, result: { ...result, sessionId: "changed" } }),
          runnerId,
        ))!.status,
        403,
      );
      assert.equal(
        (await results.fetch(request({ generation, result }, "a".repeat(43)), runnerId))!.status,
        403,
      );
      assert.equal(
        (await results.fetch(request({ generation: generation + 1, result }), runnerId))!.status,
        409,
      );
      assert.equal(
        (await results.fetch(
          request({
            generation,
            result: { ...result, role: type === "review" ? "implementer" : "reviewer" },
          }),
          runnerId,
        ))!.status,
        403,
      );
      await work.event({ ...access, sequence: 1, event: { type: "progress", text: "Working" } });
      await work.event({
        ...access,
        sequence: 2,
        event: { type: "question", text: "Which fixture?", options: ["A", "B"] },
      });
      assert.equal((await results.events(run.id, generation, 1)).length, 1);
      const stored = await db.run((q) =>
        q.all(
          q.orm
            .select({ payload: q.t.runnerEvent.payload, type: q.t.runnerEvent.type })
            .from(q.t.runnerEvent)
            .where(
              and(eq(q.t.runnerEvent.runId, run.id), eq(q.t.runnerEvent.generation, generation)),
            )
            .orderBy(asc(q.t.runnerEvent.sequence)),
        ),
      );
      assert.deepEqual(
        stored.map((row) => row.type),
        ["progress", "question"],
      );
      assert(!stored.some((row) => /Working|Which fixture/.test(JSON.stringify(row.payload))));
      assert.deepEqual(
        (await results.events(run.id, generation, 0)).map((row) => row.event),
        [
          { type: "progress", text: "Working" },
          { type: "question", text: "Which fixture?", options: ["A", "B"] },
        ],
      );
      assert.deepEqual(
        await work.event({ ...access, sequence: 1, event: { type: "progress", text: "Working" } }),
        { duplicate: true },
      );
      await assert.rejects(
        work.event({ ...access, sequence: 1, event: { type: "progress", text: "Changed" } }),
        /changed its payload/,
      );
      await assert.rejects(
        results.answer({ runId: run.id, generation, sequence: 1, answer: "A" }),
        /unavailable/,
      );
      await results.answer({ runId: run.id, generation, sequence: 2, answer: "A" });
      await results.answer({ runId: run.id, generation, sequence: 2, answer: "A" });
      await assert.rejects(
        results.answer({ runId: run.id, generation, sequence: 2, answer: "B" }),
        /immutable/,
      );
      const answers = await results.fetch(
        new Request(`https://runner.invalid/v1/runs/${run.id}/answers`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${access.token}` },
          body: JSON.stringify({ generation, after: 0 }),
        }),
        runnerId,
      );
      assert.equal(answers!.status, 200);
      assert.deepEqual(await answers!.json(), { answers: [{ sequence: 2, answer: "A" }] });
      assert.deepEqual(await results.answers({ ...access, after: 2 }), []);
      await work.event({
        ...access,
        sequence: 3,
        event: { type: "question", text: "Older question", options: ["A"] },
      });
      await work.event({
        ...access,
        sequence: 4,
        event: { type: "question", text: "Newer question", options: ["B"] },
      });
      await results.answer({ runId: run.id, generation, sequence: 4, answer: "B" });
      assert.deepEqual(await results.answers({ ...access, after: 2 }), []);
      await results.answer({ runId: run.id, generation, sequence: 3, answer: "A" });
      assert.deepEqual(await results.answers({ ...access, after: 2 }), [
        { sequence: 3, answer: "A" },
        { sequence: 4, answer: "B" },
      ]);
      assert.deepEqual(await results.answers({ ...access, after: 4 }), []);
      if (type === "run" || type === "task") {
        const [major, minor, patch] = MINIMUM_RUNNER_VERSION;
        assert.equal(runnerReleaseAtLeast("0.1.147", MINIMUM_RUNNER_VERSION), false);
        const oldVersion = type === "run" ? "0.1.11" : [major, minor, patch - 1].join(".");
        const supportedVersion = type === "run" ? "0.1.12" : MINIMUM_RUNNER_VERSION.join(".");
        if (type === "run") {
          assert.equal(await results.deliverFollowUp(item.id, "Also cover the empty state"), false);
          await seed(db, (q) =>
            q.orm
              .insert(q.t.runnerHostStatus)
              .values({ runnerId, runnerVersion: oldVersion, reportedAt: Date.now() }),
          );
        } else {
          await db.run(function* (q) {
            yield* q.exec(
              q.orm
                .update(q.t.runnerHostStatus)
                .set({ runnerVersion: oldVersion })
                .where(eq(q.t.runnerHostStatus.runnerId, runnerId)),
            );
          });
        }
        assert.equal(await results.deliverFollowUp(item.id, "Also cover the empty state"), false);
        await db.run(function* (q) {
          yield* q.exec(
            q.orm
              .update(q.t.runnerHostStatus)
              .set({ runnerVersion: supportedVersion })
              .where(eq(q.t.runnerHostStatus.runnerId, runnerId)),
          );
        });
        assert.equal(await results.deliverFollowUp(item.id, "Also cover the empty state"), true);
        const followUps = await results.fetch(
          new Request(`https://runner.invalid/v1/runs/${run.id}/follow-ups`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${access.token}`,
            },
            body: JSON.stringify({ generation, after: 0 }),
          }),
          runnerId,
        );
        assert.equal(followUps!.status, 200);
        assert.deepEqual(await followUps!.json(), {
          followUps: [{ sequence: 1, body: "Also cover the empty state" }],
        });
        assert.deepEqual(await results.followUps({ ...access, after: 1 }), []);
      }
      let pulls = 0;
      let cancelled = false;
      const oversized = new Request(`https://runner.invalid/v1/runs/${run.id}/result`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${access.token}` },
        body: new ReadableStream(
          {
            pull(controller) {
              pulls += 1;
              controller.enqueue(new Uint8Array(600000));
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
        duplex: "half",
      });
      assert.equal((await results.fetch(oversized, runnerId))!.status, 403);
      assert.equal(pulls, 2);
      assert(cancelled);
      observe(
        `${type} results and question answers retain exact replay with scoped grants and bounded requests`,
        true,
        {
          first: 200,
          replay: true,
          changedReplay: 403,
          wrongGrant: 403,
          staleGeneration: 409,
          wrongRole: 403,
          questionAnswers: [{ sequence: 2, answer: "A" }],
          outOfOrderAnswersDeliveredInQuestionOrder: true,
          ...(type === "review"
            ? { unicodeReviewBytes: 900000, escapedSizeChecked: true }
            : type === "task"
              ? { followUpRequiresTaskCapableRunner: true }
              : {}),
          oversized: { status: 403, pulls, cancelled },
        },
      );
      await work.finish(run.id, generation);
    }
    const receipts = await db.run(function* (q) {
      const [stored] = yield* q.all(q.orm.select({ count: count() }).from(q.t.runnerResult));
      const [answers] = yield* q.all(
        q.orm.select({ count: count() }).from(q.t.runnerQuestionAnswer),
      );
      return { results: stored!.count, answers: answers!.count };
    });
    assert.deepEqual(receipts, { results: 4, answers: 9 });
    observe("result and answer receipts persist", true, receipts);
  } finally {
    await close();
  }
}
