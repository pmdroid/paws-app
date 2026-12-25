import { createCloseoutSession, workspacePolicyFiles } from "../../src/closeout-spec";
import { openExecutionJournal } from "../../src/runner-journal";
import { remoteTestPermit, type RunnerWorkerEvent } from "../../src/runner-worker";
import { waitFor } from "../wait-for";
import { advanceRunnerFixtureInstance, runnerFixtureInstance } from "../runner-instance-fixture";
import {
  bindFixtureAccounts,
  CURRENT_RUNNER_RELEASE,
  offerFixtureModels,
} from "../pglite-fixtures";
import { boundHeartbeat, boundResultSubmissions } from "../bound-runner-account";
import assert from "node:assert/strict";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { createAcpActivityReporter } from "../../src/loop";
import { createHash, randomBytes, randomUUID, generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  putWorkspaceUser,
  accrueAwake,
  runnerTestCapacitySteps,
  listAgentBindings,
  recordAccountObservation,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  beginImplementRun,
  recordLinearInstallation,
  bindLinearSessionTask,
  bindWorkItemRepositorySteps,
  getWorkItem,
  saveCheckpoint,
  saveTaskMode,
  saveHook,
  deleteHookSteps,
  listAgentCloseout,
  recordAgentCloseout,
  resumeUsagePauseNow,
  usagePause,
  runnerSlotsHeldBetweenCommands,
  runnerOccupancy,
  enqueueOutbox,
  listOutbox,
  listJobs,
  applyWorkItemEvent,
  storedRunnerAnswerSteps,
  syncSteps,
  type Db,
  type Q,
} from "../../src/db";
import { workspaceId, issueWorkspaceBootstrap, workspaceTokenHash } from "../../src/workspace";
import { createRunnerControl } from "../../src/runner-control";
import { initializeRunnerAuthority, createRunnerKey } from "../../src/runner-identity";
import { createRunnerWork, createRunnerWorkHttp } from "../../src/runner-work";
import { createRunnerHealth } from "../../src/runner-health";
import { createRunnerResults } from "../../src/runner-results";
import { createRunnerArtifactStore } from "../../src/runner-artifacts";
import { createRemoteAgentRunner } from "../../src/runner-backend";
import { createRunnerInputStore } from "../../src/runner-inputs";
import {
  RUNNER_LEASE_GRACE_MS,
  verifyRunnerCommand,
  type RunnerCommand,
  type RunnerInputFile,
} from "../../src/runner-protocol";
import {
  ArtifactRejectedError,
  candidateRef,
  mirrorPath,
  prepareRepositorySnapshot,
  recoverAcpConversation,
  runDir,
  type RunAgentOptions,
  type AcpEvent,
} from "../../src/acp";
import {
  createRunnerTranscripts,
  createFakeRunnerTranscriptObjects,
  RUNNER_TRANSCRIPT_CHUNK_BYTES,
} from "../../src/runner-transcripts";
import { answerQuestionSteps, openQuestionSteps } from "../../src/questions";
import { answerQuestionPg as answerQuestion, askPg as askQuestion } from "../questions";
import { tempStore } from "../pglite";
import { seed } from "../pglite-fixtures";
import { applyWorkItemEventSteps } from "../../src/db";
import {
  PawsShutdown,
  RemoteRunTimedOut,
  RecoveryBudgetExhausted,
  RunnerCapacityWait,
  usageLimitNotice,
} from "../../src/core";
import { createRunnerPlacement } from "../../src/runner-placement";

async function slotsTaken(
  db: Db,
  hostIds: readonly string[],
  now: number,
  occupied: boolean,
): Promise<number> {
  let total = 0;
  for (const id of hostIds)
    total +=
      (occupied ? (await runnerOccupancy(db, id, now)).occupied : 0) +
      (await runnerSlotsHeldBetweenCommands(db, id, now));
  return total;
}

export async function probeRunnerBackend(
  root: string,
  observe: (name: string, passed: boolean, value: unknown) => void,
  {
    interruptionOnly = false,
    timeoutOnly = false,
    testPermitsOnly = false,
  }: { interruptionOnly?: boolean; timeoutOnly?: boolean; testPermitsOnly?: boolean } = {},
) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const { db, close } = await tempStore();
  type Runner = Partial<Q["t"]["runner"]["$inferInsert"]>;
  const setRunner = (id: string, values: Runner) =>
    seed(db, (q) => q.orm.update(q.t.runner).set(values).where(eq(q.t.runner.id, id)));
  const setRunStatus = (id: string, status: string) =>
    seed(db, (q) => q.orm.update(q.t.run).set({ status }).where(eq(q.t.run.id, id)));
  const reportRunnerVersion = (runnerId: string, runnerVersion: string, reportedAt: number) =>
    seed(db, (q) =>
      q.orm
        .insert(q.t.runnerHostStatus)
        .values({ runnerId, runnerVersion, reportedAt })
        .onConflictDoUpdate({ target: q.t.runnerHostStatus.runnerId, set: { runnerVersion } }),
    );
  const clearHostStatus = (runnerId: string) =>
    seed(db, (q) =>
      q.orm.delete(q.t.runnerHostStatus).where(eq(q.t.runnerHostStatus.runnerId, runnerId)),
    );
  const runnerWorkOf = async (runId: string) =>
    (
      await db.run((q) =>
        q.all(q.orm.select().from(q.t.runnerWork).where(eq(q.t.runnerWork.runId, runId))),
      )
    )[0];
  const busyWork = (runId: string, runnerId: string, workspace: string, commandId: string) =>
    seed(db, (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId,
        runnerId,
        workspaceId: workspace,
        generation: 1,
        runnerFence: 0,
        commandId,
        leaseUntil: Date.now() + 3_600_000,
      }),
    );
  const leaseUntil = (runId: string, until: number) =>
    seed(db, (q) =>
      q.orm
        .update(q.t.runnerWork)
        .set({ leaseUntil: until })
        .where(eq(q.t.runnerWork.runId, runId)),
    );
  const memberChecked = () =>
    seed(db, (q) =>
      q.orm
        .update(q.t.workspaceMember)
        .set({ checkedAt: now })
        .where(eq(q.t.workspaceMember.userId, principal.userId)),
    );
  function* inTransaction(q: Q) {
    const xid = () =>
      q.one(
        q.orm
          .select({ id: sql<string>`txid_current()::text` })
          .from(q.t.runner)
          .limit(1),
      );
    return (yield* xid())?.id === (yield* xid())?.id;
  }
  const endWork = (commandIds: string[]) =>
    seed(db, (q) =>
      q.orm
        .update(q.t.runnerWork)
        .set({ endedAt: Date.now(), teardownConfirmedAt: Date.now() })
        .where(inArray(q.t.runnerWork.commandId, commandIds)),
    );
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
  const principal = {
    workspaceId: workspace.id,
    userId,
    role: "admin" as const,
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
  const key = await createRunnerKey(join(root, "client"));
  const pending = { name: "VM", csr: key.csr };
  const runnerId = (
    await control.enroll({
      ...pending,
      token: (await control.createEnrollment(principal, pending)).token,
    })
  ).runnerId;
  await setRunner(runnerId, { status: "active" });
  const signing = generateKeyPairSync("ed25519");
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: signing.privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => now,
  });
  const results = createRunnerResults({ store: db, work, now: () => now });
  const health = createRunnerHealth({ store: db, work, now: () => now });
  boundHeartbeat(db, work);
  boundResultSubmissions(db, results, health);
  await work.heartbeat(runnerId);
  const source = join(root, "source");
  async function git(args: string[]) {
    const child = Bun.spawn(["/usr/bin/git", ...args], {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: root,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    assert.equal(code, 0, err);
    return out.trim();
  }
  const networkGit = (args: string[]) =>
    git(args.map((arg) => (arg === "https://github.com/fixture/repository.git" ? source : arg)));
  await git(["init", "-b", "main", source]);
  writeFileSync(join(source, "result.txt"), "base");
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "Base"]);
  const base = await git(["-C", source, "rev-parse", "HEAD"]);
  writeFileSync(join(source, "result.txt"), "candidate");
  await git(["-C", source, "commit", "-am", "Candidate"]);
  const head = await git(["-C", source, "rev-parse", "HEAD"]);
  await git(["-C", source, "reset", "--hard", base]);
  const mirror = mirrorPath(root, "fixture", "repository");
  mkdirSync(join(root, "repos", "fixture"), { recursive: true });
  symlinkSync(join(source, ".git"), mirror);
  let fetched = 0;
  let importWrongHead = false;
  const artifacts = createRunnerArtifactStore({ root: join(root, "artifact-store"), work });
  let published = false;
  const bot = { appId: "99", login: "paws-test[bot]", id: 88 };
  const instanceId = await runnerFixtureInstance(db, now);
  const advance = async (at: number) => {
    await advanceRunnerFixtureInstance(db, instanceId, at);
    now = at;
  };
  const backendOptions: Parameters<typeof createRemoteAgentRunner>[0] = {
    async checkpointBot(repository) {
      assert.equal(repository, "fixture/repository");
      return bot;
    },
    artifacts,
    store: db,
    instanceId,
    work,
    results,
    health,
    now: () => now,
    pollIntervalMs: 1,
    async fetchCandidate(candidate) {
      assert.equal(candidate.remoteUrl, "https://github.com/fixture/repository.git");
      assert.equal(candidate.networkGit, networkGit);
      assert.equal(candidate.branch, (await getWorkItem(db, candidate.itemId))?.branchName);
      assert.equal(candidate.baseSha, base);
      assert.equal(candidate.candidateSha, head);
      fetched++;
      await git([
        "-C",
        candidate.mirror,
        "update-ref",
        candidate.ref,
        importWrongHead ? base : head,
      ]);
    },
  };
  const backend = createRemoteAgentRunner(backendOptions);
  const seen = new Set<string>();
  async function terminated(
    selectedRunnerId: string,
    command: { id: string; runId: string; generation: number },
  ) {
    const lastSeen = (
      await db.run((q) =>
        q.all(
          q.orm
            .select({ at: q.t.runner.lastSeenAt })
            .from(q.t.runner)
            .where(eq(q.t.runner.id, selectedRunnerId)),
        ),
      )
    )[0]?.at;
    await work.heartbeat(
      selectedRunnerId,
      1,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [{ runId: command.runId, generation: command.generation, commandId: command.id }],
    );
    await setRunner(selectedRunnerId, { lastSeenAt: lastSeen ?? null });
  }
  async function drainCancels(selectedRunnerId: string) {
    for (const envelope of await work.commands(selectedRunnerId)) {
      const command = JSON.parse(
        Buffer.from(envelope.payload, "base64url").toString(),
      ) as RunnerCommand;
      if (command.type !== "cancel") continue;
      seen.add(command.id);
      await work.acknowledge(selectedRunnerId, command.id);
      await terminated(selectedRunnerId, command);
    }
  }
  async function next(selectedRunnerId = runnerId, acknowledge = true) {
    const until = performance.now() + 10_000;
    while (performance.now() < until) {
      for (const envelope of await work.commands(selectedRunnerId)) {
        const v = verifyRunnerCommand(envelope, {
          trustedKeys: new Map([["fixture", signing.publicKey]]),
          runnerId: selectedRunnerId,
          workspaceId: workspace.id,
          now,
          allowedRepositories: ["fixture/repository"],
          accountBindings: new Set(
            (await listAgentBindings(db, workspace.id))
              .filter((binding) => binding.runnerId === selectedRunnerId)
              .map((binding) => binding.id),
          ),
          claimCommand: (id) => {
            if (seen.has(id)) return false;
            seen.add(id);
            return true;
          },
        });
        if (v.ok) {
          if (acknowledge) await work.acknowledge(selectedRunnerId, v.command.id);
          if (acknowledge && v.command.type === "cancel")
            await terminated(selectedRunnerId, v.command);
          return v.command;
        }
      }
      await delay(5);
    }
    throw new Error("No dispatched runner command");
  }
  const answerStopCheckpoint = async (command: {
    id: string;
    runId: string;
    generation: number;
  }) => {
    if ((await next()).type !== "checkpoint") return;
    const { token } = await work.issueGrant({
      runnerId,
      runId: command.runId,
      commandId: command.id,
      generation: command.generation,
    });
    await work.event({
      runnerId,
      runId: command.runId,
      generation: command.generation,
      token,
      sequence: ((await runnerWorkOf(command.runId))?.lastSequence ?? 0) + 1,
      event: { type: "checkpoint", reason: "stop", dropped: "stopped" },
    });
  };
  let sequence = 0;
  const finishRuns = async () => {
    for (const { id } of await db.run((q) =>
      q.all(q.orm.select({ id: q.t.runner.id }).from(q.t.runner)),
    ))
      await drainCancels(id);
    await seed(db, (q) =>
      q.orm
        .update(q.t.run)
        .set({ status: "ended" })
        .where(
          and(
            eq(q.t.run.status, "active"),
            inArray(
              q.t.run.id,
              q.orm
                .select({ id: q.t.runnerWork.runId })
                .from(q.t.runnerWork)
                .where(isNotNull(q.t.runnerWork.endedAt)),
            ),
          ),
        ),
    );
  };
  async function item() {
    const id = `item-${++sequence}`,
      sessionId = `session-${sequence}`;
    await finishRuns();
    const record = await insertQueuedItem(db, { id, now, sessionKey: sessionId });
    const { run } = await beginImplementRun(db, id, now);
    const linked = Bun.spawnSync([
      "/usr/bin/git",
      "--git-dir",
      mirror,
      "symbolic-ref",
      candidateRef(`display-${id}`),
      "refs/heads/main",
    ]);
    assert.equal(linked.exitCode, 0, linked.stderr.toString());
    await recordLinearInstallation(db, {
      organizationId: "fixture-work",
      oauthClientId: "fixture-app",
      appUserId: "app-user",
      sessionId,
      teamId: "fixture-team",
      observedAtMs: now,
    });
    await bindLinearSessionTask(db, sessionId, record.delegationId, { actorId: "owner" });
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ ownerUserId: userId }).where(eq(q.t.workItem.id, id)),
    );
    await db.transaction((q) =>
      bindWorkItemRepositorySteps(q, id, {
        owner: "fixture",
        repo: "repository",
        remoteUrl: "https://github.com/fixture/repository.git",
      }),
    );
    return { id, run };
  }
  function input(
    record: Awaited<ReturnType<typeof item>>,
    overrides: Partial<RunAgentOptions> = {},
  ): RunAgentOptions {
    return {
      profile: { agent: "codex", model: "model" },
      role: "implementer",
      itemId: `display-${record.id}`,
      runId: record.run.id,
      prompt: "Implement fixture",
      worktreePath: source,
      pawsRoot: root,
      networkGit,
      ...overrides,
    };
  }
  const result = (command: RunnerCommand, role: "implementer" | "reviewer" = "implementer") => ({
    executionId: workspaceId(),
    commandId: command.id,
    role,
    stopReason: "end_turn" as const,
    timedOut: false,
    cancelled: false,
    authRequired: false,
    agentExited: true,
    identity: { session: `session-${command.id}`, model: "model", provider: "fixture" },
  });
  const failoverAbort = new AbortController();
  let pendingFailover: Promise<unknown> | undefined;
  const turns = new AbortController();
  let activeTurn: Promise<unknown> | undefined;
  function startTurn(record: Awaited<ReturnType<typeof item>>, options: RunAgentOptions) {
    let dispatched = Promise.withResolvers<void>();
    const run = backend.forItem(record.id, () => syncSteps(() => dispatched.resolve()));
    const completion = run({ ...options, signal: turns.signal });
    activeTurn = completion;
    async function command() {
      // Why: The command is not visible while assignment is running. Start polling only once
      // the transaction has written it, and surface any placement failure immediately.
      await Promise.race([
        dispatched.promise,
        completion.then(() => assert.fail("Turn ended before dispatch")),
      ]);
      dispatched = Promise.withResolvers<void>();
      return next();
    }
    return { result: completion, command };
  }
  try {
    const denied = await item();
    await assert.rejects(
      backend.forItem(denied.id)(input(denied)),
      /No available paired runner .*outside the runner workspace repository access/,
    );
    assert.equal((await work.commands(runnerId)).length, 0);
    await seed(db, (q) =>
      q.orm.insert(q.t.workspaceRepository).values({
        workspaceId: workspace.id,
        repository: "fixture/repository",
        teamId: "fixture-team",
      }),
    );
    observe("remote selection denies unmapped Linear repositories before dispatch", true, {
      commands: 0,
    });
    if (testPermitsOnly) {
      await db.transaction(function* (q) {
        yield* q.exec(
          q.orm
            .insert(q.t.runnerCapacity)
            .values({ runnerId, capacity: 3 })
            .onConflictDoUpdate({ target: q.t.runnerCapacity.runnerId, set: { capacity: 3 } }),
        );
        yield* q.exec(
          q.orm.insert(q.t.runnerHostStatus).values({
            runnerId,
            reportedAt: now,
            cpuCount: 16,
            memoryTotalBytes: 64 * 1024 ** 3,
          }),
        );
      });
      mkdirSync(join(source, ".agents"));
      writeFileSync(
        join(source, ".agents", "closeout.yaml"),
        `
specVersion: "0.1"
items:
  - { id: plain, kind: command, gate: beforePR, exec: ["true"], timeoutSeconds: 30 }
  - { id: sized, kind: command, gate: beforePR, exec: ["true"], timeoutSeconds: 30, resources: { cpus: 8, memory_gb: 12 } }
`,
      );
      await git(["-C", source, "add", "."]);
      await git(["-C", source, "commit", "-m", "Check policy"]);
      await git(["-C", source, "update-ref", "refs/remotes/origin/main", "HEAD"]);
      writeFileSync(join(source, "result.txt"), "changed");
      const journalRoot = join(root, "permit-journal");
      mkdirSync(journalRoot, { mode: 0o700 });
      const journal = openExecutionJournal(journalRoot);
      const active: Promise<unknown>[] = [];
      const controllers: AbortController[] = [];
      const gates: Array<() => void> = [];
      const observations: RunnerWorkerEvent[] = [];
      let mono = 0;
      const options = { ...backendOptions, mono: () => mono };
      const start = async () => {
        const record = await item();
        const signal = new AbortController();
        controllers.push(signal);
        const turn = (runner = createRemoteAgentRunner(options), stop = signal) => {
          const running = runner.forItem(record.id)(
            input(record, { signal: stop.signal, networkGit: undefined }),
          );
          active.push(running);
          void running.catch(() => undefined);
          return running;
        };
        const worker = new AbortController();
        controllers.push(worker);
        const running = turn();
        const command = await Promise.race([
          next(),
          running.then(() => assert.fail("Turn ended before dispatch")),
        ]);
        assert(command.type === "run");
        const { runId, generation, id: commandId } = command;
        const owner = { runnerId, runId, generation };
        const { token } = await work.issueGrant({ ...owner, commandId });
        const grant = { ...owner, token };
        const execution = journal.admit(command, now)!;
        let bytes = "";
        let flushed = Promise.resolve();
        let exited = false;
        const emit = (event: RunnerWorkerEvent) => {
          if (exited) return;
          observations.push(event);
          bytes += JSON.stringify(event) + "\n";
          const snapshot = Buffer.from(bytes);
          flushed = flushed.then(async () => {
            await journal.ingest(execution.id, snapshot);
            for (const delivery of journal.pending(execution.id)) {
              await work.event({ ...grant, ...delivery });
              journal.sent(execution.id, delivery.sequence);
            }
          });
          active.push(flushed);
          void flushed.catch(() => undefined);
        };
        const retries: Array<() => void> = [];
        const permit = remoteTestPermit(
          emit,
          async (requestId) => {
            await flushed;
            return (await waitFor(
              async () => {
                const answers = await results.answers({
                  ...grant,
                  after: journal.answerCursor(execution.id),
                });
                const match = answers.find(
                  (row) => journal.requestId(execution.id, row.sequence) === requestId,
                );
                if (match) journal.answered(execution.id, match.sequence);
                return match;
              },
              { what: "stored test permit answer", timeoutMs: 15_000 },
            ))!;
          },
          (call) => {
            const started = mono;
            emit({ type: "agent_wait_started", ...call });
            return () => emit({ type: "agent_wait_ended", ...call, waitedMs: mono - started });
          },
          (progress, testPermit) =>
            emit({
              type: "closeout",
              progress:
                testPermit && progress.type === "finished" ? { ...progress, testPermit } : progress,
            }),
          (ms, abort) => {
            assert.equal(ms, 5000);
            const gate = Promise.withResolvers<void>();
            retries.push(gate.resolve);
            abort.addEventListener("abort", () => gate.reject(abort.reason), { once: true });
            return gate.promise;
          },
        );
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        gates.push(finish.resolve);
        const session = createCloseoutSession(source, {
          policy: async () => workspacePolicyFiles(source),
          signal: worker.signal,
          withTestPermit: (check, resources, abort, execute) =>
            permit(check, resources, abort, async (progress) => {
              started.resolve();
              await finish.promise;
              abort.throwIfAborted();
              return execute(progress);
            }),
        });
        return {
          record,
          grant,
          command,
          running,
          turn,
          signal,
          session,
          started,
          finish,
          retries,
          flush: () => flushed,
          async submit() {
            exited = true;
            worker.abort();
            finish.resolve();
            await flushed;
            return results.submit({
              ...grant,
              result: { ...result(command), cancelled: true, stopReason: "cancelled" },
            });
          },
        };
      };
      const lane = () =>
        db.run(function* (q) {
          const { runnerTestPermit: permit } = q.t;
          const granted = yield* q.all(
            q.orm
              .select({ cpus: permit.cpus })
              .from(permit)
              .where(and(eq(permit.runnerId, runnerId), isNotNull(permit.grantedAt))),
          );
          return {
            cpus: granted.reduce((sum, row) => sum + row.cpus, 0),
            capacity: yield* runnerTestCapacitySteps(q, runnerId),
          };
        });
      const retry = (run: Awaited<ReturnType<typeof start>>, check: Promise<string>) =>
        Promise.race([
          waitFor(() => run.retries.shift(), {
            what: "denied permit retry",
            timeoutMs: 15_000,
          }).then((resume) => resume!),
          check.then(assert.fail),
        ]);
      try {
        const first = await start();
        const second = await start();
        assert.equal(await first.session.run("plain"), "plain passed.");
        assert.equal(observations.length, 0);
        const firstCheck = first.session.run("sized");
        void firstCheck.catch(() => undefined);
        await Promise.race([first.started.promise, firstCheck.then(assert.fail)]);
        assert.equal((await lane()).capacity.cpus, 14);
        assert.equal((await lane()).cpus, 8);
        const secondCheck = second.session.run("sized");
        void secondCheck.catch(() => undefined);
        const nextAttempt = await retry(second, secondCheck);
        assert(
          observations.some(
            (event) =>
              event.type === "progress" && event.text.includes(`held by ${first.record.id}`),
          ),
        );
        assert.equal((await lane()).cpus, 8);
        const before = (await getWorkItem(db, second.record.id))!;
        mono += 5000;
        await advance(now + 5000);
        const during = (await accrueAwake(db, second.record.id, mono, now)).item;
        assert.equal(during.waitingMs - before.waitingMs, 5000);
        assert.equal(during.implementMs, before.implementMs);
        const storedAnswer = () => results.answered(first.grant.runId, first.grant.generation, 2);
        assert.equal(await storedAnswer(), '{"granted":true}');
        const permitExpiry = () =>
          db.run(function* (q) {
            const { runnerTestPermit } = q.t;
            return (yield* q.one(
              q.orm
                .select()
                .from(runnerTestPermit)
                .where(eq(runnerTestPermit.runId, first.grant.runId)),
            ))?.expiresAt;
          });
        const expiresAt = await permitExpiry();
        first.signal.abort(new PawsShutdown());
        await first.running.catch(() => undefined);
        await seed(db, (q) =>
          q.orm
            .update(q.t.runnerWork)
            .set({ consumedSequence: 1 })
            .where(eq(q.t.runnerWork.runId, first.grant.runId)),
        );
        const reattach = new AbortController();
        controllers.push(reattach);
        first.turn(createRemoteAgentRunner(options), reattach);
        await waitFor(
          async () => ((await runnerWorkOf(first.grant.runId))?.consumedSequence ?? 0) >= 2,
        );
        assert.equal(await permitExpiry(), expiresAt);
        assert.equal(await storedAnswer(), '{"granted":true}');
        first.finish.resolve();
        assert.equal(await firstCheck, "sized passed.");
        await first.flush();
        await waitFor(async () => (await lane()).cpus === 0, {
          what: "finished progress releases permit",
        });
        nextAttempt();
        await Promise.race([second.started.promise, secondCheck.then(assert.fail)]);
        const firstAgain = first.session.run("sized");
        const resume = await retry(first, firstAgain);
        await second.submit();
        await second.running;
        assert.equal((await lane()).cpus, 0);
        resume();
        await assert.rejects(secondCheck, { name: "AbortError" });
        assert.equal(await firstAgain, "sized passed.");
        observe("in-turn checks share the test permit across runs and Paws restarts", true, null);
      } finally {
        for (const controller of controllers) controller.abort(new PawsShutdown());
        for (const resolve of gates) resolve();
        await Promise.allSettled(active);
        journal.close();
      }
      return;
    }
    if (timeoutOnly) {
      const minute = 60_000;
      for (const [limit, counted, attempts] of [
        [0, 185 * minute, 3],
        [180 * minute, 163 * minute, 3],
        [180 * minute, 180 * minute, 1],
      ] as const) {
        const task = await item();
        await applyWorkItemEvent(db, task.id, "turn_ended");
        await applyWorkItemEvent(db, task.id, "restart", { kind: "restart", reason: "ci" });
        await applyWorkItemEvent(db, task.id, "dispatched");
        await seed(db, (q) =>
          q.orm
            .update(q.t.workItem)
            .set({ maxFixMs: limit, fixMs: counted, agentMs: counted })
            .where(eq(q.t.workItem.id, task.id)),
        );
        const expiresAfter = 10_000;
        const running = backend.forItem(task.id)(
          input(task, { timeoutMs: expiresAfter, networkGit: undefined }),
        );
        const expected = attempts === 1 ? RemoteRunTimedOut : RecoveryBudgetExhausted;
        const stopped = assert.rejects(running, expected);
        for (let attempt = 0; attempt < attempts; attempt++) {
          const command = await next();
          if (command.type !== "run") throw new Error("Expected a runner turn");
          await advance(now + expiresAfter);
          await setRunner(runnerId, { lastSeenAt: now });
          await answerStopCheckpoint(command);
          assert.equal((await next()).type, "cancel");
        }
        await stopped;
        const questions = (await listJobs(db))
          .filter((job) => job.queue === "item.ask")
          .map((job) => job.payload as { itemId: string; kind: string; body: string })
          .filter((request) => request.itemId === task.id);
        observe(
          limit === 0
            ? "unlimited fixes use the recovery budget"
            : attempts === 1
              ? "fixes at the limit ask with the counted time"
              : "fixes below the limit use the recovery budget",
          attempts === 1
            ? questions.length === 1 &&
                questions[0]!.kind === "time-limit" &&
                questions[0]!.body.includes("The fixes stage reached its 3 h limit") &&
                questions[0]!.body.includes("fixes 3 h.")
            : questions.length === 0,
          { attempts, counted, limit, questions },
        );
      }
      return;
    }
    const unsupported = await item();
    await assert.rejects(
      backend.forItem(unsupported.id)(
        input(unsupported, {
          async prepareInputFiles({ workspace: directory, prompt }) {
            return {
              prompt,
              inputFiles: [
                {
                  path: join(directory, "design.txt"),
                  mimeType: "text/plain",
                  bytes: Buffer.from("design"),
                },
              ],
            };
          },
        }),
      ),
      /input transfer is unavailable/,
    );
    assert.equal((await work.commands(runnerId)).length, 0);
    await assert.rejects(
      backend.forItem(unsupported.id)(input(unsupported, { readOnly: true })),
      /reviewer role/,
    );
    observe(
      "unsupported input transfer and conflicting read-only roles fail before work dispatch",
      true,
      { commands: 0 },
    );
    const first = await item();
    const events: AcpEvent[] = [];
    const updates: string[] = [];
    const replies: { text: string; sequence?: number }[] = [];
    const initial = startTurn(
      first,
      input(first, {
        closeoutCheckResults: "notify",
        onEvent: (e) => {
          events.push(e);
        },
        postUpdate: {
          async post(text) {
            updates.push(text);
            return { posted: true };
          },
        },
        reply: {
          async post(text, origin) {
            replies.push({ text, sequence: origin?.sequence });
            return { posted: true };
          },
        },
        closeoutProgress: {
          async record(progress) {
            if (progress.type === "output") return;
            await recordAgentCloseout(db, first.run.id, first.id, progress, Date.now());
          },
        },
        publishArtifact: {
          async publish(snapshot, context) {
            if (context.evidence) {
              assert.deepEqual(context.evidence, {
                checkId: "browser-proof",
                attempt: 2,
                headCommit: "c".repeat(40),
              });
              assert.equal(context.request?.checkId, "browser-proof");
              assert.equal(snapshot.mimeType, "video/webm");
              throw new ArtifactRejectedError("The file is larger than 200 MB.");
            }
            assert.equal(await snapshot.bytes.text(), "Remote evidence");
            assert.equal(context.request?.attachToIssue, true);
            assert.equal(context.itemId, `display-${first.id}`);
            published = true;
            return { url: "https://linear.app/artifact/backend" };
          },
        },
      }),
    );
    const assigned = await initial.command();
    assert.equal(assigned.type, "run");
    if (assigned.type !== "run") throw new Error("Unexpected command");
    assert.equal(assigned.closeoutCheckResults, "notify");
    assert.deepEqual(assigned.checkpointBot, bot);
    assert.equal(assigned.itemId, first.id);
    assert.equal(assigned.runId, first.run.id);
    assert.equal(assigned.repository.baseSha, base);
    assert.deepEqual(assigned.repository.checkoutExclusions ?? [], []);
    assert.equal(assigned.prompt, "Implement fixture");
    const grant = await work.issueGrant({
      runnerId,
      runId: assigned.runId,
      commandId: assigned.id,
      generation: assigned.generation,
    });
    await work.event({
      runnerId,
      runId: assigned.runId,
      generation: assigned.generation,
      token: grant.token,
      sequence: 1,
      event: { type: "progress", text: "Implementation progress" },
    });
    const artifactBytes = Buffer.from("Remote evidence");
    const artifact = {
      id: randomUUID(),
      path: "reports/evidence.txt",
      displayName: "Evidence",
      mimeType: "text/plain",
      sizeBytes: artifactBytes.length,
      sha256: createHash("sha256").update(artifactBytes).digest("hex"),
      attachToIssue: true,
    };
    await artifacts.upload({
      runnerId,
      runId: assigned.runId,
      token: grant.token,
      chunk: {
        generation: assigned.generation,
        artifact,
        index: 0,
        data: artifactBytes.toString("base64"),
      },
    });
    await work.event({
      runnerId,
      runId: assigned.runId,
      generation: assigned.generation,
      token: grant.token,
      sequence: 2,
      event: { type: "artifact", artifact },
    });
    const videoBytes = Buffer.from("Remote video");
    const video = {
      id: randomUUID(),
      path: "reports/proof.webm",
      displayName: "proof.webm",
      mimeType: "video/webm",
      sizeBytes: videoBytes.length,
      sha256: createHash("sha256").update(videoBytes).digest("hex"),
      attachToIssue: false,
      evidence: { checkId: "browser-proof", attempt: 2, headCommit: "c".repeat(40) },
    };
    await artifacts.upload({
      runnerId,
      runId: assigned.runId,
      token: grant.token,
      chunk: {
        generation: assigned.generation,
        artifact: video,
        index: 0,
        data: videoBytes.toString("base64"),
      },
    });
    await work.event({
      runnerId,
      runId: assigned.runId,
      generation: assigned.generation,
      token: grant.token,
      sequence: 3,
      event: { type: "artifact", artifact: video },
    });
    await work.event({
      runnerId,
      runId: assigned.runId,
      generation: assigned.generation,
      token: grant.token,
      sequence: 4,
      event: {
        type: "artifact",
        artifact: { ...artifact, id: randomUUID(), path: "reports/extra.png" },
        dropped: "Paws keeps at most 20 artifacts per run",
      },
    });
    await work.event({
      runnerId,
      runId: assigned.runId,
      generation: assigned.generation,
      token: grant.token,
      sequence: 5,
      event: {
        type: "closeout",
        progress: {
          type: "finished",
          head,
          id: "test",
          kind: "command",
          command: "bun test",
          attempt: 1,
          maxAttempts: 3,
          state: "failed",
          exitCode: 1,
          timedOut: false,
          durationMs: 1_200,
          stdout: "1 fail on the runner",
          stderr: "expected 2, received 3",
          truncated: false,
        },
      },
    });
    await work.event({
      runnerId,
      runId: assigned.runId,
      generation: assigned.generation,
      token: grant.token,
      sequence: 6,
      event: { type: "reply", text: "Yes, the old route still answers with 410." },
    });
    await results.submit({
      runnerId,
      runId: assigned.runId,
      generation: assigned.generation,
      token: grant.token,
      result: { ...result(assigned), candidateSha: head, sessionId: "first-session" },
    });
    const completed = await initial.result;
    assert.equal(completed.stopReason, "end_turn");
    assert.equal(published, true);
    const refusal = await db.run((q) => storedRunnerAnswerSteps(q, assigned, 3));
    assert.deepEqual(JSON.parse(refusal!), { error: "The file is larger than 200 MB." });
    const dropped = await db.run((q) => storedRunnerAnswerSteps(q, assigned, 4));
    assert.deepEqual(JSON.parse(dropped!), {
      error: "reports/extra.png was not published: Paws keeps at most 20 artifacts per run.",
    });
    const publicationAnswer = await db.run((q) => storedRunnerAnswerSteps(q, assigned, 2));
    assert.equal(JSON.parse(publicationAnswer!).url, "https://linear.app/artifact/backend");
    assert.equal(fetched, 1);
    assert.equal(await git(["-C", source, "rev-parse", "HEAD"]), head);
    assert.equal((await getWorkItem(db, first.id))?.state, "running");
    await assert.rejects(work.currentAsync(first.run.id, 1), /fenced/);
    assert.deepEqual(updates, ["Implementation progress"]);
    assert.deepEqual(replies, [
      { text: "Yes, the old route still answers with 410.", sequence: 6 },
    ]);
    const remoteChecks = (await listAgentCloseout(db, [first.run.id])).flatMap((event) =>
      event.progress.type === "finished"
        ? [[event.progress.id, event.progress.state, event.progress.stdout]]
        : [],
    );
    assert.deepEqual(remoteChecks, [["test", "failed", "1 fail on the runner"]]);
    observe(
      "signed remote implementation imports the exact candidate while canonical verification remains pending",
      true,
      { candidate: head, fetched, canonicalState: "running", assignmentEnded: true },
    );
    await git(["-C", source, "reset", "--hard", base]);
    const fetchedBefore = fetched;
    const stopped = await item();
    await reportRunnerVersion(runnerId, CURRENT_RUNNER_RELEASE, Date.now());
    const early = startTurn(stopped, input(stopped));
    const earlyCommand = await early.command();
    if (earlyCommand.type !== "run") throw new Error("Expected an implementation run");
    assert(!Object.hasOwn(earlyCommand, "closeoutCheckResults"));
    const earlyToken = await work.issueGrant({
      runnerId,
      runId: earlyCommand.runId,
      commandId: earlyCommand.id,
      generation: earlyCommand.generation,
    });
    await git(["-C", source, "reset", "--hard", head]);
    await work.event({
      runnerId,
      runId: earlyCommand.runId,
      generation: earlyCommand.generation,
      token: earlyToken.token,
      sequence: 1,
      event: { type: "checkpoint", reason: "stop", sha: head },
    });
    await results.submit({
      runnerId,
      runId: earlyCommand.runId,
      generation: earlyCommand.generation,
      token: earlyToken.token,
      result: {
        ...result(earlyCommand),
        stopReason: "cancelled",
        cancelled: true,
        interrupted: true,
      },
    });
    let resumed = await early.command();
    if (resumed.type === "cancel") resumed = await next();
    if (resumed.type !== "run") throw new Error("Expected one restarted implementation");
    assert.equal((await getWorkItem(db, stopped.id))?.state, "running");
    assert.equal((await getWorkItem(db, stopped.id))?.checkpoint?.wipCommit, head);
    assert.equal(resumed.repository.baseSha, head);
    const resumedToken = await work.issueGrant({
      runnerId,
      runId: resumed.runId,
      commandId: resumed.id,
      generation: resumed.generation,
    });
    await work.event({
      runnerId,
      runId: resumed.runId,
      generation: resumed.generation,
      token: resumedToken.token,
      sequence: 1,
      event: { type: "checkpoint", reason: "stop" },
    });
    await results.submit({
      runnerId,
      runId: resumed.runId,
      generation: resumed.generation,
      token: resumedToken.token,
      result: { ...result(resumed), stopReason: "cancelled", cancelled: true, interrupted: true },
    });
    assert.equal((await early.result).stopReason, "cancelled");
    assert.equal((await getWorkItem(db, stopped.id))?.checkpoint?.wipCommit, head);
    assert.equal(await git(["-C", source, "rev-parse", "HEAD"]), head);
    assert.equal(fetched, fetchedBefore);
    fetched = fetchedBefore;
    const interrupt = async (
      command: Extract<Awaited<ReturnType<typeof next>>, { type: "run" }>,
    ) => {
      const token = (
        await work.issueGrant({
          runnerId,
          runId: command.runId,
          commandId: command.id,
          generation: command.generation,
        })
      ).token;
      const sent = { runnerId, runId: command.runId, generation: command.generation, token };
      await work.event({ ...sent, sequence: 1, event: { type: "checkpoint", reason: "stop" } });
      await results.submit({
        ...sent,
        result: { ...result(command), stopReason: "cancelled", cancelled: true, interrupted: true },
      });
    };
    const laterTurn = startTurn(stopped, input(stopped));
    const runCommand = async () => {
      let command = await laterTurn.command();
      if (command.type === "cancel") command = await next();
      if (command.type !== "run") throw new Error("Expected a run command");
      return command;
    };
    await interrupt(await runCommand());
    await interrupt(await runCommand());
    assert.equal((await laterTurn.result).stopReason, "cancelled");
    observe("an unsolicited interruption saves WIP and restarts only once", true, {
      wipCommit: head,
    });
    /* Security: A refused push still delivers the worker's interruption result, but cannot
     * restart from the previously recorded checkpoint. A failed save and missing stop evidence
     * fail closed too.
     */
    for (const publication of ["refused", "failed", "missing"] as const) {
      const record = await item();
      const publicationRun = startTurn(record, input(record));
      const command = await publicationRun.command();
      if (command.type !== "run") throw new Error("Expected implementation");
      const previousWip = (await getWorkItem(db, record.id))?.checkpoint?.wipCommit;
      const publicationGrant = await work.issueGrant({
        runnerId,
        runId: command.runId,
        commandId: command.id,
        generation: command.generation,
      });
      if (publication === "refused")
        await work.event({
          runnerId,
          runId: command.runId,
          generation: command.generation,
          token: publicationGrant.token,
          sequence: 1,
          event: { type: "checkpoint", reason: "stop", sha: head, dropped: "Git push refused" },
        });
      if (publication === "failed")
        await work.event({
          runnerId,
          runId: command.runId,
          generation: command.generation,
          token: publicationGrant.token,
          sequence: 1,
          event: { type: "checkpoint", reason: "stop", dropped: "The runner could not save" },
        });
      await results.submit({
        runnerId,
        runId: command.runId,
        generation: command.generation,
        token: publicationGrant.token,
        result: { ...result(command), stopReason: "cancelled", cancelled: true, interrupted: true },
      });
      assert.equal((await publicationRun.result).stopReason, "cancelled");
      assert.equal((await getWorkItem(db, record.id))?.checkpoint?.wipCommit, previousWip);
    }
    await clearHostStatus(runnerId);
    observe("a refused, failed or missing stop checkpoint prevents interruption retry", true, {});
    if (interruptionOnly) {
      await git(["-C", source, "reset", "--hard", base]);
      const stalled = await item();
      const stall = startTurn(stalled, input(stalled));
      const command = await stall.command();
      const assignment = { runnerId, runId: stalled.run.id, generation: 1 };
      const stalledGrant = await work.issueGrant({ ...assignment, commandId: command.id });
      await results.submit({
        ...assignment,
        token: stalledGrant.token,
        result: {
          ...result(command),
          candidateSha: head,
          stopReason: "error",
          failureReason: "worker_stalled",
        },
      });
      await assert.rejects(stall.result, /worker stalled/);
      await assert.rejects(work.currentAsync(assignment.runId, assignment.generation), /fenced/);
      const recovered = await getWorkItem(db, stalled.id);
      observe(
        "stalled worker releases its lease and recovers from its WIP commit",
        recovered?.state === "recovering" && recovered.checkpoint?.wipCommit === head,
        {},
      );
      return;
    }
    const stoppedWith = async (errorMessage: string, sessionId: string) => {
      const record = await item();
      const run = backend.forItem(record.id)(input(record));
      const command = await next();
      if (command.type !== "run") throw new Error("Expected an implementation run");
      const stopGrant = await work.issueGrant({
        runnerId,
        runId: command.runId,
        commandId: command.id,
        generation: command.generation,
      });
      await results.submit({
        runnerId,
        runId: command.runId,
        generation: command.generation,
        token: stopGrant.token,
        result: { ...result(command), stopReason: "error", errorMessage, sessionId },
      });
      assert.equal((await run).stopReason, "error");
      return record;
    };
    const usageLimited = await stoppedWith(
      "You've hit your usage limit. Your limit resets in 2h.",
      "limited-session",
    );
    const tooLong = await stoppedWith("Prompt is too long", "too-long-session");
    await reportRunnerVersion(runnerId, CURRENT_RUNNER_RELEASE, Date.now());
    const continued: Record<string, string | null> = {};
    for (const [name, record] of [
      ["ended", first],
      ["errored", stopped],
      ["limited", usageLimited],
      ["tooLong", tooLong],
    ] as const) {
      const stop = new AbortController();
      await finishRuns();
      await setRunStatus(record.run.id, "active");
      const again = backend.forItem(record.id)(
        input(record, { signal: stop.signal, networkGit: undefined }),
      );
      void again.catch(() => undefined);
      let command = await next();
      while (command.type !== "run" || command.itemId !== record.id) command = await next();
      stop.abort();
      await answerStopCheckpoint(command);
      await again.catch(() => undefined);
      continued[name] = command.resumeSessionId ?? null;
    }
    for (const profile of [
      { agent: "codex", model: "new-model" },
      { agent: "claude", model: "new-model" },
    ] as const) {
      await finishRuns();
      await setRunStatus(first.run.id, "active");
      const stop = new AbortController();
      const again = backend.forItem(first.id)(input(first, { profile, signal: stop.signal }));
      void again.catch(() => undefined);
      let command = await next();
      while (command.type !== "run" || command.itemId !== first.id) command = await next();
      assert.deepEqual(command.profile, profile);
      assert.equal(
        command.resumeSessionId,
        profile.agent === "codex" ? "first-session" : undefined,
      );
      assert.equal(command.repository.baseSha, head);
      stop.abort();
      await answerStopCheckpoint(command);
      await again.catch(() => undefined);
    }
    while ((await work.commands(runnerId)).length) await next();
    await clearHostStatus(runnerId);
    observe(
      "a later run resumes the agent session of the item's last run unless that run errored other than at the usage limit",
      continued.ended === "first-session" &&
        continued.errored === null &&
        continued.limited === "limited-session" &&
        continued.tooLong === null,
      continued,
    );
    let runtimeCommand: unknown = null;
    const runtimeLines: string[] = [];
    {
      await reportRunnerVersion(runnerId, CURRENT_RUNNER_RELEASE, Date.now());
      const record = await item();
      const stop = new AbortController();
      const sent = backend.forItem(record.id)(
        input(record, {
          signal: stop.signal,
          checkpoint: false,
          runtimes: async () => ({
            runtimes: [
              { tool: "node", version: "22" },
              { tool: "aqua:cli/cli", version: "2.40.0" },
            ],
            notices: ["Paws refused the mise tool `cargo:ripgrep` in mise.toml."],
          }),
          onEvent: (event) => {
            if (event.type === "progress") runtimeLines.push(event.text.trim());
          },
        }),
      );
      void sent.catch(() => undefined);
      let command = await next();
      while (command.type !== "run" || command.itemId !== record.id) command = await next();
      stop.abort();
      await sent.catch(() => undefined);
      runtimeCommand = command.runtimes ?? null;
    }
    while ((await work.commands(runnerId)).length) await next();
    await clearHostStatus(runnerId);
    observe(
      "a run carries the repository's runtime list to a runner that accepts it and posts its notices",
      JSON.stringify(runtimeCommand) ===
        JSON.stringify([
          { tool: "node", version: "22" },
          { tool: "aqua:cli/cli", version: "2.40.0" },
        ]) &&
        runtimeLines.includes("Paws refused the mise tool `cargo:ripgrep` in mise.toml.") &&
        runtimeLines.some(
          (line) =>
            line.startsWith("Starting on ") && line.endsWith(", node 22, aqua:cli/cli 2.40.0."),
        ),
      { runtimeCommand, runtimeLines },
    );
    await saveHook(
      db,
      {
        id: "uploaded-guard",
        event: "after_edit",
        matcher: null,
        command: '"$PAWS_SKILL_DIR/hooks/check.sh"',
        timeoutSeconds: 60,
        agents: ["codex"],
        skill: "guard",
      },
      Date.now(),
    );
    await reportRunnerVersion(runnerId, CURRENT_RUNNER_RELEASE, Date.now());
    const hookRun = await item();
    const hookStop = new AbortController();
    const hooked = backend.forItem(hookRun.id)(
      input(hookRun, { signal: hookStop.signal, checkpoint: false }),
    );
    void hooked.catch(() => undefined);
    let hookCommand = await next();
    while (hookCommand.type !== "run" || hookCommand.itemId !== hookRun.id)
      hookCommand = await next();
    assert.equal(hookCommand.hooks?.[0]?.skill, "guard");
    hookStop.abort();
    await hooked.catch(() => undefined);
    while ((await work.commands(runnerId)).length) await next();
    await db.run((q) => deleteHookSteps(q, "uploaded-guard"));
    await clearHostStatus(runnerId);
    await git(["-C", source, "reset", "--hard", base]);
    const detached = await item();
    const shutdown = new AbortController();
    const beforeEvents: string[] = [];
    const beforeRestart = backend.forItem(detached.id)(
      input(detached, {
        signal: shutdown.signal,
        onEvent: (event) => {
          if (event.type === "progress" && !event.text.startsWith("Starting on "))
            beforeEvents.push(event.text);
        },
      }),
    );
    void beforeRestart.catch(() => undefined);
    const detachedCommand = await next();
    if (detachedCommand.type !== "run") throw new Error("Expected an implementation run");
    const detachedGrant = await work.issueGrant({
      runnerId,
      runId: detachedCommand.runId,
      commandId: detachedCommand.id,
      generation: detachedCommand.generation,
    });
    await work.event({
      runnerId,
      runId: detachedCommand.runId,
      generation: detachedCommand.generation,
      token: detachedGrant.token,
      sequence: 1,
      event: { type: "progress", text: "Before restart" },
    });
    for (let attempt = 0; attempt < 500 && beforeEvents.length === 0; attempt++) await delay(2);
    shutdown.abort(new PawsShutdown());
    await beforeRestart.catch(() => undefined);
    const leftLive = (await runnerWorkOf(detachedCommand.runId))?.endedAt === null;
    const cancelSent = (await work.commands(runnerId)).length > 0;
    const afterEvents: string[] = [];
    const afterRestart = backend.forItem(detached.id)(
      input(detached, {
        onEvent: (event) => {
          if (event.type === "progress" && !event.text.startsWith("Starting on "))
            afterEvents.push(event.text);
        },
      }),
    );
    await work.event({
      runnerId,
      runId: detachedCommand.runId,
      generation: detachedCommand.generation,
      token: detachedGrant.token,
      sequence: 2,
      event: { type: "progress", text: "After restart" },
    });
    for (let attempt = 0; attempt < 500 && afterEvents.length === 0; attempt++) await delay(2);
    await results.submit({
      runnerId,
      runId: detachedCommand.runId,
      generation: detachedCommand.generation,
      token: detachedGrant.token,
      result: { ...result(detachedCommand), candidateSha: head },
    });
    const fetchedBeforeRestart = fetched;
    const reattached = await afterRestart;
    fetched = fetchedBeforeRestart;
    const redispatched = (await work.commands(runnerId)).length > 0;
    observe(
      "a Paws restart leaves a runner's work running and the next call picks up its later events and result",
      leftLive &&
        !cancelSent &&
        !redispatched &&
        reattached.stopReason === "end_turn" &&
        JSON.stringify(beforeEvents) === JSON.stringify(["Before restart"]) &&
        JSON.stringify(afterEvents) === JSON.stringify(["After restart"]),
      {
        leftLive,
        cancelSent,
        redispatched,
        stopReason: reattached.stopReason,
        beforeEvents,
        afterEvents,
      },
    );
    await git(["-C", source, "reset", "--hard", base]);
    const replayed = await item();
    let replayPublications = 0;
    const origins: unknown[] = [];
    const replayInput = (signal?: AbortSignal) =>
      input(replayed, {
        ...(signal ? { signal } : {}),
        onEvent: (event, origin) => {
          if (event.type === "progress" && !event.text.startsWith("Starting on "))
            origins.push(origin);
        },
        publishArtifact: {
          async publish() {
            replayPublications++;
            await enqueueOutbox(db, {
              target: "linear",
              op: "activity",
              orderingKey: `session-${replayed.id}`,
              idempotencyKey: randomUUID(),
              payload: { body: "Replayed evidence" },
              now,
            });
            return { url: "https://linear.app/artifact/replayed" };
          },
        },
      });
    const replayShutdown = new AbortController();
    const beforeReplay = backend.forItem(replayed.id)(replayInput(replayShutdown.signal));
    void beforeReplay.catch(() => undefined);
    const replayCommand = await next();
    if (replayCommand.type !== "run") throw new Error("Expected an implementation run");
    const replayGrant = await work.issueGrant({
      runnerId,
      runId: replayCommand.runId,
      commandId: replayCommand.id,
      generation: replayCommand.generation,
    });
    const replayBytes = Buffer.from("Replayed evidence");
    const replayArtifact = {
      id: randomUUID(),
      path: "reports/replayed.txt",
      displayName: "Replayed",
      mimeType: "text/plain",
      sizeBytes: replayBytes.length,
      sha256: createHash("sha256").update(replayBytes).digest("hex"),
      attachToIssue: false,
    };
    await artifacts.upload({
      runnerId,
      runId: replayCommand.runId,
      token: replayGrant.token,
      chunk: {
        generation: replayCommand.generation,
        artifact: replayArtifact,
        index: 0,
        data: replayBytes.toString("base64"),
      },
    });
    for (const [at, event] of [
      [1, { type: "artifact", artifact: replayArtifact }],
      [2, { type: "progress", text: "Published the report" }],
    ] as const)
      await work.event({
        runnerId,
        runId: replayCommand.runId,
        generation: replayCommand.generation,
        token: replayGrant.token,
        sequence: at,
        event,
      });
    for (let attempt = 0; attempt < 500 && origins.length === 0; attempt++) await delay(2);
    replayShutdown.abort(new PawsShutdown());
    await beforeReplay.catch(() => undefined);
    await seed(db, (q) =>
      q.orm
        .update(q.t.runnerWork)
        .set({ consumedSequence: 0 })
        .where(eq(q.t.runnerWork.runId, replayCommand.runId)),
    );
    const afterReplay = backend.forItem(replayed.id)(replayInput());
    for (let attempt = 0; attempt < 500 && origins.length < 2; attempt++) await delay(2);
    await results.submit({
      runnerId,
      runId: replayCommand.runId,
      generation: replayCommand.generation,
      token: replayGrant.token,
      result: { ...result(replayCommand), candidateSha: head },
    });
    const fetchedBeforeReplay = fetched;
    const replayResult = await afterReplay;
    fetched = fetchedBeforeReplay;
    const replayRows = (await listOutbox(db, `session-${replayed.id}`)).length;
    const replayAnswer = await db.run((q) => storedRunnerAnswerSteps(q, replayCommand, 1));
    const sameOrigin = {
      runId: replayCommand.runId,
      generation: replayCommand.generation,
      sequence: 2,
    };
    observe(
      "a runner event replayed after a restart keeps its answer and its origin, so it is published once",
      replayResult.stopReason === "end_turn" &&
        replayPublications === 1 &&
        replayRows === 1 &&
        JSON.parse(replayAnswer ?? "{}").url === "https://linear.app/artifact/replayed" &&
        JSON.stringify(origins) === JSON.stringify([sameOrigin, sameOrigin]),
      {
        stopReason: replayResult.stopReason,
        replayPublications,
        replayRows,
        replayAnswer,
        origins,
      },
    );
    await git(["-C", source, "reset", "--hard", base]);
    const accepted = await item();
    const acceptedShutdown = new AbortController();
    const beforeExpiry = backend.forItem(accepted.id)(
      input(accepted, { signal: acceptedShutdown.signal }),
    );
    void beforeExpiry.catch(() => undefined);
    const acceptedCommand = await next();
    if (acceptedCommand.type !== "run") throw new Error("Expected an implementation run");
    acceptedShutdown.abort(new PawsShutdown());
    await beforeExpiry.catch(() => undefined);
    await results.submit({
      runnerId,
      runId: acceptedCommand.runId,
      generation: acceptedCommand.generation,
      token: (
        await work.issueGrant({
          runnerId,
          runId: acceptedCommand.runId,
          commandId: acceptedCommand.id,
          generation: acceptedCommand.generation,
        })
      ).token,
      result: { ...result(acceptedCommand), candidateSha: head },
    });
    await advance(now + 60_001);
    const fetchedBeforeExpiry = fetched;
    const recovered = await backend
      .forItem(accepted.id)(input(accepted))
      .catch((error: unknown) => error);
    const recoveredFetches = fetched - fetchedBeforeExpiry;
    fetched = fetchedBeforeExpiry;
    const placedAgain = (await work.commands(runnerId)).length > 0;
    await work.heartbeat(runnerId);
    observe(
      "a result accepted before the lease expired is consumed after a restart without another execution",
      !placedAgain &&
        recoveredFetches === 1 &&
        !(recovered instanceof Error) &&
        (recovered as { stopReason?: string }).stopReason === "end_turn",
      {
        placedAgain,
        recoveredFetches,
        recovered: recovered instanceof Error ? recovered.message : recovered,
      },
    );
    const reviewer = await item();
    let text = "";
    const reviewed = backend.forItem(reviewer.id)(
      input(reviewer, {
        role: "reviewer",
        closeoutCheckResults: "notify",
        checkoutExclusions: ["captured"],
        readOnly: true,
        resume: { sessionId: "earlier-review", replayPrompt: "Replayed review" },
        onEvent: (e) => {
          if (
            e.type === "session_update" &&
            e.update.sessionUpdate === "agent_message_chunk" &&
            e.update.content.type === "text"
          )
            text += e.update.content.text;
        },
      }),
    );
    const review = await next();
    assert.equal(review.type, "review");
    if (review.type !== "review") throw new Error("Unexpected command");
    assert(!Object.hasOwn(review, "closeoutCheckResults"));
    assert.deepEqual(review.repository.checkoutExclusions, ["captured"]);
    assert.equal(review.prompt, "Replayed review");
    const reviewGrant = await work.issueGrant({
      runnerId,
      runId: review.runId,
      commandId: review.id,
      generation: review.generation,
    });
    await assert.rejects(
      results.submit({
        runnerId,
        runId: review.runId,
        generation: review.generation,
        token: reviewGrant.token,
        result: { ...result(review, "reviewer"), candidateSha: head },
      }),
    );
    await work.event({
      runnerId,
      runId: review.runId,
      generation: review.generation,
      token: reviewGrant.token,
      sequence: 1,
      event: { type: "progress", text: "[]" },
    });
    await results.submit({
      runnerId,
      runId: review.runId,
      generation: review.generation,
      token: reviewGrant.token,
      result: { ...result(review, "reviewer"), reviewText: "[]" },
    });
    await reviewed;
    assert.equal(text, "[]");
    assert.equal(fetched, 1);
    observe(
      "independent remote review replays a resumed prompt, forwards final findings once and cannot publish a candidate",
      true,
      { reviewText: text, implementationFetches: fetched },
    );
    const reviewBase = "b".repeat(40);
    const reviewCommandInput = (record: Awaited<ReturnType<typeof item>>) =>
      input(record, {
        role: "reviewer",
        profile: { agent: "codex", model: "review-model" },
        readOnly: true,
        reviewCommand: { base: reviewBase },
      });
    const refusedReviews: string[] = [];
    for (const overrides of [
      { role: "implementer" as const },
      {
        role: "reviewer" as const,
        readOnly: true,
        profile: { agent: "codex" as const, model: null },
      },
    ]) {
      const record = await item();
      await backend
        .forItem(record.id)(input(record, { ...overrides, reviewCommand: { base: reviewBase } }))
        .catch((error: Error) => refusedReviews.push(error.message));
    }
    await reportRunnerVersion(runnerId, CURRENT_RUNNER_RELEASE, Date.now());
    const commandReviewer = await item();
    let commandText = "";
    const commandReviewed = backend.forItem(commandReviewer.id)({
      ...reviewCommandInput(commandReviewer),
      onEvent: (e) => {
        if (
          e.type === "session_update" &&
          e.update.sessionUpdate === "agent_message_chunk" &&
          e.update.content.type === "text"
        )
          commandText += e.update.content.text;
      },
    });
    let commandReview = await next();
    while (commandReview.type !== "review" || commandReview.itemId !== commandReviewer.id)
      commandReview = await next();
    const commandGrant = await work.issueGrant({
      runnerId,
      runId: commandReview.runId,
      commandId: commandReview.id,
      generation: commandReview.generation,
    });
    await results.submit({
      runnerId,
      runId: commandReview.runId,
      generation: commandReview.generation,
      token: commandGrant.token,
      result: { ...result(commandReview, "reviewer"), reviewText: "[]" },
    });
    await commandReviewed;
    await clearHostStatus(runnerId);
    observe(
      "a review command is sent as a review on its runner with the diff base",
      commandReview.reviewCommand?.base === reviewBase &&
        commandReview.repository.baseSha === head &&
        commandText === "[]" &&
        refusedReviews.length === 2 &&
        /read-only reviewer work/.test(refusedReviews[0]!) &&
        /Claude or Codex model/.test(refusedReviews[1]!),
      { reviewCommand: commandReview.reviewCommand, commandText, refusedReviews },
    );
    const transcriptObjects = createFakeRunnerTranscriptObjects();
    const transcripts = createRunnerTranscripts({
      store: db,
      work,
      objects: transcriptObjects,
      key: randomBytes(32),
    });
    let cancelDuringDownload = false;
    const sealedBackend = createRemoteAgentRunner({
      ...backendOptions,
      transcripts: {
        async download(runId, generation, executionId) {
          const bytes = await transcripts.download(runId, generation, executionId);
          if (cancelDuringDownload) {
            await seed(db, (q) =>
              q.orm
                .update(q.t.workItem)
                .set({ cancelRequested: 1 })
                .where(
                  inArray(
                    q.t.workItem.id,
                    q.orm.select({ id: q.t.run.itemId }).from(q.t.run).where(eq(q.t.run.id, runId)),
                  ),
                ),
            );
          }
          return bytes;
        },
      },
    });
    async function seal(
      command: Extract<RunnerCommand, { type: "run" | "review" | "task" }>,
      token: string,
      executionId: string,
      bytes: Buffer,
    ) {
      const access = { runnerId: command.runnerId, runId: command.runId, token };
      for (let offset = 0; offset < bytes.length; offset += RUNNER_TRANSCRIPT_CHUNK_BYTES) {
        const chunk = bytes.subarray(offset, offset + RUNNER_TRANSCRIPT_CHUNK_BYTES);
        await transcripts.upload(access, {
          generation: command.generation,
          executionId,
          offset,
          sha256: createHash("sha256").update(chunk).digest("hex"),
          data: chunk.toString("base64"),
        });
      }
      await transcripts.finish(access, {
        generation: command.generation,
        executionId,
        offset: bytes.length,
        sizeBytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
    for (const purpose of ["answer", "artifact"] as const) {
      for (const withRepository of [false, true]) {
        const task = await item();
        await saveTaskMode(db, task.id, purpose, 0, withRepository);
        const directory = join(root, `response-${task.id}`);
        mkdirSync(directory, { mode: 0o700 });
        if (withRepository)
          await prepareRepositorySnapshot({
            checkoutExclusions: Array.from(
              { length: 10 },
              (_, index) => `omitted-${index}-${"x".repeat(500)}`,
            ),
            owner: "fixture",
            repo: "repository",
            remoteUrl: source,
            workspace: directory,
            signal: new AbortController().signal,
          });
        assert(!existsSync(join(directory, ".git")));
        const fullResponse = `Complete ${purpose} ` + "x".repeat(1024 * 1024);
        const raw = Buffer.from(
          [
            {
              event: {
                type: "session_update",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: fullResponse },
                },
              },
            },
            { type: "question", text: "Which format?" },
            {
              event: {
                type: "session_update",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "read",
                  status: "completed",
                  rawOutput: "source inspected",
                },
              },
            },
          ]
            .map((row) => JSON.stringify(row) + "\n")
            .join(""),
        );
        const taskEvents: AcpEvent[] = [];
        const taskUpdates: string[] = [];
        const publicActivities: { body: string; action?: unknown }[] = [];
        const reporter = createAcpActivityReporter((activity) => publicActivities.push(activity));
        const beforeFetch: number = fetched;
        const response = sealedBackend.forItem(task.id)(
          input(task, {
            worktreePath: directory,
            readOnly: purpose === "answer",
            closeoutCheckResults: "notify",
            networkGit: undefined,
            onEvent(event) {
              taskEvents.push(event);
              reporter.onEvent(event);
            },
            postUpdate: {
              async post(update) {
                taskUpdates.push(update);
                return { posted: true };
              },
            },
            askTeam: {
              async ask(request) {
                assert.equal(request.question, "Which format?");
                return { answer: "Text" };
              },
            },
            publishArtifact: {
              async publish(snapshot) {
                assert.equal(await snapshot.bytes.text(), "Remote evidence");
                return { url: "https://linear.app/artifact/task" };
              },
            },
          }),
        );
        const command = await next();
        assert.equal(command.type, "task");
        if (command.type !== "task") throw new Error("Expected response task");
        assert(!Object.hasOwn(command, "closeoutCheckResults"));
        assert.equal(command.purpose, purpose);
        assert.equal(command.repository !== undefined, withRepository);
        if (withRepository) {
          assert.equal(command.repository?.baseSha, head);
          assert(!existsSync(join(directory, "repository", ".git")));
        }
        assert.equal(command.sessionId, `session-${sequence}`);
        const taskGrant = await work.issueGrant({
          runnerId,
          runId: command.runId,
          commandId: command.id,
          generation: command.generation,
        });
        await work.event({
          runnerId,
          runId: command.runId,
          generation: command.generation,
          token: taskGrant.token,
          sequence: 1,
          event: { type: "progress", text: "Bounded progress" },
        });
        await work.event({
          runnerId,
          runId: command.runId,
          generation: command.generation,
          token: taskGrant.token,
          sequence: 2,
          event: { type: "question", text: "Which format?", options: [] },
        });
        if (purpose === "artifact") {
          await artifacts.upload({
            runnerId,
            runId: command.runId,
            token: taskGrant.token,
            chunk: {
              generation: command.generation,
              artifact,
              index: 0,
              data: artifactBytes.toString("base64"),
            },
          });
          await work.event({
            runnerId,
            runId: command.runId,
            generation: command.generation,
            token: taskGrant.token,
            sequence: 3,
            event: { type: "artifact", artifact },
          });
        }
        for (let i = 0; i < 500; i++) {
          const answers = await results.answers({
            runnerId,
            runId: command.runId,
            generation: command.generation,
            token: taskGrant.token,
            after: 0,
          });
          if (
            answers.some((value) => value.sequence === 2) &&
            (purpose !== "artifact" || answers.some((value) => value.sequence === 3))
          )
            break;
          if (i === 499) throw new Error("Response task callbacks did not answer");
          await delay(5);
        }
        assert.deepEqual(taskUpdates, ["Bounded progress"]);
        let activitySequence = purpose === "artifact" ? 3 : 2;
        for (const update of [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: 'Setting up the frontend. token="split' },
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: '-credential".' },
          },
          {
            sessionUpdate: "tool_call",
            toolCallId: "browser",
            title: "Run browser",
            kind: "execute",
            status: "in_progress",
            rawInput: { command: "chromium", token: "private-typed-input" },
            _meta: { terminal_output_delta: { data: 'token="split' } },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "browser",
            status: "completed",
            _meta: {
              terminal_output_delta: {
                data:
                  '-credential". Screenshot saved {"access_token":"private-typed-output"} ' +
                  "x".repeat(100_000),
              },
            },
          },
        ] as const)
          assert.equal(
            (await createRunnerWorkHttp(work)(
              new Request("https://runner.example/v1/events", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  authorization: `Bearer ${taskGrant.token}`,
                },
                body: JSON.stringify({
                  runId: command.runId,
                  generation: command.generation,
                  sequence: ++activitySequence,
                  event: { type: "activity", update },
                }),
              }),
              runnerId,
            ))!.status,
            200,
          );
        const receipt = result(command);
        await seal(command, taskGrant.token, receipt.executionId, raw);
        await results.submit({
          runnerId,
          runId: command.runId,
          generation: command.generation,
          token: taskGrant.token,
          result: receipt,
        });
        const taskCompleted = await response;
        reporter.flush();
        assert.deepEqual(
          taskEvents
            .filter((event) => event.type === "progress" && event.messageChunk)
            .map((event) => (event.type === "progress" ? event.text : "")),
          ['Setting up the frontend. token="split', '-credential".'],
        );
        assert(!JSON.stringify(publicActivities).includes("Setting up the frontend"));
        assert(!JSON.stringify(publicActivities).includes("Screenshot saved"));
        assert(!JSON.stringify(publicActivities).includes("private-typed-input"));
        assert(!JSON.stringify(publicActivities).includes("private-typed-output"));
        assert(!JSON.stringify(publicActivities).includes("-credential"));

        const messages = taskEvents.filter(
          (event) =>
            event.type === "session_update" && event.update.sessionUpdate === "agent_message_chunk",
        );
        assert.equal(messages.length, 1);
        const message = messages[0]!;
        assert(
          message.type === "session_update" &&
            message.update.sessionUpdate === "agent_message_chunk" &&
            message.update.content.type === "text",
        );
        assert.equal(message.update.content.text, fullResponse);
        assert(taskCompleted.transcriptPath);
        const history = await recoverAcpConversation(taskCompleted.transcriptPath);
        assert.equal(
          history
            .filter((entry) => entry.kind === "response")
            .map((entry) => entry.body)
            .join(""),
          fullResponse,
        );
        assert.equal(
          JSON.parse(history.find((entry) => entry.kind === "tool_result")!.body).rawOutput,
          "source inspected",
        );
        assert.equal(fetched, beforeFetch);
        assert.equal((await getWorkItem(db, task.id))?.checkpoint, null);
        await assert.rejects(work.currentAsync(command.runId, command.generation), /fenced/);
        observe(
          `remote ${purpose} task with repository=${withRepository} returns complete sealed text and tool history`,
          true,
          {
            responseBytes: fullResponse.length,
            candidateImports: fetched - beforeFetch,
            questionAnswered: true,
            artifactPublished: purpose === "artifact",
          },
        );
      }
    }
    const changedTask = await item();
    await saveTaskMode(db, changedTask.id, "answer");
    await assert.rejects(
      sealedBackend.forItem(changedTask.id)(
        input(changedTask, {
          readOnly: true,
          async prepareInputFiles({ prompt }) {
            await seed(db, (q) =>
              q.orm
                .update(q.t.linearSession)
                .set({ generation: sql`${q.t.linearSession.generation} + 1` })
                .where(eq(q.t.linearSession.sessionId, `session-${sequence}`)),
            );
            return { prompt, inputFiles: [] };
          },
        }),
      ),
      /binding changed/,
    );
    assert.equal((await work.commands(runnerId)).length, 0);
    observe(
      "remote response dispatch rejects a session generation changed during preparation",
      true,
      { commands: 0 },
    );
    const unsafeTask = await item();
    await saveTaskMode(db, unsafeTask.id, "artifact", 0, true);
    const unsafeDirectory = join(root, "unsafe-response");
    mkdirSync(unsafeDirectory, { mode: 0o700 });
    writeFileSync(
      `${unsafeDirectory}.repository.json`,
      JSON.stringify({ owner: "wrong", repo: "repository", commit: head }),
      { mode: 0o600 },
    );
    await assert.rejects(
      sealedBackend.forItem(unsafeTask.id)(input(unsafeTask, { worktreePath: unsafeDirectory })),
      /snapshot binding changed/,
    );
    assert.equal((await work.commands(runnerId)).length, 0);
    observe("remote response repository metadata must match the canonical selection", true, {
      commands: 0,
    });
    const inputs = createRunnerInputStore({ root: join(root, "private-inputs"), work });
    const inputBackend = createRemoteAgentRunner({ ...backendOptions, transcripts, inputs });
    for (const kind of ["run", "review", "answer", "artifact"] as const) {
      const record = await item();
      const isTask = kind === "answer" || kind === "artifact";
      if (isTask) await saveTaskMode(db, record.id, kind);
      const directory = isTask ? join(root, `inputs-${record.id}`) : source;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (!isTask) await git(["-C", source, "reset", "--hard", base]);
      const supplied = Buffer.from("original caller input");
      const preparedBytes = Buffer.from("prepared Linear attachment");
      const fullPrompt =
        kind === "artifact"
          ? "Restored conversation 😺\n" + "h".repeat(20 * 1024 * 1024)
          : `Prepared ${kind} prompt`;
      const request = input(record, {
        worktreePath: directory,
        role: kind === "review" ? "reviewer" : "implementer",
        readOnly: kind === "review" || kind === "answer",
        inputFiles: [
          { path: "private/supplied.bin", mimeType: "application/octet-stream", bytes: supplied },
        ],
        async prepareInputFiles() {
          supplied.fill(0);
          await delay(1);
          return {
            prompt: fullPrompt,
            inputFiles: [
              {
                path: join(directory, "private/prepared.txt"),
                mimeType: "text/plain",
                bytes: preparedBytes,
              },
            ],
          };
        },
      });
      const pendingInput = inputBackend.forItem(record.id)(request);
      const dispatched = await next();
      if (dispatched.type !== "run" && dispatched.type !== "review" && dispatched.type !== "task")
        throw new Error("Expected input-bearing command");
      assert.equal(dispatched.type, isTask ? "task" : kind);
      assert.equal(dispatched.inputFiles?.length, 2);
      const expected = [
        Buffer.from("original caller input"),
        Buffer.from("prepared Linear attachment"),
      ];
      preparedBytes.fill(0);
      const inputGrant = await work.issueGrant({
        runnerId,
        runId: dispatched.runId,
        commandId: dispatched.id,
        generation: dispatched.generation,
      });
      for (const [fileId, bytes] of expected.entries()) {
        const descriptor: RunnerInputFile = dispatched.inputFiles![fileId]!;
        assert.equal(descriptor.sha256, createHash("sha256").update(bytes).digest("hex"));
        assert.equal(
          descriptor.path,
          fileId === 0 ? "private/supplied.bin" : "private/prepared.txt",
        );
        const chunk = await inputs.read(
          { runnerId, runId: dispatched.runId, token: inputGrant.token },
          { commandId: dispatched.id, generation: dispatched.generation, fileId, offset: 0 },
        );
        assert.deepEqual(Buffer.from(chunk.data, "base64"), bytes);
        assert(!existsSync(join(directory, descriptor.path)));
      }
      if (kind === "artifact") {
        assert(dispatched.promptContext);
        assert.equal(dispatched.promptContext.sizeBytes, Buffer.byteLength(fullPrompt));
        assert.equal(
          dispatched.promptContext.sha256,
          createHash("sha256").update(fullPrompt).digest("hex"),
        );
        assert(dispatched.prompt.length < 65536);
        const chunks: Buffer[] = [];
        let offset = 0;
        while (offset < dispatched.promptContext.sizeBytes) {
          const chunk = await inputs.readContext(
            { runnerId, runId: dispatched.runId, token: inputGrant.token },
            { commandId: dispatched.id, generation: dispatched.generation, offset },
          );
          const bytes = Buffer.from(chunk.data, "base64");
          assert.equal(chunk.sha256, createHash("sha256").update(bytes).digest("hex"));
          assert(bytes.length > 0);
          chunks.push(bytes);
          offset += bytes.length;
        }
        assert.equal(Buffer.concat(chunks).toString("utf8"), fullPrompt);
      } else {
        assert.equal(dispatched.prompt, fullPrompt);
        assert.equal(dispatched.promptContext, undefined);
      }
      const inputReceipt = result(dispatched, kind === "review" ? "reviewer" : "implementer");
      await seal(
        dispatched,
        inputGrant.token,
        inputReceipt.executionId,
        Buffer.from(
          JSON.stringify({
            event: {
              type: "session_update",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Complete input response" },
              },
            },
          }) + "\n",
        ),
      );
      await results.submit({
        runnerId,
        runId: dispatched.runId,
        generation: dispatched.generation,
        token: inputGrant.token,
        result: {
          ...inputReceipt,
          ...(kind === "run" ? { candidateSha: head } : {}),
          ...(kind === "review" ? { reviewText: "[]" } : {}),
        },
      });
      await pendingInput;
      await assert.rejects(async () =>
        inputs.read(
          { runnerId, runId: dispatched.runId, token: inputGrant.token },
          { commandId: dispatched.id, generation: dispatched.generation, fileId: 0, offset: 0 },
        ),
      );
      observe(
        `remote ${kind} snapshots supplied and prepared private files before signed dispatch`,
        true,
        {
          files: 2,
          callerMutationIgnored: true,
          preparedMutationIgnored: true,
          fullPromptBytes: Buffer.byteLength(fullPrompt),
          context: kind === "artifact",
          endedGrantDenied: true,
        },
      );
    }
    const badInputs = await item();
    await assert.rejects(
      inputBackend.forItem(badInputs.id)(
        input(badInputs, {
          inputFiles: [
            { path: join(root, "outside"), mimeType: "text/plain", bytes: Buffer.from("outside") },
          ],
        }),
      ),
      /inside the workspace/,
    );
    await assert.rejects(
      inputBackend.forItem(badInputs.id)(
        input(badInputs, {
          inputFiles: Array.from({ length: 20 }, (_, i) => ({
            path: `private/${i}.txt`,
            mimeType: "text/plain",
            bytes: Buffer.from("small"),
          })),
          async prepareInputFiles() {
            return {
              prompt: "Combined inputs",
              inputFiles: [
                { path: "private/extra.txt", mimeType: "text/plain", bytes: Buffer.from("extra") },
              ],
            };
          },
        }),
      ),
      /file limit/,
    );
    await assert.rejects(
      backend.forItem(badInputs.id)(input(badInputs, { prompt: "h".repeat(65537) })),
      /conversation context transfer is unavailable/,
    );
    assert.equal((await work.commands(runnerId)).length, 0);
    observe(
      "private input path and aggregate bounds and missing context transport reject before assignment",
      true,
      { commands: 0 },
    );
    const sealed = await item();
    const sealedPath = join(runDir(root, sealed.run.id), "acp.jsonl");
    mkdirSync(runDir(root, sealed.run.id), { recursive: true });
    const prefix = Buffer.from(
      JSON.stringify({
        event: {
          type: "session_update",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Prior turn" },
          },
        },
      }) + "\n",
    );
    writeFileSync(sealedPath, prefix);
    const fullText = "Complete history " + "z".repeat(10 * 1024 * 1024);
    const raw = Buffer.from(
      [
        {
          event: {
            type: "session_update",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: fullText },
            },
          },
        },
        { type: "question", text: "Continue?" },
        { type: "artifact", path: "report.txt" },
        {
          event: {
            type: "session_update",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "check",
              status: "completed",
              rawOutput: "Checked",
            },
          },
        },
      ]
        .map((row) => JSON.stringify(row) + "\n")
        .join(""),
    );
    const receivedProgress: string[] = [];
    for (let turn = 0; turn < 2; turn++) {
      const before = readFileSync(sealedPath);
      const response = sealedBackend.forItem(sealed.id)(
        input(sealed, {
          role: "reviewer",
          readOnly: true,
          postUpdate: {
            async post(update) {
              receivedProgress.push(update);
              return { posted: true };
            },
          },
        }),
      );
      const command = await next();
      if (command.type !== "review") throw new Error("Unexpected sealed transcript command");
      const transcriptGrant = await work.issueGrant({
        runnerId,
        runId: command.runId,
        commandId: command.id,
        generation: command.generation,
      });
      const receipt = result(command, "reviewer");
      await seal(command, transcriptGrant.token, receipt.executionId, raw);
      for (let eventSequence = 1; eventSequence <= 130; eventSequence++) {
        await work.event({
          runnerId,
          runId: command.runId,
          generation: command.generation,
          token: transcriptGrant.token,
          sequence: eventSequence,
          event: { type: "progress", text: `turn-${turn}-event-${eventSequence}` },
        });
      }
      await results.submit({
        runnerId,
        runId: command.runId,
        generation: command.generation,
        token: transcriptGrant.token,
        result: receipt,
      });
      const sealedResult = await response;
      assert.equal(sealedResult.transcriptPath, sealedPath);
      assert(receivedProgress.includes(`turn-${turn}-event-130`));
      const mirrored = readFileSync(sealedPath);
      assert.deepEqual(mirrored.subarray(0, before.length), before);
      assert.deepEqual(mirrored.subarray(before.length, before.length + raw.length), raw);
      const history = await recoverAcpConversation(sealedPath, before.length);
      assert.equal(history[0]?.body, fullText);
      assert.equal(JSON.parse(history[1]!.body).rawOutput, "Checked");
    }
    observe(
      "sealed complete remote history replaces only the current turn and preserves previous turns",
      true,
      { rawBytes: raw.length, turns: 2, recoveredTool: "Checked" },
    );
    for (const failure of ["unsealed", "mismatched", "cancelled"] as const) {
      const rejected = await item();
      const response = sealedBackend.forItem(rejected.id)(
        input(rejected, { role: "reviewer", readOnly: true }),
      );
      const rejection = assert.rejects(
        response,
        failure === "unsealed"
          ? /not complete/
          : failure === "mismatched"
            ? /execution changed/
            : /no longer active/,
      );
      const command = await next();
      if (command.type !== "review") throw new Error("Unexpected rejected transcript command");
      const transcriptGrant = await work.issueGrant({
        runnerId,
        runId: command.runId,
        commandId: command.id,
        generation: command.generation,
      });
      const receipt = result(command, "reviewer");
      if (failure !== "unsealed")
        await seal(
          command,
          transcriptGrant.token,
          failure === "mismatched" ? workspaceId() : receipt.executionId,
          Buffer.from("{}\n"),
        );
      cancelDuringDownload = failure === "cancelled";
      await results.submit({
        runnerId,
        runId: command.runId,
        generation: command.generation,
        token: transcriptGrant.token,
        result: receipt,
      });
      await rejection;
      cancelDuringDownload = false;
      const path = join(runDir(root, rejected.run.id), "acp.jsonl");
      assert(!existsSync(path) || !readFileSync(path).includes(Buffer.from("{}\n")));
      assert.equal((await next()).type, "cancel");
      observe(
        `remote transcript ${failure} cannot publish sealed history or complete the assignment`,
        true,
        { canonicalState: (await getWorkItem(db, rejected.id))?.state },
      );
    }
    const prepared = await item();
    const preparation = backend.forItem(prepared.id)(
      input(prepared, {
        prepareOnly: true,
        role: "reviewer",
        closeoutCheckResults: "notify",
        profile: { agent: "codex" as const, model: null },
      }),
    );
    const probe = await next();
    assert.equal(probe.type, "probe");
    if (probe.type !== "probe") throw new Error("Unexpected preparation command");
    assert(!Object.hasOwn(probe, "closeoutCheckResults"));
    assert.equal(probe.profile.model, null);
    await health.submit(runnerId, { ...result(probe), models: [{ id: "model", name: "Model" }] });
    const ready = await preparation;
    assert.equal(ready.role, "reviewer");
    assert.equal(ready.identity?.model, "model");
    observe("remote preflight uses signed probe delivery with its requested role", true, {
      profile: ready.identity,
      role: ready.role,
    });
    await git(["-C", source, "reset", "--hard", base]);
    const asked = await item();
    let opened = false;
    let contextBody: string | undefined;
    const questioning = backend.forItem(asked.id)(
      input(asked, {
        askTeam: {
          async ask(request, context) {
            assert.equal(context.runId, asked.run.id);
            if (request.question === "Which rows count as archived?") {
              const asked2 = await askQuestion(
                db,
                { itemId: asked.id, runId: asked.run.id, sessionId: `session-${sequence}` },
                "agent",
                request.question,
                {
                  ...(request.options ? { options: request.options } : {}),
                  ...(request.context ? { context: request.context } : {}),
                  now,
                },
              );
              assert.equal(asked2.question.context, "Rows 1-16 are listed in report.md.");
              const [elicitation] = await db.run((q) =>
                q.all(
                  q.orm
                    .select({ payload: q.t.outbox.payload })
                    .from(q.t.outbox)
                    .where(
                      and(
                        eq(q.t.outbox.op, "elicitation"),
                        eq(q.t.outbox.idempotencyKey, `question:${asked2.question.id}`),
                      ),
                    ),
                ),
              );
              contextBody = (elicitation?.payload as { body?: string } | undefined)?.body;
              await answerQuestion(db, asked2.question.id, {
                answer: "all",
                answeredBy: "owner",
                now,
              });
              return { answer: "all" };
            }
            assert.equal(request.question, "Include archived rows?");
            assert.deepEqual(request.options, [{ label: "Include", value: "yes" }]);
            assert.equal(request.context, undefined);
            const question = await db.transaction(function* (q) {
              yield* applyWorkItemEventSteps(q, asked.id, "blocking_question");
              return yield* openQuestionSteps(q, {
                itemId: asked.id,
                runId: asked.run.id,
                sessionId: `session-${sequence}`,
                body: request.question,
                now,
              });
            });
            opened = true;
            await delay(10, undefined, { signal: context.signal });
            await db.transaction(function* (q) {
              yield* answerQuestionSteps(q, question.id, {
                answer: "yes",
                answeredBy: "owner",
                now,
              });
              yield* applyWorkItemEventSteps(q, asked.id, "answer_received");
            });
            return { answer: "yes" };
          },
        },
      }),
    );
    const questionCommand = await next();
    assert.equal(questionCommand.type, "run");
    if (questionCommand.type !== "run") throw new Error("Unexpected command");
    const questionGrant = await work.issueGrant({
      runnerId,
      runId: questionCommand.runId,
      commandId: questionCommand.id,
      generation: questionCommand.generation,
    });
    await work.event({
      runnerId,
      runId: questionCommand.runId,
      generation: questionCommand.generation,
      token: questionGrant.token,
      sequence: 1,
      event: {
        type: "question",
        text: "Include archived rows?",
        options: [{ label: "Include", value: "yes" }],
      },
    });
    let answered = false;
    for (let i = 0; i < 500; i++) {
      const answers = await results.answers({
        runnerId,
        runId: questionCommand.runId,
        generation: questionCommand.generation,
        token: questionGrant.token,
        after: 0,
      });
      if (answers.length) {
        assert.deepEqual(answers, [{ sequence: 1, answer: "yes" }]);
        answered = true;
        break;
      }
      await delay(5);
    }
    assert(opened && answered);
    await work.event({
      runnerId,
      runId: questionCommand.runId,
      generation: questionCommand.generation,
      token: questionGrant.token,
      sequence: 2,
      event: {
        type: "question",
        text: "Which rows count as archived?",
        context: "Rows 1-16 are listed in report.md.",
        options: [],
      },
    });
    let contextAnswered = false;
    for (let i = 0; i < 500 && !contextAnswered; i++) {
      contextAnswered =
        (
          await results.answers({
            runnerId,
            runId: questionCommand.runId,
            generation: questionCommand.generation,
            token: questionGrant.token,
            after: 1,
          })
        ).length > 0;
      if (!contextAnswered) await delay(5);
    }
    assert(contextAnswered);
    const shown = contextBody ?? "";
    assert(shown.includes("Rows 1-16 are listed in report.md."));
    assert(shown.includes("Which rows count as archived?"));
    await results.submit({
      runnerId,
      runId: questionCommand.runId,
      generation: questionCommand.generation,
      token: questionGrant.token,
      result: { ...result(questionCommand), candidateSha: head },
    });
    await questioning;
    observe(
      "remote questions use the existing Linear question channel and immutable answer sequence",
      true,
      { opened, answered, canonicalState: (await getWorkItem(db, asked.id))?.state },
    );
    observe(
      "a remote question without context, as an older runner sends it, is still accepted",
      opened && answered,
      { opened, answered },
    );
    observe(
      "a remote question's context is stored and shown in the Linear elicitation body",
      true,
      { contextBody },
    );
    const unpushed = await item();
    const pushQuestions: string[] = [];
    const pushing = backend.forItem(unpushed.id)(
      input(unpushed, {
        askTeam: {
          async ask(request, context) {
            assert.equal(context.runId, unpushed.run.id);
            pushQuestions.push(request.question);
            return { answer: "Question posted to the team." };
          },
        },
      }),
    );
    const pushCommand = await next();
    if (pushCommand.type !== "run") throw new Error("Unexpected push command");
    const pushGrant = await work.issueGrant({
      runnerId,
      runId: pushCommand.runId,
      commandId: pushCommand.id,
      generation: pushCommand.generation,
    });
    const pushError =
      "GitHub git operation failed: fatal: unable to access 'https://github.com/fixture/repository.git/': The requested URL returned error: 502";
    await results.submit({
      runnerId,
      runId: pushCommand.runId,
      generation: pushCommand.generation,
      token: pushGrant.token,
      result: {
        ...result(pushCommand),
        stopReason: "error",
        errorMessage: `The runner stopped this run: the candidate push to paws/unpushed failed 6 times: ${pushError}.`,
        pushFailure: { branch: "paws/unpushed", error: pushError },
      },
    });
    const unpushedResult = await pushing;
    assert.equal(unpushedResult.stopReason, "error");
    assert.equal(pushQuestions.length, 1);
    assert(pushQuestions[0]!.includes("`paws/unpushed`"));
    assert(pushQuestions[0]!.includes("The requested URL returned error: 502"));
    observe(
      "a candidate push the runner gave up on asks the team once with the push error and branch",
      true,
      { questions: pushQuestions.length },
    );
    await git(["-C", source, "reset", "--hard", base]);
    const mismatched = await item();
    importWrongHead = true;
    const mismatchRun = backend.forItem(mismatched.id)(input(mismatched));
    const mismatchRejection = assert.rejects(mismatchRun, /HEAD does not match/);
    const mismatchCommand = await next();
    if (mismatchCommand.type !== "run") throw new Error("Unexpected candidate command");
    const mismatchGrant = await work.issueGrant({
      runnerId,
      runId: mismatchCommand.runId,
      commandId: mismatchCommand.id,
      generation: mismatchCommand.generation,
    });
    await results.submit({
      runnerId,
      runId: mismatchCommand.runId,
      generation: mismatchCommand.generation,
      token: mismatchGrant.token,
      result: { ...result(mismatchCommand), candidateSha: head },
    });
    await mismatchRejection;
    const mismatchCancel = await next();
    assert.equal(mismatchCancel.type, "cancel");
    assert.equal((await getWorkItem(db, mismatched.id))?.state, "running");
    importWrongHead = false;
    observe("candidate import mismatch rejects completion and fences the assignment", true, {
      head: await git(["-C", source, "rev-parse", "HEAD"]),
      canonicalState: "running",
    });
    const absent = await item();
    const absentRun = backend.forItem(absent.id)(input(absent));
    const absentRejection = assert.rejects(absentRun, /no candidate commit/);
    const absentCommand = await next();
    if (absentCommand.type !== "run") throw new Error("Unexpected absent candidate command");
    const absentGrant = await work.issueGrant({
      runnerId,
      runId: absentCommand.runId,
      commandId: absentCommand.id,
      generation: absentCommand.generation,
    });
    await results.submit({
      runnerId,
      runId: absentCommand.runId,
      generation: absentCommand.generation,
      token: absentGrant.token,
      result: result(absentCommand),
    });
    await absentRejection;
    assert.equal((await next()).type, "cancel");
    observe(
      "successful implementation without a candidate cannot finish or approve the task",
      true,
      { canonicalState: (await getWorkItem(db, absent.id))?.state },
    );
    const unauthorized = await item();
    const beforeUnauthorized = fetched;
    const unauthorizedRun = backend.forItem(unauthorized.id)(
      input(unauthorized, { networkGit: undefined }),
    );
    const unauthorizedRejection = assert.rejects(
      unauthorizedRun,
      /authorized implementation import/,
    );
    const unauthorizedCommand = await next();
    if (unauthorizedCommand.type !== "run") throw new Error("Unexpected unauthorized candidate");
    const unauthorizedGrant = await work.issueGrant({
      runnerId,
      runId: unauthorizedCommand.runId,
      commandId: unauthorizedCommand.id,
      generation: unauthorizedCommand.generation,
    });
    await results.submit({
      runnerId,
      runId: unauthorizedCommand.runId,
      generation: unauthorizedCommand.generation,
      token: unauthorizedGrant.token,
      result: { ...result(unauthorizedCommand), candidateSha: head },
    });
    await unauthorizedRejection;
    assert.equal((await next()).type, "cancel");
    assert.equal(fetched, beforeUnauthorized);
    assert.equal(await git(["-C", source, "rev-parse", "HEAD"]), base);
    observe("missing scoped Git authorization cannot fall back to a local candidate import", true, {
      fetched,
      head: base,
    });
    const cancelled = await item();
    const abort = new AbortController();
    const cancelledRun = backend.forItem(cancelled.id)(input(cancelled, { signal: abort.signal }));
    const rejection = assert.rejects(cancelledRun);
    const waiting = await next();
    assert.equal(waiting.type, "run");
    abort.abort();
    await answerStopCheckpoint(waiting as Extract<RunnerCommand, { type: "run" }>);
    await rejection;
    const cancel = await next();
    assert.equal(cancel.type, "cancel");
    assert.equal((await getWorkItem(db, cancelled.id))?.state, "running");
    observe("cancellation queues a fenced stop without approving the canonical run", true, {
      cancelType: cancel.type,
      canonicalState: "running",
    });
    const expired = await item();
    const expiring = backend.forItem(expired.id)(input(expired));
    const expiry = assert.rejects(expiring, /lease expired/);
    await next();
    await advance(now + 60_000 + RUNNER_LEASE_GRACE_MS);
    await expiry;
    observe(
      "expired remote lease rejects the waiting result and cannot silently run locally",
      true,
      { leaseMs: 60000 },
    );
    for (const envelope of await work.commands(runnerId)) {
      const command = JSON.parse(
        Buffer.from(envelope.payload, "base64url").toString(),
      ) as RunnerCommand;
      if (command.type === "cancel") {
        await work.acknowledge(runnerId, command.id);
        await terminated(runnerId, command);
      }
    }
    const hostIds = [runnerId];
    for (const name of ["second", "third"]) {
      const hostKey = await createRunnerKey(join(root, `client-${name}`));
      const enrollment = { name, csr: hostKey.csr };
      const enrolled = await control.enroll({
        ...enrollment,
        token: (await control.createEnrollment(principal, enrollment)).token,
      });
      await control.setStatus(principal, enrolled.runnerId, "active");
      hostIds.push(enrolled.runnerId);
    }
    hostIds.sort((a, b) => a.localeCompare(b));
    await seed(db, (q) =>
      q.orm
        .update(q.t.runner)
        .set({ isolation: "issue_vm" })
        .where(inArray(q.t.runner.id, hostIds)),
    );
    for (const hostId of hostIds) await work.heartbeat(hostId);
    const placements: string[] = [];
    const observedFailures: string[] = [];
    const failoverItem = await item();
    for (const [index, id] of hostIds.entries()) {
      await seed(db, (q) =>
        q.orm
          .insert(q.t.runnerAgentPolicy)
          .values({ runnerId: id, agent: "codex", virtualFinish: index * 10 }),
      );
    }
    await bindFixtureAccounts(db);
    for (const id of hostIds)
      await offerFixtureModels(db, id, "codex", [
        "model",
        "new-model",
        "review-model",
        "independent-model",
      ]);
    const placement = createRunnerPlacement({
      store: db,
      now: () => now,
    });
    let selectionReads = 0;
    const placedBackend = createRemoteAgentRunner({
      ...backendOptions,
      placement: {
        candidates(request) {
          selectionReads++;
          return placement.candidates(request);
        },
        *startedSteps(q, request) {
          assert(yield* inTransaction(q));
          assert(
            yield* q.one(
              request.purpose === "work"
                ? q.orm
                    .select({ id: q.t.runnerWork.commandId })
                    .from(q.t.runnerWork)
                    .where(
                      and(
                        eq(q.t.runnerWork.commandId, request.commandId),
                        eq(q.t.runnerWork.runnerId, request.runnerId),
                      ),
                    )
                : q.orm
                    .select({ id: q.t.runnerCommand.id })
                    .from(q.t.runnerCommand)
                    .where(
                      and(
                        eq(q.t.runnerCommand.id, request.commandId),
                        eq(q.t.runnerCommand.runnerId, request.runnerId),
                      ),
                    ),
            ),
          );
          yield* placement.startedSteps(q, request);
          placements.push(request.runnerId);
        },
        *finishedSteps(q, observation) {
          assert(yield* inTransaction(q));
          const disposition = yield* placement.finishedSteps(q, observation);
          if (disposition.retryable)
            observedFailures.push(
              observation.failure ??
                (observation.result?.authRequired ? "auth_expired" : "quota_exhausted"),
            );
          return disposition;
        },
      },
    });
    {
      const affinityBackend = createRemoteAgentRunner({
        ...backendOptions,
        placement,
        async fetchCandidate(candidate) {
          assert.equal(candidate.candidateSha, head);
          await git(["-C", candidate.mirror, "update-ref", candidate.ref, head]);
        },
      });
      for (const host of hostIds) await reportRunnerVersion(host, CURRENT_RUNNER_RELEASE, now);
      for (const unavailable of ["offline", "revoked", "draining", "paused"] as const) {
        const record = await item();
        const affinityNotices: string[] = [];
        const firstHost = (
          await placement.candidates({
            itemId: record.id,
            profile: { agent: "codex", model: "model" },
            role: "implementer",
            purpose: "work",
          })
        )[0]!.id;
        const step = async (host: string, role: "implementer" | "reviewer") => {
          const model = role === "reviewer" ? "review-model" : "model";
          const affinityTurn = affinityBackend.forItem(record.id)(
            input(record, {
              role,
              readOnly: role === "reviewer",
              profile: { agent: "codex", model },
              onEvent(event) {
                if (event.type === "progress") affinityNotices.push(event.text);
              },
            }),
          );
          const command = await next(host);
          assert(command.type === "run" || command.type === "review");
          assert.equal(command.runnerId, host);
          assert.equal(await slotsTaken(db, hostIds, now, true), 1);
          const affinityGrant = await work.issueGrant({
            runnerId: host,
            runId: command.runId,
            commandId: command.id,
            generation: command.generation,
          });
          await results.submit({
            runnerId: host,
            runId: command.runId,
            generation: command.generation,
            token: affinityGrant.token,
            result: {
              ...result(command, role),
              identity: { ...result(command, role).identity, model },
              ...(role === "reviewer"
                ? { reviewText: "Independent approval" }
                : { candidateSha: head, sessionId: `agent-${command.id}` }),
            },
          });
          await affinityTurn;
          assert.equal(await slotsTaken(db, hostIds, now, false), 1);
          return command;
        };
        const implemented = await step(firstHost, "implementer");
        await advance(now + 180_001);
        for (const id of hostIds) await work.heartbeat(id);
        await step(firstHost, "reviewer");
        const sameRunnerFix = await step(firstHost, "implementer");
        assert.equal(
          "resumeSessionId" in sameRunnerFix && sameRunnerFix.resumeSessionId,
          `agent-${implemented.id}`,
        );
        affinityNotices.length = 0;
        if (unavailable === "offline") await setRunner(firstHost, { lastSeenAt: now - 60_001 });
        else if (unavailable === "revoked") await setRunner(firstHost, { revokedAt: now });
        else await setRunner(firstHost, { status: unavailable });
        const replacement = (
          await placement.candidates({
            itemId: record.id,
            profile: { agent: "codex", model: "review-model" },
            role: "reviewer",
            purpose: "work",
            previousRunnerId: firstHost,
          })
        )[0]!.id;
        assert.notEqual(replacement, firstHost);
        const moved = await step(replacement, "reviewer");
        assert(!("resumeSessionId" in moved));
        assert.equal(await runnerSlotsHeldBetweenCommands(db, firstHost, now), 0);
        /* Invariant: Reviewer preflight after a moved review/ejection must not use cached model
         * evidence or the checkout pin. A revoked previous generation must not prevent
         * reviewerPreparation.
         */
        await seed(db, (q) => q.orm.update(q.t.runnerAgentPolicy).set({ resolvedModel: "model" }));
        const prepareRequest = {
          itemId: record.id,
          profile: { agent: "codex" as const, model: null },
          role: "reviewer" as const,
          purpose: "prepare" as const,
        };
        const reviewerPrepareHost = (await placement.candidates(prepareRequest))[0]!.id;
        const reviewerPreparation = affinityBackend.forItem(record.id)(
          input(record, {
            role: "reviewer",
            prepareOnly: true,
            profile: prepareRequest.profile,
          }),
        );
        void reviewerPreparation.catch(() => undefined);
        const reviewerProbe = await next(reviewerPrepareHost);
        assert.equal(reviewerProbe.type, "probe");
        await health.submit(reviewerPrepareHost, {
          ...result(reviewerProbe),
          models: [{ id: "model", name: "Model" }],
        });
        assert.equal((await reviewerPreparation).stopReason, "end_turn");
        /* Invariant: Bringing the original host back must not pull the run back or repeat its
         * notice.
         */
        await setRunner(firstHost, { status: "active", revokedAt: null, lastSeenAt: now });
        const fixed = await step(replacement, "implementer");
        assert(!("resumeSessionId" in fixed));
        assert.equal(
          affinityNotices.filter((notice) => notice.startsWith("Starting a new session on")).length,
          1,
        );
        await setRunStatus(record.run.id, "ended");
      }
      observe(
        "Implementation, review and fixes keep one runner slot, replacing unavailable hosts once",
        true,
        { states: ["offline", "revoked", "draining", "paused"] },
      );
    }
    {
      const responseBackend = createRemoteAgentRunner({
        ...backendOptions,
        placement,
        transcripts,
      });
      for (const purpose of ["answer", "artifact"] as const) {
        const record = await item();
        await saveTaskMode(db, record.id, purpose);
        const host = (
          await placement.candidates({
            itemId: record.id,
            profile: { agent: "codex", model: "model" },
            role: "implementer",
            purpose: "work",
          })
        )[0]!.id;
        for (let round = 0; round < 2; round++) {
          const affinityTurn = responseBackend.forItem(record.id)(
            input(record, { readOnly: purpose === "answer" }),
          );
          const command = await next(host);
          assert.equal(command.type, "task");
          if (command.type !== "task") throw new Error("Expected response task");
          const affinityGrant = await work.issueGrant({
            runnerId: host,
            runId: command.runId,
            commandId: command.id,
            generation: command.generation,
          });
          const receipt = result(command);
          await seal(
            command,
            affinityGrant.token,
            receipt.executionId,
            Buffer.from(
              JSON.stringify({
                event: {
                  type: "session_update",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Response" },
                  },
                },
              }) + "\n",
            ),
          );
          await results.submit({
            runnerId: host,
            runId: command.runId,
            generation: command.generation,
            token: affinityGrant.token,
            result: receipt,
          });
          await affinityTurn;
          assert.equal(await slotsTaken(db, hostIds, now, false), 1);
        }
        await setRunStatus(record.run.id, "ended");
      }
      observe("Response tasks keep the run's runner and a single slot across turns", true, {
        modes: ["answer", "artifact"],
      });
    }
    const dispatched = async () => {
      for (let attempt = 0; attempt < 500; attempt++) {
        for (const hostId of hostIds) if ((await work.commands(hostId)).length) return hostId;
        await delay(2);
      }
      return null;
    };
    const beforeFailoverImports = fetched;
    await git(["-C", source, "reset", "--hard", base]);
    const selectionsBeforeWork = selectionReads;
    let delayedPreparation = false;
    const failover = placedBackend.forItem(failoverItem.id)(
      input(failoverItem, {
        signal: failoverAbort.signal,
        prepareInputFiles: async ({ prompt }) => {
          if (!delayedPreparation) {
            delayedPreparation = true;
            await advance(now + 16_000);
            for (const hostId of hostIds) await work.heartbeat(hostId);
            await memberChecked();
          }
          return { prompt, inputFiles: [] };
        },
      }),
    );
    pendingFailover = failover;
    void failover.catch(() => undefined);
    const firstAttempt = await Promise.race([
      next(hostIds[0]!),
      failover.then(() => {
        throw new Error("Work completed before its assignment");
      }),
    ]);
    if (firstAttempt.type !== "run") throw new Error("Expected first failover work");
    assert.equal(selectionReads - selectionsBeforeWork, 2);
    observe(
      "slow preparation and a benign membership refresh receive fresh runner admission immediately before assignment",
      true,
      { preparationMs: 16000, selections: 2 },
    );
    const firstToken = await work.issueGrant({
      runnerId: hostIds[0]!,
      runId: firstAttempt.runId,
      commandId: firstAttempt.id,
      generation: firstAttempt.generation,
    });
    await work.event({
      runnerId: hostIds[0]!,
      runId: firstAttempt.runId,
      generation: firstAttempt.generation,
      token: firstToken.token,
      sequence: 1,
      event: {
        type: "activity",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Retained work before heartbeat loss" },
        },
      },
    });
    for (
      let index = 0;
      index < 1000 &&
      (!existsSync(`${runDir(root, failoverItem.run.id)}/acp.jsonl`) ||
        ((await runnerWorkOf(firstAttempt.runId))?.consumedSequence ?? 0) < 1);
      index++
    )
      await delay(5);
    await setRunner(hostIds[0]!, { lastSeenAt: now - 60_000 - RUNNER_LEASE_GRACE_MS });
    await leaseUntil(firstAttempt.runId, now - RUNNER_LEASE_GRACE_MS);
    const firstStop = await next(hostIds[0]!, false);
    assert.equal(firstStop.type, "cancel");
    await delay(10);
    assert.equal((await work.commands(hostIds[1]!)).length, 0);
    assert.equal(fetched, beforeFailoverImports);
    for (const envelope of await work.commands(hostIds[0]!)) {
      const command = JSON.parse(
        Buffer.from(envelope.payload, "base64url").toString(),
      ) as RunnerCommand;
      if (command.type === "cancel") {
        await work.acknowledge(hostIds[0]!, command.id);
        await terminated(hostIds[0]!, command);
      }
    }
    const secondAttempt = await next(hostIds[1]!);
    if (secondAttempt.type !== "run") throw new Error("Expected second failover work");
    assert.equal(secondAttempt.generation, firstAttempt.generation + 1);
    assert.match(secondAttempt.prompt, /Recovery note/);
    assert.doesNotMatch(secondAttempt.prompt, /Retained work before heartbeat loss/);
    await assert.rejects(
      results.submit({
        runnerId: hostIds[0]!,
        runId: firstAttempt.runId,
        generation: firstAttempt.generation,
        token: firstToken.token,
        result: { ...result(firstAttempt), candidateSha: head },
      }),
      /fenced|expired|unavailable/i,
    );
    const secondToken = await work.issueGrant({
      runnerId: hostIds[1]!,
      runId: secondAttempt.runId,
      commandId: secondAttempt.id,
      generation: secondAttempt.generation,
    });
    await results.submit({
      runnerId: hostIds[1]!,
      runId: secondAttempt.runId,
      generation: secondAttempt.generation,
      token: secondToken.token,
      result: {
        ...result(secondAttempt),
        stopReason: "error",
        errorMessage: "You've hit your session limit. Retry-After: 120",
      },
    });
    const secondStop = await next(hostIds[1]!, false);
    assert.equal(secondStop.type, "cancel");
    await delay(10);
    assert.equal((await work.commands(hostIds[2]!)).length, 0);
    for (const envelope of await work.commands(hostIds[1]!)) {
      const command = JSON.parse(
        Buffer.from(envelope.payload, "base64url").toString(),
      ) as RunnerCommand;
      if (command.type === "cancel") {
        await work.acknowledge(hostIds[1]!, command.id);
        await terminated(hostIds[1]!, command);
      }
    }
    // Invariant: The exhausted binding cannot delay an eligible account on the third runner.
    const thirdAttempt = await next(hostIds[2]!);
    if (thirdAttempt.type !== "run") throw new Error("Expected third failover work");
    assert.equal(thirdAttempt.generation, secondAttempt.generation + 1);
    const thirdToken = await work.issueGrant({
      runnerId: hostIds[2]!,
      runId: thirdAttempt.runId,
      commandId: thirdAttempt.id,
      generation: thirdAttempt.generation,
    });
    assert.doesNotMatch(thirdAttempt.prompt, /Retained work before heartbeat loss/);
    for (let eventSequence = 1; eventSequence <= 130; eventSequence++)
      await work.event({
        runnerId: hostIds[2]!,
        runId: thirdAttempt.runId,
        generation: thirdAttempt.generation,
        token: thirdToken.token,
        sequence: eventSequence,
        event: {
          type: "activity",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `Final event ${eventSequence}` },
          },
        },
      });
    await results.submit({
      runnerId: hostIds[2]!,
      runId: thirdAttempt.runId,
      generation: thirdAttempt.generation,
      token: thirdToken.token,
      result: { ...result(thirdAttempt), candidateSha: head },
    });
    await setRunner(hostIds[2]!, { lastSeenAt: now - 60_001 - RUNNER_LEASE_GRACE_MS });
    assert.equal((await failover).stopReason, "end_turn");
    assert.match(
      readFileSync(`${runDir(root, failoverItem.run.id)}/acp.jsonl`, "utf8"),
      /Final event 130/,
    );
    assert.deepEqual(placements, [hostIds[0]!, hostIds[1]!, hostIds[2]!]);
    assert.equal(await usagePause(db, failoverItem.run.id), null);
    assert.deepEqual(observedFailures, ["heartbeat_lost", "quota_exhausted"]);
    assert.equal(fetched, beforeFailoverImports + 1);
    assert.equal((await getWorkItem(db, failoverItem.id))?.currentRunId, failoverItem.run.id);
    observe(
      "Heartbeat loss and quota exhaustion move to eligible runners with one candidate import",
      true,
      {
        hostIds,
        generations: [firstAttempt.generation, secondAttempt.generation, thirdAttempt.generation],
        observedFailures,
        imports: fetched - beforeFailoverImports,
        retainedHandoff: true,
        completedCandidateHonoredAfterHeartbeatLoss: true,
      },
    );
    await advance(now + 120_001);
    for (const hostId of hostIds) await work.heartbeat(hostId);
    await memberChecked();
    const probeHost = (
      await placement.candidates({
        itemId: failoverItem.id,
        profile: { agent: "codex", model: "model" },
        role: "implementer",
        purpose: "prepare",
      })
    )[0]!.id;
    const preparing = placedBackend.forItem(failoverItem.id)(
      input(failoverItem, { prepareOnly: true, signal: failoverAbort.signal }),
    );
    pendingFailover = preparing;
    const failoverProbe = await next(probeHost);
    assert.equal(failoverProbe.type, "probe");
    await health.submit(probeHost, {
      ...result(failoverProbe),
      models: [{ id: "model", name: "Model" }],
    });
    await preparing;
    const artifactItem = await item();
    await git(["-C", source, "reset", "--hard", base]);
    const continuationState: { answer: string | null; questionId?: string } = { answer: null };
    let publications = 0;
    const artifactFailover = placedBackend.forItem(artifactItem.id)(
      input(artifactItem, {
        signal: failoverAbort.signal,
        publishArtifact: {
          async publish() {
            publications++;
            return { url: "https://linear.app/artifact/retained" };
          },
        },
        askTeam: {
          async ask(request, context) {
            const sessionId = (await getWorkItem(db, artifactItem.id))!.sessionKey!;
            const question = await db.transaction(function* (q) {
              yield* applyWorkItemEventSteps(q, artifactItem.id, "blocking_question");
              return yield* openQuestionSteps(q, {
                itemId: artifactItem.id,
                runId: artifactItem.run.id,
                sessionId,
                body: request.question,
                now,
              });
            });
            continuationState.questionId = question.id;
            while (continuationState.answer === null)
              await delay(1, undefined, { signal: context.signal });
            const answer = continuationState.answer;
            await db.transaction(function* (q) {
              yield* answerQuestionSteps(q, question.id, { answer, answeredBy: "owner", now });
              yield* applyWorkItemEventSteps(q, artifactItem.id, "answer_received");
            });
            return { answer };
          },
        },
      }),
    );
    pendingFailover = artifactFailover;
    void artifactFailover.catch(() => undefined);
    const artifactCommand = await next(hostIds[0]!);
    if (artifactCommand.type !== "run") throw new Error("Expected artifact failover work");
    const artifactToken = await work.issueGrant({
      runnerId: hostIds[0]!,
      runId: artifactCommand.runId,
      commandId: artifactCommand.id,
      generation: artifactCommand.generation,
    });
    const retainedBytes = Buffer.from("Retained artifact");
    const retainedArtifact = {
      id: randomUUID(),
      path: "reports/retained.txt",
      displayName: "Retained",
      mimeType: "text/plain",
      sizeBytes: retainedBytes.length,
      sha256: createHash("sha256").update(retainedBytes).digest("hex"),
      attachToIssue: true,
    };
    await artifacts.upload({
      runnerId: hostIds[0]!,
      runId: artifactCommand.runId,
      token: artifactToken.token,
      chunk: {
        generation: artifactCommand.generation,
        artifact: retainedArtifact,
        index: 0,
        data: retainedBytes.toString("base64"),
      },
    });
    await work.event({
      runnerId: hostIds[0]!,
      runId: artifactCommand.runId,
      generation: artifactCommand.generation,
      token: artifactToken.token,
      sequence: 1,
      event: { type: "artifact", artifact: retainedArtifact },
    });
    await results.submit({
      runnerId: hostIds[0]!,
      runId: artifactCommand.runId,
      generation: artifactCommand.generation,
      token: artifactToken.token,
      result: {
        ...result(artifactCommand),
        stopReason: "error",
        errorMessage: "You've hit your session limit. Retry-After: 120",
      },
    });
    await setRunner(hostIds[0]!, { lastSeenAt: now - 60_001 - RUNNER_LEASE_GRACE_MS });
    const artifactStop = await next(hostIds[0]!, false);
    assert.equal(artifactStop.type, "cancel");
    for (const envelope of await work.commands(hostIds[0]!)) {
      const command = JSON.parse(
        Buffer.from(envelope.payload, "base64url").toString(),
      ) as RunnerCommand;
      if (command.type === "cancel") {
        await work.acknowledge(hostIds[0]!, command.id);
        await terminated(hostIds[0]!, command);
      }
    }
    for (let index = 0; index < 1000 && !continuationState.questionId; index++) await delay(5);
    assert(continuationState.questionId);
    assert.equal((await getWorkItem(db, artifactItem.id))?.state, "awaiting_input");
    assert.equal((await work.commands(hostIds[2]!)).length, 0);
    assert.equal(publications, 1);
    continuationState.answer = "Keep the existing artifact and continue without republishing it.";
    const continuationHost = (
      await placement.candidates({
        itemId: artifactItem.id,
        profile: { agent: "codex", model: "model" },
        role: "implementer",
        purpose: "work",
        previousRunnerId: hostIds[0]!,
      })
    )[0]!.id;
    const approvedCommand = await next(continuationHost);
    if (approvedCommand.type !== "run") throw new Error("Expected approved continuation");
    assert.match(approvedCommand.prompt, /Keep the existing artifact/);
    const approvedToken = await work.issueGrant({
      runnerId: continuationHost,
      runId: approvedCommand.runId,
      commandId: approvedCommand.id,
      generation: approvedCommand.generation,
    });
    await results.submit({
      runnerId: continuationHost,
      runId: approvedCommand.runId,
      generation: approvedCommand.generation,
      token: approvedToken.token,
      result: { ...result(approvedCommand), candidateSha: head },
    });
    await artifactFailover;
    assert.equal(publications, 1);
    observe(
      "Published artifact failover pauses through a real persisted question before human continuation",
      true,
      {
        questionId: continuationState.questionId,
        publications,
        continuation: continuationState.answer,
        generation: approvedCommand.generation,
      },
    );
    {
      await advance(now + 120_001);
      for (const id of hostIds) await work.heartbeat(id);
      const reviewEvents: string[] = [];
      const independentReview = placedBackend.forItem(artifactItem.id)(
        input(artifactItem, {
          role: "reviewer",
          readOnly: true,
          profile: { agent: "codex", model: "review-model" },
          signal: failoverAbort.signal,
          onEvent(event) {
            if (
              event.type === "session_update" &&
              (event.update.sessionUpdate === "agent_message_chunk" ||
                event.update.sessionUpdate === "agent_thought_chunk") &&
              event.update.content.type === "text"
            )
              reviewEvents.push(event.update.content.text);
          },
        }),
      );
      pendingFailover = independentReview;
      void independentReview.catch(() => undefined);
      const conflicting = await next(continuationHost);
      if (conflicting.type !== "review") throw new Error("Expected independent review command");
      const conflictGrant = await work.issueGrant({
        runnerId: continuationHost,
        runId: conflicting.runId,
        commandId: conflicting.id,
        generation: conflicting.generation,
      });
      await work.event({
        runnerId: continuationHost,
        runId: conflicting.runId,
        generation: conflicting.generation,
        token: conflictGrant.token,
        sequence: 1,
        event: { type: "progress", text: "Conflicting review must remain unpublished" },
      });
      await results.submit({
        runnerId: continuationHost,
        runId: conflicting.runId,
        generation: conflicting.generation,
        token: conflictGrant.token,
        result: {
          ...result(conflicting, "reviewer"),
          reviewText: "Conflicting review must remain unpublished",
        },
      });
      assert.equal((await next(continuationHost, false)).type, "cancel");
      for (const envelope of await work.commands(continuationHost)) {
        const command = JSON.parse(
          Buffer.from(envelope.payload, "base64url").toString(),
        ) as RunnerCommand;
        if (command.type === "cancel") {
          await work.acknowledge(continuationHost, command.id);
          await terminated(continuationHost, command);
        }
      }
      const independentHost = await dispatched();
      assert(independentHost);
      const independent = await next(independentHost);
      if (independent.type !== "review") throw new Error("Expected fresh independent review");
      assert.notEqual(independent.runnerId, conflicting.runnerId);
      assert.equal(independent.generation, conflicting.generation + 1);
      assert.equal(await slotsTaken(db, hostIds, now, true), 1);
      assert.match(independent.prompt, /Recovery note/);
      const independentGrant = await work.issueGrant({
        runnerId: independentHost,
        runId: independent.runId,
        commandId: independent.id,
        generation: independent.generation,
      });
      await results.submit({
        runnerId: independentHost,
        runId: independent.runId,
        generation: independent.generation,
        token: independentGrant.token,
        result: {
          ...result(independent, "reviewer"),
          identity: { ...result(independent, "reviewer").identity, model: "independent-model" },
          reviewText: "Independent approval",
        },
      });
      await independentReview;
      assert(!reviewEvents.some((message) => message.includes("Conflicting review")));
      assert(reviewEvents.includes("Independent approval"));
      assert.equal(
        (
          await db.run((q) =>
            q.all(
              q.orm
                .select({ outcome: q.t.runnerExecutionUsage.outcome })
                .from(q.t.runnerExecutionUsage)
                .where(eq(q.t.runnerExecutionUsage.commandId, conflicting.id)),
            ),
          )
        )[0]!.outcome,
        "model_conflict",
      );
      observe(
        "Unexpected reviewer model reuse joins before fresh independent review without publishing conflicting output",
        true,
        { conflicting: conflicting.id, independent: independent.id, reviewEvents },
      );
    }
    {
      const reviewHosts = new Set<string>();
      const rejectedReviewEvents: string[] = [];
      const repeatedConflict = placedBackend.forItem(artifactItem.id)(
        input(artifactItem, {
          role: "reviewer",
          readOnly: true,
          profile: { agent: "codex" as const, model: "review-model" },
          signal: failoverAbort.signal,
          onEvent(event) {
            if (event.type === "session_update") rejectedReviewEvents.push(JSON.stringify(event));
          },
        }),
      );
      pendingFailover = repeatedConflict;
      const boundedRejection = assert.rejects(
        repeatedConflict,
        (error) =>
          error instanceof RecoveryBudgetExhausted &&
          error.repeated &&
          error.attempts === 2 &&
          error.stops.every(
            (stop) => stop.reason === "The reviewer runner requires a fresh eligible agent.",
          ),
      );
      let previousGeneration = 0;
      for (let retry = 0; retry < 2; retry++) {
        const reviewHost = await dispatched();
        assert(reviewHost);
        reviewHosts.add(reviewHost);
        const conflictingReview = await next(reviewHost);
        assert.equal(conflictingReview.type, "review");
        if (conflictingReview.type !== "review") throw new Error("Expected conflicting review");
        if (previousGeneration) assert.equal(conflictingReview.generation, previousGeneration + 1);
        previousGeneration = conflictingReview.generation;
        assert.equal(await slotsTaken(db, hostIds, now, true), 1);
        const retryGrant = await work.issueGrant({
          runnerId: reviewHost,
          runId: conflictingReview.runId,
          commandId: conflictingReview.id,
          generation: conflictingReview.generation,
        });
        await results.submit({
          runnerId: reviewHost,
          runId: conflictingReview.runId,
          generation: conflictingReview.generation,
          token: retryGrant.token,
          result: {
            ...result(conflictingReview, "reviewer"),
            reviewText: "Conflicting review remains private",
          },
        });
        assert.equal((await next(reviewHost, false)).type, "cancel");
        for (const envelope of await work.commands(reviewHost)) {
          const cancelCommand = JSON.parse(
            Buffer.from(envelope.payload, "base64url").toString(),
          ) as RunnerCommand;
          if (cancelCommand.type === "cancel") await work.acknowledge(reviewHost, cancelCommand.id);
        }
      }
      await boundedRejection;
      assert(
        !rejectedReviewEvents.some((event) => event.includes("Conflicting review remains private")),
      );
      assert.equal(reviewHosts.size, 2);
      observe(
        "Repeated model conflicts on different runners stop recovery without publishing either review",
        true,
        { attempts: 2, runnerIds: [...reviewHosts] },
      );
    }
    {
      const coolDown = async (until: number) => {
        if (!until) now++;
        for (const binding of await listAgentBindings(db, workspace.id))
          if (binding.agent === "codex")
            await recordAccountObservation(db, {
              bindingId: binding.id,
              source: "result",
              sourceId: randomUUID(),
              state: until ? "exhausted" : "ok",
              clears: ["quota"],
              resetsAt: until,
              observedAt: now,
              now,
            });
      };
      for (const hostId of hostIds) await work.heartbeat(hostId);
      const paused = async (runId: string) => {
        for (let attempt = 0; attempt < 500 && !(await usagePause(db, runId)); attempt++)
          await delay(2);
        return await usagePause(db, runId);
      };
      const limited = await item();
      const limitAbort = new AbortController();
      const lines: string[] = [];
      await coolDown(now + 120_000);
      const limitedRun = placedBackend.forItem(limited.id)(
        input(limited, {
          signal: limitAbort.signal,
          checkpoint: false,
          onEvent: (event) => {
            if (event.type === "progress" && !event.text.startsWith("Starting on "))
              lines.push(event.text);
          },
        }),
      );
      let finished = false;
      void limitedRun.then(
        () => (finished = true),
        () => (finished = true),
      );
      const limitedPause = await paused((await getWorkItem(db, limited.id))!.currentRunId!);
      assert.equal(limitedPause?.resumeAt, now + 240_000);
      await delay(20);
      assert.equal(finished, false);
      assert.deepEqual(lines, [
        usageLimitNotice("codex", limitedPause!.resetsAt ?? limitedPause!.resumeAt),
      ]);
      await advance(now + 240_000);
      for (const hostId of hostIds) await work.heartbeat(hostId);
      await memberChecked();
      const placedOn = await dispatched();
      assert(placedOn);
      await next(placedOn);
      assert.equal(await usagePause(db, limitedPause!.runId), null);
      assert.equal(lines.length, 2);
      limitAbort.abort();
      await next(placedOn);
      await limitedRun.catch(() => undefined);
      observe(
        "work that cannot start for a usage limit waits for its reset instead of failing",
        true,
        {
          placedOn,
        },
      );

      const exhausted = await item();
      const exhaustedAbort = new AbortController();
      await coolDown(now + 3_600_000);
      const exhaustedRun = placedBackend.forItem(exhausted.id)(
        input(exhausted, { signal: exhaustedAbort.signal, checkpoint: false }),
      );
      void exhaustedRun.catch(() => undefined);
      const exhaustedRunId = (await getWorkItem(db, exhausted.id))!.currentRunId!;
      assert(await paused(exhaustedRunId));
      for (const hostId of hostIds) while ((await work.commands(hostId)).length) await next(hostId);
      await delay(20);
      for (const hostId of hostIds) assert.equal((await work.commands(hostId)).length, 0);
      assert.equal(await resumeUsagePauseNow(db, exhaustedRunId, now), true);
      const resumedOn = await dispatched();
      assert(resumedOn);
      await next(resumedOn);
      exhaustedAbort.abort();
      await next(resumedOn);
      await exhaustedRun.catch(() => undefined);
      await coolDown(0);
      observe("Resume now ends a usage-limit wait and lifts the agent cooldown", true, {});
      const occupied: string[] = [];
      for (const hostId of hostIds) {
        const busy = await item();
        await busyWork(
          (await getWorkItem(db, busy.id))!.currentRunId!,
          hostId,
          workspace.id,
          `busy-${hostId}`,
        );
        occupied.push(`busy-${hostId}`);
      }
      const queued = await item();
      const fullWait = await placedBackend
        .forItem(queued.id)(input(queued))
        .catch((error: unknown) => error);
      assert(fullWait instanceof RunnerCapacityWait);
      assert(fullWait.runnerIds.length > 0);
      assert(fullWait.runnerIds.every((id) => hostIds.includes(id)));
      await endWork([occupied[0]!]);
      await seed(db, (q) =>
        q.orm
          .update(q.t.run)
          .set({ status: "ended" })
          .where(
            inArray(
              q.t.run.id,
              q.orm
                .select({ id: q.t.runnerWork.runId })
                .from(q.t.runnerWork)
                .where(eq(q.t.runnerWork.commandId, occupied[0]!)),
            ),
          ),
      );
      const waitAbort = new AbortController();
      const waitingRun = placedBackend
        .forItem(queued.id)(input(queued, { signal: waitAbort.signal, checkpoint: false }))
        .catch(() => undefined);
      const placedWhenFree = await dispatched();
      assert.equal(placedWhenFree, hostIds[0]);
      await next(placedWhenFree!);
      waitAbort.abort();
      await next(placedWhenFree!);
      await waitingRun.catch(() => undefined);
      await endWork(occupied);
      observe(
        "a full runner ends placement with a wait naming the busy runners, and places once a slot frees",
        true,
        { placedWhenFree },
      );
      const reportVersion = async (version: string) => {
        for (const hostId of hostIds) await reportRunnerVersion(hostId, version, now);
      };
      const firstDispatch = async () => {
        for (let attempt = 0; attempt < 500; attempt++) {
          for (const hostId of hostIds)
            if ((await work.commands(hostId)).length) return next(hostId);
          await delay(2);
        }
        throw new Error("No dispatched runner command");
      };
      const drain = async () => {
        for (const hostId of hostIds)
          while ((await work.commands(hostId)).length) await next(hostId);
      };
      const sent = async (version: string, checkpointBase = base) => {
        await drain();
        await reportVersion(version);
        for (const hostId of hostIds) await work.heartbeat(hostId);
        const record = await item();
        await saveCheckpoint(db, record.id, {
          phase: "running",
          baseSha: checkpointBase,
          wipCommit: head,
        });
        const stopVersioned = new AbortController();
        const versionedRun = backend.forItem(record.id)(
          input(record, { signal: stopVersioned.signal, checkpoint: false }),
        );
        void versionedRun.catch(() => undefined);
        const command = await firstDispatch();
        stopVersioned.abort();
        await versionedRun.catch(() => undefined);
        await drain();
        return command;
      };
      await git(["-C", source, "reset", "--hard", head]);
      const current = await sent(CURRENT_RUNNER_RELEASE);
      const moved = (
        await git(["-C", source, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "moved main"])
      ).trim();
      await git(["-C", source, "update-ref", "refs/paws/upstream-main", moved]);
      const rebasing = await sent(CURRENT_RUNNER_RELEASE);
      await git(["-C", source, "update-ref", "refs/paws/upstream-main", base]);
      const stale = await sent(CURRENT_RUNNER_RELEASE, head);
      await git(["-C", source, "update-ref", "-d", "refs/paws/upstream-main"]);
      await git(["-C", source, "reset", "--hard", base]);
      if (rebasing.type !== "run" || stale.type !== "run") throw new Error("Expected run commands");
      observe(
        "runners receive the main Paws last fetched past the run's base, never an older one",
        rebasing.repository.mainSha === moved &&
          (stale.repository.mainSha === undefined || stale.repository.mainSha === head),
        {
          rebasing: rebasing.repository.mainSha,
          moved,
          stale: stale.repository.mainSha,
        },
      );
      if (current.type !== "run") throw new Error("Expected run commands");
      assert.equal(current.repository.mainSha, base);
      assert.equal(current.checkpoint, false);
      observe("runners receive the task's main commit and checkpoint opt-out", true, {
        current: current.repository.mainSha,
      });
      await reportVersion(CURRENT_RUNNER_RELEASE);
      const nextRun = async () => {
        for (let attempt = 0; attempt < 500; attempt++) {
          for (const hostId of hostIds)
            while ((await work.commands(hostId)).length) {
              const command = await next(hostId);
              if (command.type === "run") return command;
            }
          await delay(2);
        }
        throw new Error("No dispatched run command");
      };
      await drain();
      for (const hostId of hostIds) await work.heartbeat(hostId);
      const restarted = await item();
      const restartAbort = new AbortController();
      let restartFailure: unknown = null;
      const restartedRun = placedBackend.forItem(restarted.id)(
        input(restarted, { signal: restartAbort.signal, checkpoint: false }),
      );
      void restartedRun.catch((error: unknown) => (restartFailure = error));
      const firstPlacement = await nextRun();
      await leaseUntil(firstPlacement.runId, now - 1 - RUNNER_LEASE_GRACE_MS);
      for (const hostId of hostIds) await work.heartbeat(hostId);
      await delay(50);
      assert.equal(restartFailure, null);
      const secondPlacement = await nextRun();
      assert.equal(secondPlacement.runId, firstPlacement.runId);
      assert.equal(secondPlacement.generation, firstPlacement.generation + 1);
      restartAbort.abort();
      await firstDispatch();
      await restartedRun.catch(() => undefined);
      await drain();
      observe(
        "a runner restart that expires the work's lease places the run again instead of failing",
        true,
        { generations: [firstPlacement.generation, secondPlacement.generation] },
      );
      const offlineAt = now - 120_000;
      for (const hostId of hostIds) await setRunner(hostId, { lastSeenAt: offlineAt });
      const offline = await item();
      const placementLogs: unknown[][] = [];
      const warn = console.warn;
      console.warn = (...args: unknown[]) => {
        placementLogs.push(args);
      };
      let offlineWait: unknown;
      try {
        offlineWait = await placedBackend
          .forItem(offline.id)(input(offline))
          .catch((error: unknown) => error);
      } finally {
        console.warn = warn;
      }
      assert(offlineWait instanceof RunnerCapacityWait);
      assert.deepEqual(offlineWait.runnerIds, []);
      assert.equal(placementLogs.length, 1);
      for (const hostId of hostIds) {
        const [{ name }] = (await db.run((q) =>
          q.all(
            q.orm
              .select({ name: q.t.runner.name })
              .from(q.t.runner)
              .where(eq(q.t.runner.id, hostId)),
          ),
        )) as [{ name: string }];
        assert(offlineWait.message.includes(`${name}: offline`));
        assert(JSON.stringify(placementLogs).includes(`${name}: offline`));
      }
      for (const hostId of hostIds) await work.heartbeat(hostId);
      const offlineAbort = new AbortController();
      const offlineRun = placedBackend.forItem(offline.id)(
        input(offline, { signal: offlineAbort.signal, checkpoint: false }),
      );
      void offlineRun.catch(() => undefined);
      const placedWhenOnline = await dispatched();
      assert.notEqual(placedWhenOnline, null);
      await next(placedWhenOnline!);
      offlineAbort.abort();
      await next(placedWhenOnline!);
      await offlineRun.catch(() => undefined);
      await drain();
      observe("placement waits for a paired runner to come online instead of failing", true, {
        placedWhenOnline,
      });
      const raced = await item();
      const racedAbort = new AbortController();
      let racedFailure: unknown = null;
      const filled: string[] = [];
      const racedRun = backend.forItem(raced.id)(
        input(raced, {
          signal: racedAbort.signal,
          prepareInputFiles: async ({ prompt }) => {
            if (!filled.length)
              for (const hostId of hostIds) {
                const busy = await item();
                await busyWork(
                  (await getWorkItem(db, busy.id))!.currentRunId!,
                  hostId,
                  workspace.id,
                  `raced-${hostId}`,
                );
                filled.push(`raced-${hostId}`);
              }
            return { prompt, inputFiles: [] };
          },
        }),
      );
      await racedRun.catch((error: unknown) => (racedFailure = error));
      assert(racedFailure instanceof RunnerCapacityWait);
      await endWork(filled);
      await finishRuns();
      const retriedRun = backend.forItem(raced.id)(
        input(raced, { signal: racedAbort.signal, checkpoint: false }),
      );
      void retriedRun.catch(() => undefined);
      const placedAfterRace = await dispatched();
      assert.notEqual(placedAfterRace, null);
      await next(placedAfterRace!);
      racedAbort.abort();
      await next(placedAfterRace!);
      await retriedRun.catch(() => undefined);
      await drain();
      observe(
        "a runner that fills up between selection and assignment waits for a slot instead of failing",
        true,
        { placedAfterRace },
      );
    }
  } finally {
    turns.abort();
    failoverAbort.abort();
    await Promise.allSettled([activeTurn, pendingFailover]);
    await close();
  }
}

if (import.meta.main) {
  const root = process.argv[2];
  if (!root) throw new Error("A disposable proof directory is required");
  const files = [
    "src/runner-backend/index.ts",
    "src/runner-backend/helpers.ts",
    "src/runner-backend/failover.ts",
    "src/runner-backend/cancel.ts",
    "src/runner-placement/index.ts",
    "src/runner-placement/placement.ts",
    "src/runner-placement/quota.ts",
    "src/runner-work/control.ts",
    "src/runner-helpers/index.ts",
    "src/db/migrations.ts",
    "test/local/runner-backend.ts",
  ];
  const hashes = Object.fromEntries(
    files.map((file) => [file, createHash("sha256").update(readFileSync(file)).digest("hex")]),
  );
  const observations: unknown[] = [];
  await probeRunnerBackend(root, (name, passed, value) =>
    observations.push({ name, passed, value }),
  );
  for (const file of files)
    assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"), hashes[file], file);
  writeFileSync(join(root, "observations.json"), JSON.stringify(observations, null, 2));
  writeFileSync(join(root, "source-hashes.json"), JSON.stringify(hashes, null, 2));
  console.log(JSON.stringify({ root, passed: observations.length }));
}
