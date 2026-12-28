import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join } from "node:path";
import { and, count, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  beginImplementRun,
  claimRun,
  applyWorkItemEvent,
  bindLinearSessionTask,
  bindWorkItemRepository,
  changeLinearTeamAccess,
  consumeWorkspaceBootstrap,
  getWorkItem,
  insertQueuedItem,
  openPawsStore,
  putWorkspaceUser,
  recordLinearInstallation,
  recordRunnerSkills,
  revokeLinearInstallation,
  runAgentSetupSteps,
  saveSkill,
  type Db,
} from "../../src/db";
import { createRunnerControl } from "../../src/runner-control";
import { createRunnerKey, initializeRunnerAuthority } from "../../src/runner-identity";
import {
  RUNNER_LEASE_GRACE_MS,
  verifyRunnerCommand,
  type RunnerCommand,
} from "../../src/runner-protocol";
import {
  recoverRunnerWorkStall,
  createRunnerWorkHttp,
  createRunnerWork,
  RunnerWorkFencedError,
} from "../../src/runner-work";
import { CODE_CHANGES_ONLY } from "../../src/core";
import { createRemoteAgentRunner } from "../../src/runner-backend";
import { createRunnerHealth } from "../../src/runner-health";
import { createRunnerResults } from "../../src/runner-results";
import { answerQuestionSteps } from "../../src/questions";
import { openQuestionPg } from "../questions";
import { runnerFixtureInstance } from "../runner-instance-fixture";
import { seed } from "../pglite-fixtures";
import { pgliteServer } from "../pglite";
import {
  issueWorkspaceBootstrap,
  workspaceId,
  workspaceTokenHash,
  type WorkspacePrincipal,
} from "../../src/workspace";
import { repositoryBinding } from "../repository-binding";

async function storedCommands(db: Db, ids?: string[]): Promise<number> {
  const row = await db.run((q) =>
    q.one(
      q.orm
        .select({ n: count() })
        .from(q.t.runnerCommand)
        .where(ids ? inArray(q.t.runnerCommand.id, ids) : undefined),
    ),
  );
  return Number(row!.n);
}

export async function probeRunnerWork(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const postgres = await pgliteServer();
  const db = postgres.store;
  let now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const bootstrap = await issueWorkspaceBootstrap(db, "fixture-work", now);
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "fixture-work",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(bootstrap),
    now,
  });
  const principal: WorkspacePrincipal = {
    workspaceId: workspace.id,
    userId,
    role: "admin",
    authenticatedAt: now,
    teamIds: [],
  };
  const issuer = join(root, "issuer");
  const authority = await initializeRunnerAuthority(issuer);
  const control = createRunnerControl({
    store: db,
    authority,
    disconnect() {},
    now: () => now,
  });
  const client = await createRunnerKey(join(root, "client"));
  async function paired(name: string) {
    const pending = { name, csr: client.csr };
    const { runnerId } = await control.enroll({
      ...pending,
      token: (await control.createEnrollment(principal, pending)).token,
    });
    await control.setStatus(principal, runnerId, "active");
    return runnerId;
  }
  const firstRunner = await paired("First VM");
  const secondRunner = await paired("Second VM");
  const keys = generateKeyPairSync("ed25519");
  const keyPath = join(root, "fixture-signing.pem");
  writeFileSync(keyPath, keys.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: keys.privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => now,
  });
  const confirmStopped = async (
    runnerId: string,
    command: { runId: string; generation: number; id: string },
  ) =>
    await work.heartbeat(
      runnerId,
      1,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      [],
      undefined,
      [{ runId: command.runId, generation: command.generation, commandId: command.id }],
    );
  const item = await insertQueuedItem(db, {
    id: "fixture-item",
    now,
    sessionKey: "fixture-session",
  });
  const { run } = await beginImplementRun(db, item.id, now);
  await recordLinearInstallation(db, {
    organizationId: "fixture-work",
    oauthClientId: "fixture-app",
    appUserId: "fixture-app-user",
    sessionId: "fixture-session",
    teamId: "fixture-team",
    observedAtMs: now,
  });
  await bindLinearSessionTask(db, "fixture-session", item.delegationId, {
    actorId: "owner",
  });
  const repository = { id: "fixture/repository", baseSha: "a".repeat(40) };
  await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
  const command: Extract<RunnerCommand, { type: "run" }> = {
    id: workspaceId(),
    runnerId: firstRunner,
    workspaceId: workspace.id,
    issuedAt: now,
    expiresAt: now + 5 * 60_000,
    type: "run",
    runId: run.id,
    itemId: item.id,
    generation: 1,
    repository,
    profile: { agent: "codex", model: "scripted" },
    prompt: "Update the fixture.",
  };
  try {
    await assert.rejects(work.assign(command), /repository access/);
    await seed(db, (q) =>
      q.orm.insert(q.t.workspaceRepository).values({
        workspaceId: workspace.id,
        repository: "fixture/repository",
        teamId: "fixture-team",
      }),
    );
    await assert.rejects(
      work.assign({
        ...command,
        repository: { ...repository, id: "fixture/other" },
      }),
      /repository or task changed/,
    );
    const pin = {
      source: { kind: "npm" as const, package: "impeccable" },
      sha256: "a".repeat(64),
      sizeBytes: 4,
      updatedAt: now,
    };
    await saveSkill(db, {
      ...pin,
      name: "impeccable",
      version: "2.4.1",
      agents: ["claude", "codex"],
    });
    await saveSkill(db, {
      ...pin,
      name: "claude-only",
      version: "1.0.0",
      agents: ["claude"],
    });
    await saveSkill(db, {
      ...pin,
      name: "updating",
      version: "3.0.0",
      agents: ["codex"],
    });
    await recordRunnerSkills(
      db,
      firstRunner,
      [
        { name: "claude-only", version: "1.0.0", sha256: pin.sha256, status: "installed" },
        { name: "impeccable", version: "2.4.1", sha256: pin.sha256, status: "installed" },
        { name: "updating", version: "3.0.0", sha256: pin.sha256, status: "pending" },
      ],
      now,
    );
    assert.equal(
      (await control.list(principal, [])).find((runner) => runner.id === firstRunner)?.hasRunWork,
      false,
    );
    const assigned = await work.assign({
      ...command,
      hooks: [
        {
          id: workspaceId(),
          event: "after_edit",
          matcher: null,
          command: "bun run fmt",
          timeoutSeconds: 60,
          agents: ["codex"],
          skill: null,
        },
      ],
    });
    assert.equal(
      (await control.list(principal, [])).find((runner) => runner.id === firstRunner)?.hasRunWork,
      true,
    );
    assert.equal(assigned.leaseUntil, now + 60_000);
    assert.deepEqual(await db.run((q) => runAgentSetupSteps(q, run.id)), {
      runnerId: firstRunner,
      skills: [
        { name: "impeccable", version: "2.4.1", status: "installed" },
        { name: "updating", version: "3.0.0", status: "pending" },
      ],
      hooks: [
        { name: "Paws Closeout", event: "stop" },
        { name: "bun run fmt", event: "after_edit" },
      ],
      recordedAt: now,
    });
    const verified = verifyRunnerCommand(assigned.envelope, {
      trustedKeys: new Map([["fixture", keys.publicKey]]),
      runnerId: firstRunner,
      workspaceId: workspace.id,
      now,
      allowedRepositories: ["fixture/repository"],
      claimCommand: () => true,
    });
    assert(verified.ok);
    assert.equal((await work.commands(firstRunner)).length, 1);
    assert.equal((await work.commands(secondRunner)).length, 0);
    observe("durable work is signed and bound to an active Linear workspace repository", true, {
      signatureVerified: verified.ok,
      firstRunnerCommands: 1,
      secondRunnerCommands: 0,
      leaseMs: 60_000,
      unmappedAndChangedRepositoryDenied: true,
    });
    const before = await restartSnapshot(root, postgres.url, keyPath, firstRunner, now);
    assert.deepEqual(before.commands, [command.id]);
    await work.acknowledge(firstRunner, command.id);
    await work.acknowledge(firstRunner, command.id);
    await assert.rejects(work.acknowledge(secondRunner, command.id), /unknown/);
    const after = await restartSnapshot(root, postgres.url, keyPath, firstRunner, now);
    assert.deepEqual(after.commands, []);
    observe(
      "command delivery survives process restart and acknowledgments are durable and idempotent",
      true,
      {
        before: before.commands,
        after: after.commands,
        duplicateAcknowledgmentAccepted: true,
        wrongRunnerDenied: true,
      },
    );
    const grantInput = {
      runnerId: firstRunner,
      runId: run.id,
      commandId: command.id,
      generation: 1,
    };
    await assert.rejects(work.issueGrant({ ...grantInput, runnerId: secondRunner }), /fenced/);
    await assert.rejects(work.issueGrant({ ...grantInput, commandId: "other" }), /changed/);
    const grant = await work.issueGrant(grantInput);
    const beforeStall = now;
    now = command.expiresAt + 1000;
    const stallMs = now - beforeStall;
    await claimRun(db, run.id, "paws-a");
    await recoverRunnerWorkStall(db, beforeStall, stallMs, "paws-b");
    const untouched = await db.run((q) => q.one(q.orm.select().from(q.t.runnerWorkGrant)));
    assert.equal(untouched!.expiresAt, grant.expiresAt);
    await recoverRunnerWorkStall(db, beforeStall, stallMs, "paws-a");
    const extended = await db.run((q) => q.one(q.orm.select().from(q.t.runnerWorkGrant)));
    assert.equal(extended!.expiresAt, grant.expiresAt + stallMs);
    await work.event({
      ...grantInput,
      token: grant.token,
      sequence: 1,
      event: { type: "progress", text: "Working" },
    });
    assert.deepEqual((await work.heartbeat(firstRunner)).fenced, []);
    await seed(db, (q) =>
      q.orm
        .update(q.t.runnerCommand)
        .set({ expiresAt: command.expiresAt })
        .where(eq(q.t.runnerCommand.id, command.id)),
    );
    now = beforeStall;
    const stored = await db.run((q) => q.one(q.orm.select().from(q.t.runnerWorkGrant)));
    assert.notEqual(stored!.tokenHash, grant.token);
    const event = {
      ...grantInput,
      token: grant.token,
      sequence: 1,
      event: { type: "progress" as const, text: "Working", future: true },
    };
    assert.equal((await work.event(event)).duplicate, true);
    assert.equal((await work.event(event)).duplicate, true);
    const http = createRunnerWorkHttp(work);
    const request = (route: string, body: unknown, token?: string) =>
      new Request(`https://runner.invalid${route}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
    const httpEvent = { runId: run.id, generation: 1, sequence: 1, event: event.event };
    assert.equal(
      (await http(request("/v1/events", httpEvent, grant.token), firstRunner))!.status,
      200,
    );
    assert.equal((await http(request("/v1/events", httpEvent, "bad"), firstRunner))!.status, 403);
    assert.equal(
      (await http(
        request(`/v1/runs/${run.id}/grant`, {
          ...grantInput,
          runnerId: undefined,
          runId: undefined,
          generation: 2,
        }),
        firstRunner,
      ))!.status,
      409,
    );
    assert.equal((await http(request("/v1/heartbeat", {}), firstRunner))!.status, 200);
    let pulls = 0;
    let cancelled = false;
    const oversized = new Request("https://runner.invalid/v1/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream(
        {
          pull(controller) {
            if (++pulls <= 3) controller.enqueue(new Uint8Array(40_000));
            else controller.close();
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      ),
    });
    assert.equal((await http(oversized, firstRunner))!.status, 403);
    assert.equal(pulls, 2);
    assert.equal(cancelled, true);

    await assert.rejects(
      work.event({ ...event, event: { type: "progress", text: "Changed" } }),
      /changed its payload/,
    );
    await assert.rejects(work.event({ ...event, sequence: 3 }), /gap/);
    await assert.rejects(work.event({ ...event, token: "wrong", sequence: 2 }), /grant/);
    await assert.rejects(work.event({ ...event, runnerId: secondRunner, sequence: 2 }), /fenced/);
    assert.equal((await work.authorizeAsync(event)).command.id, command.id);
    await assert.rejects(work.authorizeAsync({ ...event, token: "wrong" }), /grant/);
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.workspaceRepository).values({
          workspaceId: workspace.id,
          repository: "fixture/other",
          teamId: "fixture-team",
        }),
      (q) =>
        q.orm
          .update(q.t.workItemRepository)
          .set({ repo: "other", remoteUrl: "https://github.com/fixture/other.git" })
          .where(eq(q.t.workItemRepository.itemId, item.id)),
    );
    await assert.rejects(work.authorizeAsync(event), /repository binding changed/);
    await assert.rejects(work.event({ ...event, sequence: 2 }), /repository binding changed/);
    await assert.rejects(work.issueGrant(grantInput), /repository binding changed/);
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItemRepository)
        .set({ repo: "repository", remoteUrl: "https://github.com/fixture/repository.git" })
        .where(eq(q.t.workItemRepository.itemId, item.id)),
    );
    let linearAt = now;
    const linearChange = () => ({
      organizationId: "fixture-work",
      oauthClientId: "fixture-app",
      eventKey: workspaceId(),
      createdAtMs: ++linearAt,
    });
    const teamChange = (addedTeamIds: string[], removedTeamIds: string[]) =>
      changeLinearTeamAccess(db, {
        ...linearChange(),
        appUserId: "fixture-app-user",
        canAccessAllPublicTeams: false,
        addedTeamIds,
        removedTeamIds,
      });
    const losses: [() => Promise<unknown>, () => Promise<unknown>][] = [
      [
        () => revokeLinearInstallation(db, linearChange()),
        () =>
          seed(db, (q) => q.orm.update(q.t.linearAppRevocation).set({ restoredAfter: ++linearAt })),
      ],
      [() => teamChange([], ["fixture-team"]), () => teamChange(["fixture-team"], [])],
    ];
    for (const [lose, restore] of losses) {
      await lose();
      for (const claim of [
        () => work.assign(command),
        () => work.issueGrant(grantInput),
        () => work.authorizeAsync(event),
        () => work.event({ ...event, sequence: 2 }),
      ])
        await assert.rejects(claim, /Linear task access is unavailable/);
      await restore();
      assert.equal((await work.authorizeAsync(event)).command.id, command.id);
    }
    observe("lost Linear access stops grants, events and assignment until it returns", true, {
      revokedDenied: true,
      removedTeamDenied: true,
    });
    const setMember = (active: number) =>
      seed(db, (q) =>
        q.orm
          .update(q.t.workspaceMember)
          .set({ active })
          .where(eq(q.t.workspaceMember.userId, userId)),
      );
    await setMember(0);
    await assert.rejects(work.heartbeat(firstRunner), /Runner identity is unavailable/);
    await assert.rejects(work.authorizeAsync(event), /Runner identity is unavailable/);
    await setMember(1);
    observe("removing the member who enrolled a runner fences the runner", true, {
      heartbeatDenied: true,
      grantDenied: true,
    });
    observe(
      "repository credentials and events remain bound to the exact assigned repository after configuration changes",
      true,
      { changedBindingDenied: true, wrongGrantDenied: true },
    );
    observe(
      "run grants are separate hash-only credentials and events reject cross-runner, changed replay and sequence gaps",
      true,
      {
        hashOnly: true,
        duplicateAccepted: true,
        changedReplayDenied: true,
        gapDenied: true,
        wrongRunnerDenied: true,
      },
    );
    await applyWorkItemEvent(db, item.id, "blocking_question");
    await assert.rejects(work.authorizeAsync(event), /matching open question/);
    assert.equal((await work.heartbeat(firstRunner)).leases.length, 1);
    const question = await openQuestionPg(db, {
      itemId: item.id,
      runId: run.id,
      sessionId: "fixture-session",
      body: "Continue the remote task?",
      now,
    });
    assert.equal((await work.authorizeAsync(event)).command.id, command.id);
    assert.equal((await work.heartbeat(firstRunner)).leases.length, 1);
    await db.transaction((q) =>
      answerQuestionSteps(q, question.id, { answer: "Yes", answeredBy: "owner", now: now + 1 }),
    );
    assert.equal((await work.event(event)).duplicate, true);
    await assert.rejects(work.event({ ...event, sequence: 2 }), /matching open question/);
    await assert.rejects(work.authorizeAsync(event), /matching open question/);
    assert.equal((await work.heartbeat(firstRunner)).leases.length, 1);
    await applyWorkItemEvent(db, item.id, "answer_received");
    assert.equal((await work.authorizeAsync(event)).command.id, command.id);
    observe(
      "a live remote task retains its lease while its own Linear question awaits an answer",
      true,
      { matchingQuestionAllowed: true, unrelatedWaitDenied: true, answeredTaskResumed: true },
    );
    now += 90_000;
    const reattached = await work.heartbeat(firstRunner);
    assert.deepEqual(reattached.fenced, []);
    assert.equal(reattached.leases[0]!.expiresAt, now + 60_000);
    now += 90_000;
    const renewedGrant = await work.issueGrant(grantInput);
    assert.equal(renewedGrant.expiresAt, now + 60_000);
    assert.equal(
      (await work.authorizeAsync({ ...event, token: renewedGrant.token })).command.id,
      command.id,
    );
    assert.equal(
      (
        await work.event({
          ...event,
          token: renewedGrant.token,
          sequence: 2,
          event: { type: "progress", text: "Back online" },
        })
      ).duplicate,
      false,
    );
    observe(
      "a lease that lapsed during a control-plane outage is renewed while its run is still current",
      true,
      { heartbeatReattached: true, grantRenewedLease: true, eventAccepted: true },
    );
    now += 15_000;
    const heartbeat = await work.heartbeat(firstRunner);
    assert.equal(heartbeat.leases[0]!.expiresAt, now + 60_000);
    const cap = command.expiresAt - 30_000;
    await seed(db, (q) =>
      q.orm
        .update(q.t.runnerWork)
        .set({ leaseUntil: command.expiresAt })
        .where(eq(q.t.runnerWork.runId, run.id)),
    );
    now = cap;
    assert.equal((await work.heartbeat(firstRunner)).leases[0]!.expiresAt, command.expiresAt);
    now = command.expiresAt;
    await assert.rejects(work.issueGrant(grantInput), /command expired/);
    await assert.rejects(work.event({ ...event, sequence: 2 }), /command expired/);
    const expired = await work.heartbeat(firstRunner);
    assert.deepEqual(expired.leases, []);
    assert.equal(expired.fenced[0]!.generation, 1);
    const secondCommand = {
      ...command,
      id: workspaceId(),
      runnerId: secondRunner,
      generation: 2,
      issuedAt: now,
      expiresAt: now + 5 * 60_000,
    };
    await confirmStopped(firstRunner, command);
    await work.assign(secondCommand);
    await assert.rejects(work.issueGrant(grantInput), /fenced/);
    assert.equal((await work.commands(firstRunner)).length, 0);
    assert.equal((await work.commands(secondRunner)).length, 1);
    observe(
      "expired leases cannot be revived and reassignment fences the previous generation",
      true,
      {
        leaseExpiredAt: now,
        previousGeneration: 1,
        currentGeneration: 2,
        oldRunnerDenied: true,
        heartbeatDidNotRevive: true,
      },
    );
    const current = {
      runnerId: secondRunner,
      runId: run.id,
      commandId: secondCommand.id,
      generation: 2,
    };
    const currentGrant = await work.issueGrant(current);
    const storedEnvelope = await db.run((q) =>
      q.one(
        q.orm
          .select({ envelope: q.t.runnerCommand.envelope })
          .from(q.t.runnerCommand)
          .where(eq(q.t.runnerCommand.id, secondCommand.id)),
      ),
    );
    const saveEnvelope = (envelope: unknown) =>
      seed(db, (q) =>
        q.orm
          .update(q.t.runnerCommand)
          .set({ envelope })
          .where(eq(q.t.runnerCommand.id, secondCommand.id)),
      );
    const payload = { ...secondCommand, type: "task", purpose: "answer" };
    await saveEnvelope({
      ...(storedEnvelope!.envelope as { payload: string }),
      payload: Buffer.from(JSON.stringify(payload)).toString("base64url"),
    });
    assert.deepEqual(await work.commands(secondRunner), []);
    const removedKind = (error: unknown) =>
      error instanceof RunnerWorkFencedError && error.message === CODE_CHANGES_ONLY;
    await assert.rejects(work.issueGrant(current), removedKind);
    await assert.rejects(
      work.event({
        ...current,
        token: currentGrant.token,
        sequence: 1,
        event: { type: "completed" },
      }),
      removedKind,
    );
    await saveEnvelope(storedEnvelope!.envelope);
    assert.equal((await work.commands(secondRunner)).length, 1);
    observe("a stored job of the removed `task` kind is never delivered or served", true, {
      delivered: 0,
      grantDenied: true,
      eventDenied: true,
    });
    const previousCancellationId = workspaceId();
    await work.enqueue({
      id: previousCancellationId,
      type: "cancel",
      runnerId: secondRunner,
      workspaceId: workspace.id,
      runId: run.id,
      generation: 2,
      issuedAt: now,
      expiresAt: now + 60_000,
    });
    await assert.rejects(
      work.event({
        ...current,
        token: currentGrant.token,
        sequence: 1,
        event: { type: "candidate", sha: "b".repeat(40) },
      }),
      /fenced/,
    );
    const cancel = await work.commands(secondRunner);
    assert.equal(cancel.length, 1);
    assert.equal(
      JSON.parse(Buffer.from(cancel[0]!.payload, "base64url").toString("utf8")).type,
      "cancel",
    );
    observe("durable cancellation revokes grants before delivering the stop command", true, {
      lateCandidateDenied: true,
      cancelCommandPersisted: true,
      originalRunState: (await getWorkItem(db, item.id))!.state,
    });
    const third = { ...secondCommand, id: workspaceId(), generation: 3 };
    await work.acknowledge(secondRunner, previousCancellationId);
    await confirmStopped(secondRunner, secondCommand);
    await work.assign(third);
    const thirdGrant = await work.issueGrant({ ...current, commandId: third.id, generation: 3 });
    await control.setStatus(principal, secondRunner, "revoked");
    await assert.rejects(
      work.event({
        ...current,
        generation: 3,
        token: thirdGrant.token,
        sequence: 1,
        event: { type: "completed" },
      }),
      /unavailable/,
    );
    await assert.rejects(work.heartbeat(secondRunner), /unavailable/);
    const replacement = { ...third, id: workspaceId(), runnerId: firstRunner, generation: 4 };
    await work.assign(replacement);
    assert.equal((await work.currentAsync(run.id, 4)).command.id, replacement.id);
    await work.finish(run.id, 4);
    for (let index = 0; index < 64; index++) {
      const blocked = await insertQueuedItem(db, {
        id: `blocked-${index}`,
        now,
        sessionKey: "fixture-session",
      });
      const started = await beginImplementRun(db, blocked.id, now);
      await bindWorkItemRepository(db, blocked.id, repositoryBinding(repository));
      await work.assign({
        ...replacement,
        id: workspaceId(),
        itemId: blocked.id,
        runId: started.run.id,
        generation: 1,
      });
      await work.finish(started.run.id, 1);
      await seed(db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ cancelRequested: 1 })
          .where(eq(q.t.workItem.id, blocked.id)),
      );
    }
    const probeId = workspaceId();
    await work.enqueue({
      id: probeId,
      runnerId: firstRunner,
      workspaceId: workspace.id,
      issuedAt: now,
      expiresAt: now + 60_000,
      type: "probe",
      profile: command.profile,
    });
    assert(
      (await work.commands(firstRunner)).some(
        (envelope) =>
          JSON.parse(Buffer.from(envelope.payload, "base64url").toString("utf8")).id === probeId,
      ),
    );
    observe(
      "runner revocation fences current work independently of an otherwise valid run grant",
      true,
      { revokedRunnerDenied: true, completionDenied: true, heartbeatDenied: true },
    );
    const contenders: (typeof replacement)[] = [];
    for (let index = 0; index < 2; index++) {
      const queued = await insertQueuedItem(db, {
        id: `capacity-${index}`,
        now,
        sessionKey: "fixture-session",
      });
      const started = await beginImplementRun(db, queued.id, now);
      await bindWorkItemRepository(db, queued.id, repositoryBinding(repository));
      contenders.push({
        ...replacement,
        id: workspaceId(),
        itemId: queued.id,
        runId: started.run.id,
        generation: 1,
      });
    }
    const barrier = join(root, "capacity-start");
    const children = contenders.map((value, index) => {
      const commandPath = join(root, `capacity-${index}.json`);
      writeFileSync(commandPath, JSON.stringify(value), { mode: 0o600 });
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "../fixtures/runner-capacity-claim.ts"),
          postgres.url,
          keyPath,
          commandPath,
          barrier,
          String(now),
        ],
        {
          env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, TMPDIR: root },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      return { child, commandPath };
    });
    const deadline = performance.now() + 10_000;
    try {
      while (!children.every(({ commandPath }) => existsSync(`${commandPath}.ready`))) {
        assert(
          performance.now() < deadline,
          "Independent admission processes did not reach the barrier",
        );
        await delay(5);
      }
      writeFileSync(barrier, "start");
      const claims = await Promise.all(
        children.map(async ({ child }) => {
          const [exit, output, error] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          assert.equal(exit, 0, error);
          return JSON.parse(output) as { accepted: boolean; commandId: string; error?: string };
        }),
      );
      writeFileSync(join(root, "capacity-claims.json"), JSON.stringify(claims, null, 2));
      assert.equal(claims.filter((value) => value.accepted).length, 1, JSON.stringify(claims));
      assert.match(claims.find((value) => !value.accepted)!.error!, /occupied/);
      const winner = contenders.find((value) =>
        claims.some((claim) => claim.accepted && claim.commandId === value.id),
      )!;
      const waiting = contenders.find((value) => value.id !== winner.id)!;
      assert.equal(await storedCommands(db, [contenders[0]!.id, contenders[1]!.id]), 1);
      assert.equal(
        (
          await db.run((q) =>
            q.all(
              q.orm
                .select()
                .from(q.t.runnerWork)
                .where(inArray(q.t.runnerWork.runId, [contenders[0]!.runId, contenders[1]!.runId])),
            ),
          )
        ).length,
        1,
      );
      await assert.rejects(work.assign(waiting), /occupied/);
      await work.finish(winner.runId, 1);
      await work.assign(waiting);
      now += 60_000 + RUNNER_LEASE_GRACE_MS;
      const released = {
        ...winner,
        id: workspaceId(),
        generation: 2,
        issuedAt: now,
        expiresAt: now + 60_000,
      };
      await work.assign(released);
      await assert.rejects(
        work.issueGrant({
          runnerId: firstRunner,
          runId: waiting.runId,
          commandId: waiting.id,
          generation: 1,
        }),
        /lease expired/,
      );
      const cancellationId = workspaceId();
      await work.enqueue({
        id: cancellationId,
        type: "cancel",
        runnerId: firstRunner,
        workspaceId: workspace.id,
        runId: released.runId,
        generation: 2,
        issuedAt: now,
        expiresAt: now + 60_000,
      });
      const afterCancel = {
        ...waiting,
        id: workspaceId(),
        generation: 2,
        issuedAt: now,
        expiresAt: now + 60_000,
      };
      const commandsBeforeTeardown = await storedCommands(db);
      await assert.rejects(work.assign(afterCancel), /(?:cancellation|free slot)/);
      assert.equal(await storedCommands(db), commandsBeforeTeardown);
      const waitingForTeardown = await openPawsStore({ url: postgres.url, pgliteDir: "" });
      try {
        const reconstructed = createRunnerWork({
          store: waitingForTeardown.store,
          keyId: "fixture",
          privateKey: keys.privateKey,
          eventKey: Buffer.alloc(32, 7),
          now: () => now,
        });
        await assert.rejects(reconstructed.assign(afterCancel), /(?:cancellation|free slot)/);
        await reconstructed.acknowledge(firstRunner, cancellationId);
      } finally {
        await waitingForTeardown.close();
      }
      await confirmStopped(firstRunner, released);
      await confirmStopped(firstRunner, waiting);
      await work.assign(afterCancel);
      await work.finish(waiting.runId, 2);
      await control.setStatus(principal, firstRunner, "paused");
      await assert.rejects(
        work.assign({ ...afterCancel, id: workspaceId(), generation: 3 }),
        /not accepting/,
      );
      await control.setStatus(principal, firstRunner, "active");
      const review = { ...afterCancel, type: "review" as const, id: workspaceId(), generation: 3 };
      await work.assign({ ...released, id: workspaceId(), generation: 3 });
      await assert.rejects(work.assign(review), /occupied/);
      await work.finish(released.runId, 3);
      await work.heartbeat(firstRunner, 1);
      await work.assign(review);
      const commandCount = await storedCommands(db);
      await assert.rejects(
        work.assign({ ...released, id: workspaceId(), generation: 3 }),
        /occupied/,
      );
      assert.equal(await storedCommands(db), commandCount);
      await work.finish(waiting.runId, 3);
      await work.assign({ ...review, id: workspaceId(), generation: 4 });
      await work.finish(waiting.runId, 4);
      await work.assign({ ...review, id: workspaceId(), generation: 5 });
      const backend = createRemoteAgentRunner({
        store: db,
        instanceId: await runnerFixtureInstance(db, now),
        work,
        health: createRunnerHealth({ store: db, work, now: () => now }),
        results: createRunnerResults({ store: db, work, now: () => now }),
        now: () => now,
        pollIntervalMs: 1,
        async fetchCandidate() {
          throw new Error("Cancellation cannot publish candidates");
        },
      });
      let cancellationJoined = false;
      const cancelTask = backend.cancelItem(waiting.itemId).then(() => {
        cancellationJoined = true;
      });
      const repeatedCancelTask = backend.cancelItem(waiting.itemId);
      let retriedAfterReceipt: Promise<void> | undefined;
      const until = async (ready: () => Promise<boolean>) => {
        for (let tick = 0; tick < 100 && !(await ready()); tick++) await delay(1);
      };
      const cancelCommands = (generation?: number) =>
        db.run((q) =>
          q.all(
            q.orm
              .select()
              .from(q.t.runnerCommand)
              .where(
                and(
                  eq(q.t.runnerCommand.runId, waiting.runId),
                  eq(q.t.runnerCommand.kind, "cancel"),
                  generation === undefined
                    ? isNull(q.t.runnerCommand.acknowledgedAt)
                    : eq(q.t.runnerCommand.generation, generation),
                ),
              )
              .orderBy(desc(q.t.runnerCommand.ordinal)),
          ),
        );
      const cancels = async () => (await cancelCommands(5)).length;
      await until(async () => (await cancels()) > 0);
      assert.equal(await cancels(), 1);
      const pendingCancellation = (await cancelCommands())[0]!;
      try {
        assert(pendingCancellation);
        await delay(5);
        assert.equal(cancellationJoined, false);
        await assert.rejects(
          work.assign({ ...review, id: workspaceId(), generation: 6 }),
          /(?:cancellation|free slot)/,
        );
        await work.acknowledge(firstRunner, pendingCancellation.id);
        let retryJoined = false;
        retriedAfterReceipt = backend.cancelItem(waiting.itemId).then(() => {
          retryJoined = true;
        });
        await delay(5);
        assert.equal(cancellationJoined, false, "a receipt acknowledgement is not termination");
        assert.equal(retryJoined, false, "a retry after receipt still waits for termination");
        await assert.rejects(
          work.assign({ ...review, id: workspaceId(), generation: 6 }),
          /(?:cancellation|free slot)/,
        );
      } finally {
        await confirmStopped(firstRunner, { ...review, id: pendingCancellation.id, generation: 5 });
        await Promise.all([cancelTask, repeatedCancelTask, retriedAfterReceipt]);
      }
      assert.equal(cancellationJoined, true);
      await work.assign({ ...review, id: workspaceId(), generation: 6 });
      await work.finish(waiting.runId, 6);
      await work.assign({ ...review, id: workspaceId(), generation: 7 });
      const unacknowledged = backend.cancelItem(waiting.itemId);
      const rejected = assert.rejects(unacknowledged, /free slot/);
      const latestCancel = async () => (await cancelCommands(7))[0] ?? null;
      await until(async () => (await latestCancel()) !== null);
      const expiredCancel = (await latestCancel())!;
      now = expiredCancel.expiresAt + 1;
      await rejected;
      await assert.rejects(
        work.assign({
          ...review,
          id: workspaceId(),
          generation: 8,
          issuedAt: now,
          expiresAt: now + 60_000,
        }),
        /(?:cancellation|free slot)/,
      );
      const retriedCancel = backend.cancelItem(waiting.itemId);
      await until(async () => (await latestCancel())?.id !== expiredCancel.id);
      const replacementCancellation = (await latestCancel())!;
      assert.notEqual(replacementCancellation.id, expiredCancel.id);
      await work.acknowledge(firstRunner, replacementCancellation.id);
      await confirmStopped(firstRunner, {
        ...review,
        id: replacementCancellation.id,
        generation: 7,
      });
      await retriedCancel;
      assert.equal(
        (await db.run((q) =>
          q.one(
            q.orm
              .select()
              .from(q.t.runnerCommand)
              .where(eq(q.t.runnerCommand.id, expiredCancel.id)),
          ),
        ))!.acknowledgedAt,
        null,
      );
      await backend.cancelItem(waiting.itemId);
      await work.assign({
        ...review,
        id: workspaceId(),
        generation: 8,
        issuedAt: now,
        expiresAt: now + 60_000,
      });
      await work.finish(waiting.runId, 8);
      observe(
        "Expired cancellation recovery joins a fresh signed command without fabricating the older acknowledgement",
        true,
        {
          oldAcknowledgement: null,
          latestAcknowledged: true,
          workAdmitted: true,
        },
      );
      observe(
        "Expired unacknowledged teardown rejects cancellation and keeps admission closed",
        true,
        { acknowledgement: false, replacementDenied: true },
      );
      observe("Coordinator cancellation joins the confirmed termination, not the receipt", true, {
        commandId: pendingCancellation.id,
        replacementDeniedBeforeTermination: true,
        joinedAfterTermination: cancellationJoined,
        repeatedCancellationUsesOneCommand: true,
      });
      observe(
        "independent control planes atomically admit one run per runner and release finished, expired and cancelled slots",
        true,
        {
          claims,
          queuedCommands: 1,
          assignments: 1,
          finishReleased: true,
          expiryReleased: true,
          expiredGrantFenced: true,
          cancellationReleased: true,
          cancellationTeardownAcknowledged: true,
          cancellationRestartGuarded: true,
          pausedDenied: true,
          checkCapacityEnforced: true,
          reviewUsesReleasedSlot: true,
        },
      );
    } finally {
      for (const { child } of children) {
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
      }
    }
  } finally {
    await postgres.close();
  }
}

async function restartSnapshot(
  root: string,
  url: string,
  keyPath: string,
  runnerId: string,
  now: number,
): Promise<{ commands: string[] }> {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "../fixtures/runner-work-restart.ts"),
      url,
      keyPath,
      runnerId,
      String(now),
    ],
    {
      env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, TMPDIR: root },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    const [exit, output, error] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    assert.equal(exit, 0, error);
    return JSON.parse(output);
  } finally {
    clearTimeout(timeout);
  }
}
