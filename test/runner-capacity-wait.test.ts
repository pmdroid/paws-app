import { runnerFixtureInstance } from "./runner-instance-fixture";
import { boundResultSubmissions } from "./bound-runner-account";
import { writeFixturePolicy } from "./helpers";
import { boundHeartbeat } from "./bound-runner-account";
import { boundPlacementAccounts } from "./bound-runner-account";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  bindLinearSessionTask,
  consumeWorkspaceBootstrap,
  getWorkItem,
  insertQueuedItem,
  insertRun,
  beginImplementRun,
  listJobs,
  listWorkItems,
  putWorkspaceUser,
  saveSchedulerAdmission,
  recordLinearInstallation,
  type Job,
  type Q,
} from "../src/db";
import { syncItemDependencies } from "../src/intake";
import { createFakeLinearIssueLifecycle, createFakeTracker } from "../src/linear";
import { attachOrchestrator } from "../src/loop";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import { createRunnerPlacement } from "../src/runner-placement";
import type { RunnerCommand } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const GITHUB_URL = "https://github.com/acme/fixture.git";
const gitConfig = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"] as const;
const previousGitConfig = gitConfig.map((key) => process.env[key]);

afterAll(() => {
  gitConfig.forEach((key, index) => {
    const value = previousGitConfig[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
});

async function capacity(mixed: boolean) {
  const root = mkdtempSync(join(tmpdir(), "paws-capacity-wait-"));
  const source = join(root, "source");
  const origin = join(root, "origin.git");
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  async function git(args: string[]) {
    const child = Bun.spawn(["/usr/bin/git", ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(err);
    return out.trim();
  }
  await git(["init", "-b", "main", source]);
  writeFileSync(join(source, "README.md"), "Fixture\n");
  writeFixturePolicy(source);
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "Fixture"]);
  await git(["clone", "--bare", source, origin]);
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`,
    GIT_CONFIG_VALUE_0: GITHUB_URL,
  });

  const { db, close } = await tempStore();
  const now = Date.now();
  const clock = new FakeClock(now);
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
  await db.run((q) =>
    q.exec(
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: workspace.id, repository: "acme/fixture", teamId: "team" }),
    ),
  );
  const runnerRow = (q: Q, id: string, values: Partial<typeof q.t.runner.$inferInsert>) =>
    q.exec(q.orm.update(q.t.runner).set(values).where(eq(q.t.runner.id, id)));
  const issuer = join(root, "issuer");
  const control = createRunnerControl({
    store: db,
    authority: await initializeRunnerAuthority(issuer),
    disconnect() {},
  });
  const owner = {
    workspaceId: workspace.id,
    userId,
    role: "admin" as const,
    authenticatedAt: now,
    teamIds: [],
  };
  const pair = async (name: string) => {
    const enrollment = {
      name,
      csr: (await createRunnerKey(join(root, name))).csr,
    };
    const { runnerId } = await control.enroll({
      ...enrollment,
      token: (await control.createEnrollment(owner, enrollment)).token,
    });
    await db.run(function* (q) {
      yield* runnerRow(q, runnerId, { status: "active" });
      yield* q.exec(q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId, agent: "claude" }));
    });
    return runnerId;
  };
  const busyRunner = await pair("busy");
  const freeRunner = await pair("free");
  const other = await insertQueuedItem(db, { id: "other", now });
  const otherRun = await insertRun(db, { itemId: other.id, now, status: "active" });
  await db.run((q) =>
    q.exec(
      q.orm.insert(q.t.runnerWork).values({
        runId: otherRun.id,
        runnerId: busyRunner,
        workspaceId: workspace.id,
        generation: 1,
        runnerFence: 0,
        commandId: "other",
        leaseUntil: now + 60 * 60_000,
      }),
    ),
  );

  let workNow = Date.now;
  await boundPlacementAccounts(db);
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => workNow(),
  });
  boundHeartbeat(db, work);
  workNow = () => now - 120_000;
  await work.enqueue({
    id: "cancel-other",
    type: "cancel",
    runId: otherRun.id,
    generation: 1,
    runnerId: busyRunner,
    workspaceId: workspace.id,
    issuedAt: now - 120_000,
    expiresAt: now - 60_000,
  });
  await work.acknowledge(busyRunner, "cancel-other");
  workNow = Date.now;
  await work.heartbeat(busyRunner, 1, {}, undefined, undefined, undefined, undefined, [
    { runId: otherRun.id, generation: 1 },
  ]);
  await work.heartbeat(freeRunner, 1);
  const results = createRunnerResults({ store: db, work });
  const health = createRunnerHealth({ store: db, work });
  boundResultSubmissions(db, results, health);
  const identifiers = ["ENG-1", "ENG-2", "ENG-3", "ENG-4", "ENG-5"];
  const waiting = new Set(identifiers.slice(0, 4));
  const placement = createRunnerPlacement({ store: db });
  const backend = createRemoteAgentRunner({
    store: db,
    instanceId: await runnerFixtureInstance(db, clock.now()),
    now: () => clock.now(),
    work,
    results,
    health,
    pollIntervalMs: 5,
    placement: {
      ...placement,
      async candidates(request) {
        const want = waiting.has(
          (await getWorkItem(db, request.itemId ?? ""))?.linearIdentifier ?? "",
        )
          ? busyRunner
          : freeRunner;
        if (mixed && want === busyRunner) {
          request.onRejected?.({
            runnerId: busyRunner,
            code: "account_concurrency_limit",
            detail: "account at its concurrency limit",
          });
          request.onRejected?.({
            runnerId: freeRunner,
            code: "quota_cooldown",
            detail: "agent account quota cooldown",
            until: now + 3_600_000,
          });
          return [];
        }
        return (await placement.candidates(request)).filter((runner) => runner.id === want);
      },
    },
    async fetchCandidate() {
      throw new Error("This fixture does not return a candidate");
    },
    async checkpointBot() {
      return { appId: "1", login: "paws[bot]", id: 1 };
    },
  });

  const tracker = createFakeTracker(
    identifiers.map((identifier, index) => ({
      linearIssueId: `issue-${index}`,
      identifier,
      title: `Task ${identifier}`,
      description: null,
      subIssues: [],
    })),
  );
  const jobs = new JobLoop(db, clock, { concurrency: 4, pollMs: 5 });
  const outbox = new OutboxDispatcher(db, clock);
  const orchestrator = attachOrchestrator({
    store: db,
    jobs,
    outbox,
    clock,
    pawsRoot: root,
    home: root,
    tracker,
    repositories: [{ owner: "acme", repo: "fixture", remoteUrl: GITHUB_URL }],
    scheduling: async () => ({}),
    launch() {
      return { command: "/forbidden-local-agent", args: [] };
    },
    remoteExecution: {
      agentForSession() {
        throw new Error("This fixture does not request a routing helper");
      },
      agentForItem(itemId) {
        return (options) => backend.forItem(itemId)({ ...options, networkGit: git });
      },
    },
  });

  const started = new Set<string>();
  const fifthStarted = Promise.withResolvers<void>();
  const sim = { stopped: false };
  const handled = new Set<string>();
  const runner = (async () => {
    while (!sim.stopped) {
      await db.run((q) => runnerRow(q, busyRunner, { lastSeenAt: Date.now() }));
      await work.heartbeat(freeRunner, 1);
      for (const envelope of await work.commands(freeRunner)) {
        const command = JSON.parse(
          Buffer.from(envelope.payload, "base64url").toString(),
        ) as RunnerCommand;
        if (handled.has(command.id)) continue;
        handled.add(command.id);
        await work.acknowledge(freeRunner, command.id);
        if (command.type === "login_check")
          await health.submit(freeRunner, {
            ...receipt(command),
            login: { agent: command.agent, authenticated: true, method: "subscription" },
          });
        if (command.type === "probe")
          await health.submit(freeRunner, {
            ...receipt(command),
            models: [{ id: "fixture-implement-model", name: "Fixture" }],
          });
        if (command.type === "run") {
          const identifier = (await listWorkItems(db)).find(
            (item) => item.currentRunId === command.runId,
          )!.key;
          started.add(identifier);
          if (identifier === "ENG-5") fifthStarted.resolve();
        }
      }
      await Bun.sleep(5);
    }
  })();

  const controller = new AbortController();
  let loop: Promise<void> | undefined;
  try {
    for (const [index] of identifiers.entries()) {
      await orchestrator.onLinearEvent({
        dedupeKey: `created:${index}`,
        deliveryId: null,
        source: "webhook",
        action: "created",
        sessionId: `session-${index}`,
        issueId: `issue-${index}`,
        activityId: null,
        actorId: null,
        body: null,
        signal: null,
        updatedAtMs: Date.now(),
        payload: "{}",
      });
      const item = (await listWorkItems(db)).find((row) => row.sessionKey === `session-${index}`)!;
      await recordLinearInstallation(db, {
        organizationId: "org",
        oauthClientId: "app",
        appUserId: "app-user",
        sessionId: `session-${index}`,
        teamId: "team",
        observedAtMs: now,
      });
      await bindLinearSessionTask(db, `session-${index}`, item.delegationId, {
        actorId: "owner",
      });
      await db.run((q) =>
        q.exec(
          q.orm
            .update(q.t.workItem)
            .set({ ownerUserId: userId })
            .where(eq(q.t.workItem.id, item.id)),
        ),
      );
      await syncItemDependencies(db, {
        itemId: item.id,
        workspaceId: workspace.id,
        expectedGeneration: 0,
        tracker,
        lifecycle: createFakeLinearIssueLifecycle({
          id: `issue-${index}`,
          teamId: "team",
          assigneeId: "owner",
          delegateId: "app-user",
          stateType: "started",
          projectId: "project",
        }),
      });
    }
    if (mixed) {
      const item = (await listWorkItems(db)).find((row) => row.linearIdentifier === "ENG-1")!;
      await beginImplementRun(db, item.id, now);
      return await expect(
        backend.forItem(item.id)({
          profile: { agent: "claude", model: null },
          role: "implementer",
          itemId: item.id,
          runId: "probe",
          worktreePath: root,
          pawsRoot: root,
          prepareOnly: true,
          prompt: "Prepare the agent",
        }),
      ).rejects.toMatchObject({
        name: "RunnerCapacityWait",
        runnerIds: [busyRunner],
        holdMs: 3_600_000,
      });
    }
    for (const job of (await listJobs(db)).filter((row) => row.queue === JOB_KIND.start)) {
      const { itemId } = job.payload as { itemId: string };
      await saveSchedulerAdmission(db, {
        itemId,
        jobId: job.id,
        repositoryKey: "acme/fixture",
        sessionId: `session-${itemId}`,
        now: clock.now(),
      });
    }
    expect(
      await db.run((q) =>
        q.all(q.orm.select({ itemId: q.t.schedulerAdmission.itemId }).from(q.t.schedulerAdmission)),
      ),
    ).toHaveLength(5);
    loop = jobs.run(controller.signal, (ms) => Bun.sleep(ms));
    await fifthStarted.promise;
    const parked = async () =>
      (await listJobs(db)).filter(
        (job) =>
          job.status === "pending" &&
          (job.payload as { capacityWait?: unknown }).capacityWait !== undefined,
      ).length;
    await waitFor(async () => (await parked()) === 4, {
      what: "four jobs parked waiting for runner capacity",
      observe: parked,
    });
    const items = await listWorkItems(db);
    const identifierOf = new Map(items.map((item) => [item.id, item.linearIdentifier]));
    const itemJob = (job: Job) =>
      identifierOf.get((job.payload as { itemId: string }).itemId) ?? "";
    const executions = (await listJobs(db)).filter((job) =>
      [JOB_KIND.start, JOB_KIND.resume].includes(job.queue as typeof JOB_KIND.start),
    );
    const detail = JSON.stringify({
      started: [...started],
      jobs: executions.map((job) => `${itemJob(job)}:${job.queue}:${job.status}`),
      items: items.map((item) => `${item.linearIdentifier}:${item.state}`),
    });
    expect([...started], detail).toEqual(["ENG-5"]);
    expect(
      executions
        .filter((job) => waiting.has(itemJob(job)) && job.status === "running")
        .map(itemJob),
      detail,
    ).toEqual([]);
    expect(
      executions
        .filter(
          (job) =>
            job.status === "pending" &&
            (job.payload as { capacityWait?: unknown }).capacityWait !== undefined,
        )
        .map((job) => [itemJob(job), (job.payload as { capacityWait?: unknown }).capacityWait])
        .sort(),
      detail,
    ).toEqual(
      [...waiting].map((identifier) => [
        identifier,
        {
          since: expect.any(Number),
          attempt: 0,
          runnerIds: [busyRunner],
          online: expect.arrayContaining([busyRunner, freeRunner]),
        },
      ]),
    );
  } finally {
    controller.abort();
    await orchestrator.shutdown().catch(() => undefined);
    sim.stopped = true;
    await runner;
    await loop;
    await close();
    rmSync(root, { recursive: true, force: true });
  }
}
test(
  "four tasks waiting for a busy runner leave the execution workers free for a fifth task on a free runner",
  () => capacity(false),
  60_000,
);
test(
  "mixed account concurrency and timed refusals preserve capacity wakeups and timed retries",
  () => capacity(true),
  60_000,
);

function receipt(command: RunnerCommand) {
  return {
    executionId: workspaceId(),
    commandId: command.id,
    role: "implementer" as const,
    stopReason: "end_turn" as const,
    timedOut: false,
    cancelled: false,
    authRequired: false,
    agentExited: true,
    identity: {
      session: `session-${command.id}`,
      model: "fixture-implement-model",
      provider: "fixture",
    },
  };
}
