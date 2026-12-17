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
import { setJournalSink, systemClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  bindLinearSessionTask,
  consumeWorkspaceBootstrap,
  getWorkItem,
  listWorkItemEventRows,
  listWorkItems,
  putWorkspaceUser,
  recordLinearInstallation,
  type Db,
} from "../src/db";
import { syncItemDependencies } from "../src/intake";
import { createFakeLinearIssueLifecycle, createFakeTracker } from "../src/linear";
import { attachOrchestrator } from "../src/loop";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerPlacement, type RunnerPlacement } from "../src/runner-placement";
import type { RunnerCommand } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork } from "../src/runner-work";
import { dispatch } from "../src/scheduler";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { createFakeRunnerAuthority, fakeRunnerCsr } from "./runner-authority-fixture";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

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

type Fixture = {
  db: Db;
  runnerId: string;
  placement: RunnerPlacement;
};

/**
 * One delegated item, one paired runner that answers probes and records the run commands it gets.
 * `wrap` replaces placement around the real one. Resolves once the runner received a run command
 * or the item failed.
 */
async function runItem(
  wrap: (fixture: Fixture) => RunnerPlacement,
  stopWhen?: (db: Db, itemId: string) => Promise<boolean>,
) {
  const root = mkdtempSync(join(tmpdir(), "paws-placement-race-"));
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
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId: workspace.id, repository: "acme/fixture", teamId: "team" }),
  );
  const control = createRunnerControl({
    store: db,
    authority: createFakeRunnerAuthority(),
    disconnect() {},
  });
  const owner = {
    workspaceId: workspace.id,
    userId,
    role: "admin" as const,
    authenticatedAt: now,
    teamIds: [],
  };
  const enrollment = { name: "goldbox", csr: fakeRunnerCsr("goldbox") };
  const { runnerId } = await control.enroll({
    ...enrollment,
    token: (await control.createEnrollment(owner, enrollment)).token,
  });
  await seed(
    db,
    (q) => q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
    (q) => q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId: runnerId, agent: "claude" }),
  );

  await boundPlacementAccounts(db);
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
  });
  boundHeartbeat(db, work);
  await work.heartbeat(runnerId, 8);
  const results = createRunnerResults({ store: db, work });
  const health = createRunnerHealth({ store: db, work });
  boundResultSubmissions(db, results, health);
  const backend = createRemoteAgentRunner({
    store: db,
    instanceId: await runnerFixtureInstance(db),
    work,
    results,
    health,
    pollIntervalMs: 5,
    placement: wrap({ db, runnerId, placement: createRunnerPlacement({ store: db }) }),
    async fetchCandidate() {
      throw new Error("This fixture does not return a candidate");
    },
    async checkpointBot() {
      return { appId: "1", login: "paws[bot]", id: 1 };
    },
  });
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue-1",
      identifier: "ENG-1",
      title: "Task ENG-1",
      description: null,
      subIssues: [],
    },
  ]);
  const jobs = new JobLoop(db, systemClock, { concurrency: 2, pollMs: 5 });
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachOrchestrator({
    store: db,
    jobs,
    outbox,
    pawsRoot: root,
    home: root,
    tracker,
    repositories: [{ owner: "acme", repo: "fixture", remoteUrl: GITHUB_URL }],
    scheduling: async () => ({}),
    // Waits for a runner are re-placed in milliseconds rather than seconds.
    placementPollMs: 1,
    retryBaseMs: 10,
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

  const runs: string[] = [];
  const sim = { stopped: false };
  const handled = new Set<string>();
  const runner = (async () => {
    while (!sim.stopped) {
      await work.heartbeat(runnerId, 8);
      for (const envelope of await work.commands(runnerId)) {
        const command = JSON.parse(
          Buffer.from(envelope.payload, "base64url").toString(),
        ) as RunnerCommand;
        if (handled.has(command.id)) continue;
        handled.add(command.id);
        await work.acknowledge(runnerId, command.id);
        if (command.type === "login_check")
          await health.submit(runnerId, {
            ...receipt(command),
            login: { agent: command.agent, authenticated: true, method: "subscription" },
          });
        if (command.type === "probe")
          await health.submit(runnerId, {
            ...receipt(command),
            models: [{ id: "fixture-implement-model", name: "Fixture" }],
          });
        if (command.type === "run") runs.push(command.runnerId);
      }
      await Bun.sleep(5);
    }
  })();

  const controller = new AbortController();
  let loop: Promise<void> | undefined;
  try {
    await orchestrator.onLinearEvent({
      dedupeKey: "created:1",
      deliveryId: null,
      source: "webhook",
      action: "created",
      sessionId: "session-1",
      issueId: "issue-1",
      activityId: null,
      actorId: null,
      body: null,
      signal: null,
      updatedAtMs: Date.now(),
      payload: "{}",
    });
    const item = (await listWorkItems(db)).find((row) => row.sessionKey === "session-1")!;
    await recordLinearInstallation(db, {
      organizationId: "org",
      oauthClientId: "app",
      appUserId: "app-user",
      sessionId: "session-1",
      teamId: "team",
      observedAtMs: now,
    });
    await bindLinearSessionTask(db, "session-1", item.delegationId, { actorId: "owner" });
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ ownerUserId: userId }).where(eq(q.t.workItem.id, item.id)),
    );
    await syncItemDependencies(db, {
      itemId: item.id,
      workspaceId: workspace.id,
      expectedGeneration: 0,
      tracker,
      lifecycle: createFakeLinearIssueLifecycle({
        id: "issue-1",
        teamId: "team",
        assigneeId: "owner",
        delegateId: "app-user",
        stateType: "started",
        projectId: "project",
      }),
    });
    await dispatch(db, { now: Date.now() });
    loop = jobs.run(controller.signal, (ms) => Bun.sleep(ms));
    const deadline = Date.now() + 20_000;
    while (
      Date.now() < deadline &&
      !runs.length &&
      (await getWorkItem(db, item.id))?.state !== "failed"
    ) {
      if (await stopWhen?.(db, item.id)) break;
      await Bun.sleep(10);
    }
    return {
      runnerId,
      runs: [...runs],
      state: (await getWorkItem(db, item.id))?.state,
      events: (await listWorkItemEventRows(db, item.id)).map((row) => row.event),
    };
  } finally {
    controller.abort();
    sim.stopped = true;
    await runner;
    await orchestrator.shutdown().catch(() => undefined);
    await loop;
    await close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("a runner that restarts between selection and assignment gets the item again instead of failing it", async () => {
  let restarts = 0;
  const outcome = await runItem(({ db, runnerId, placement }) => ({
    ...placement,
    async candidates(request) {
      const chosen = await placement.candidates(request);
      // The second work placement is the admission check just before assignment. The runner
      // restarts right after it and reports its agent again, so the admission no longer holds.
      if (request.purpose === "work" && chosen.length && ++restarts === 2)
        await seed(db, (q) =>
          q.orm
            .update(q.t.runnerAgentPolicy)
            .set({ resolvedModel: "after-restart" })
            .where(eq(q.t.runnerAgentPolicy.runnerId, runnerId)),
        );
      return chosen;
    },
  }));
  const detail = JSON.stringify(outcome);
  expect(restarts, detail).toBeGreaterThan(2);
  expect(outcome.runs, detail).toEqual([outcome.runnerId]);
  expect(outcome.state, detail).toBe("running");
  expect(outcome.events, detail).not.toContain("run_failed");
}, 60_000);

test("a real assignment error retries the start instead of failing the item", async () => {
  const outcome = await runItem(
    ({ placement }) => ({
      ...placement,
      *startedSteps(q, input) {
        if (input.purpose === "work") throw new Error("Runner usage receipt could not be written");
        yield* placement.startedSteps(q, input);
      },
    }),
    async (db, itemId) =>
      (await listWorkItemEventRows(db, itemId)).filter((row) => row.event === "deferred").length >=
      2,
  );
  const detail = JSON.stringify(outcome);
  expect(outcome.runs, detail).toEqual([]);
  expect(outcome.events, detail).toContain("deferred");
  expect(outcome.events, detail).not.toContain("run_failed");
}, 60_000);

test("a dispatched item journals each control-plane start phase once with its duration", async () => {
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  try {
    const outcome = await runItem(({ placement }) => placement);
    expect(outcome.runs).toEqual([outcome.runnerId]);
    const phases = lines
      .filter((line) => line.startsWith("start "))
      .map((line) => /^start item=\S+ run=\S+ phase=(\S+) durationMs=\d+$/.exec(line)?.[1]);
    expect(phases).toEqual(["placement", "start_commit", "prompt", "issue"]);
  } finally {
    restore();
  }
}, 60_000);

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
