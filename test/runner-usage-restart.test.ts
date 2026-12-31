import { followTurn } from "./followed-turn";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import {
  boundPlacementAccounts,
  boundHeartbeat,
  boundResultSubmissions,
} from "./bound-runner-account";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { PawsShutdown, usageLimitNotice, type RunnerSetupRequired } from "../src/core";
import {
  resumeAccountHealthNow,
  beginImplementRun,
  bindAgentAccount,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  createAgentAccount,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
  resumeUsagePauseNow,
  setWorkspacePayerSteps,
  syncWorkspaceMember,
} from "../src/db";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { createRunnerControl } from "../src/runner-control";
import { describeRunnerFailure } from "../src/runner-failure";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerPlacement } from "../src/runner-placement";
import type { RunnerCommand } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { seedCandidate } from "./helpers";
import { tempStore } from "./pglite";

const GITHUB_URL = "https://github.com/acme/fixture.git";
const LIMIT = "You've hit your session limit. Retry-After: 120";
const gitConfig = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"] as const;
const previousGitConfig = gitConfig.map((key) => process.env[key]);

afterAll(() => {
  gitConfig.forEach((key, index) => {
    const value = previousGitConfig[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
});

test("an uninterrupted usage-limit result with a candidate pauses until a resume", async () => {
  const result = await usageLimitScenario(false);
  expect(result.paused, result.detail).toEqual({ resetsAt: result.limitedAt + 120_000 });
  expect(result.limitedReceipt, result.detail).toMatchObject({ outcome: "quota_exhausted" });
  expect(result.cancelAcknowledged, result.detail).toBe(true);
  expect(result.finished, result.detail).toMatchObject({ stopReason: "end_turn" });
  expect(result.head, result.detail).toBe(result.candidateSha);
}, 60_000);

test("a run ending on Codex's usage-limit text pauses the account until the stated time and is not retried first", async () => {
  const reset = new Date(2030, 10, 11, 6, 35).getTime();
  const result = await usageLimitScenario(
    false,
    "resume",
    `Run failed during agent: ${describeRunnerFailure(
      new Error(
        "Internal error: You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2030 6:35 AM.",
      ),
      [],
      true,
    )}`,
  );
  expect(result.paused, result.detail).toEqual({ resetsAt: reset });
  expect(result.policyAtPause?.cooldownUntil, result.detail).toBe(reset);
  expect(result.limitedReceipt, result.detail).toMatchObject({ outcome: "quota_exhausted" });
  expect(result.attemptsAtPause, result.detail).toBe(1);
  expect(result.pauseNotices, result.detail).toEqual([usageLimitNotice("Claude", reset)]);
  expect(result.finished, result.detail).toMatchObject({ stopReason: "end_turn" });
}, 60_000);

test("a usage-limit pause ends as soon as the agent is ready on a runner again", async () => {
  const result = await usageLimitScenario(false, "cooldown");
  expect(result.paused, result.detail).toEqual({ resetsAt: result.limitedAt + 120_000 });
  expect(result.finished, result.detail).toMatchObject({ stopReason: "end_turn" });
  expect(result.head, result.detail).toBe(result.candidateSha);
}, 20_000);

test("a restart between the usage receipt commit and candidate processing still pauses until a resume", async () => {
  const result = await usageLimitScenario(true);
  expect(result.shutdown, result.detail).toBeInstanceOf(PawsShutdown);
  expect(result.detachedCancels, result.detail).toBe(0);
  expect(result.paused, result.detail).toEqual({ resetsAt: result.limitedAt + 120_000 });
  expect(result.cancelAcknowledged, result.detail).toBe(true);
  expect(result.finished, result.detail).toMatchObject({ stopReason: "end_turn" });
  expect(result.head, result.detail).toBe(result.candidateSha);
  expect(result.limitedReceipt, result.detail).toEqual(result.receiptBeforeRestart);
  expect(result.policyAtPause, result.detail).toEqual(result.policyBeforeRestart);
  expect(result.receipts, result.detail).toBe(2);
}, 60_000);

test("updated agent settings release a quota wait without resuming the exhausted provider", async () => {
  const result = await usageLimitScenario(false, "profiles");
  expect(result.paused, result.detail).toEqual({ resetsAt: result.limitedAt + 120_000 });
  expect(result.agents, result.detail).toEqual(["claude", "codex"]);
  expect(result.finished, result.detail).toMatchObject({ stopReason: "end_turn" });
  expect(result.activePauses, result.detail).toBe(0);
  expect(result.policyAtPause?.cooldownUntil).toBeGreaterThan(result.finishedAt);
}, 60_000);

test("capacity returning between failed placement and pause entry resumes immediately", async () => {
  const result = await usageLimitScenario(false, "before-pause");
  expect(result.recoveredBeforePause, result.detail).toBe(true);
  expect(result.finished, result.detail).toMatchObject({ stopReason: "end_turn" });
  expect(result.activePauses, result.detail).toBe(0);
}, 20_000);

for (const wake of ["foreign-workspace", "foreign-owner"] as const) {
  test(`ready runners from ${wake} do not wake or exhaust another item's quota pause`, async () => {
    const result = await usageLimitScenario(false, wake);
    expect(result.foreignReady, result.detail).toBe(2);
    expect(result.pauseEvents, result.detail).toBe(1);
    expect(result.agents, result.detail).toEqual(["claude", "claude"]);
    expect(result.finished, result.detail).toMatchObject({ stopReason: "end_turn" });
    expect(result.activePauses, result.detail).toBe(0);
  }, 20_000);
}

test("a used-up workspace key holds the work for an admin instead of pausing or retrying it", async () => {
  const failure = usageLimitScenario(
    false,
    "workspace-key",
    "Your credit balance is too low to access the Anthropic API.",
  );
  expect(
    await failure.then(
      () => null,
      (error: unknown) => error,
    ),
  ).toMatchObject({
    name: "RunnerSetupRequired",
    need: { reason: "sign-in-expired", agent: "claude", provider: "anthropic", workspaceKey: true },
  });
}, 60_000);

test("a used-up workspace key moves the work to the member's account once members pay", async () => {
  const failure = usageLimitScenario(
    false,
    "handed-over-key",
    "Your credit balance is too low to access the Anthropic API.",
  );
  const error = await failure.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toMatchObject({ name: "RunnerSetupRequired" });
  expect((error as RunnerSetupRequired).need).toEqual({
    reason: "no-agent-account",
    agent: "claude",
    provider: "anthropic",
  });
}, 60_000);

async function usageLimitScenario(
  restart: boolean,
  wake:
    | "resume"
    | "cooldown"
    | "profiles"
    | "foreign-workspace"
    | "foreign-owner"
    | "before-pause"
    | "workspace-key"
    | "handed-over-key" = "resume",
  limitMessage = LIMIT,
) {
  const switchProfiles = wake === "profiles";
  const workspaceKey = wake === "workspace-key" || wake === "handed-over-key";
  const root = mkdtempSync(join(tmpdir(), "paws-usage-restart-"));
  const source = join(root, "source");
  const origin = join(root, "origin.git");
  const worktree = join(root, "worktree");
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
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "Fixture"]);
  await git(["clone", "--bare", source, origin]);
  writeFileSync(join(source, "result.txt"), "candidate\n");
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "Candidate"]);
  const candidateSha = await git(["-C", source, "rev-parse", "HEAD"]);
  await git(["-C", source, "push", origin, "HEAD:refs/heads/candidate"]);
  await git(["clone", origin, worktree]);
  const seeded = seedCandidate(root, "item", worktree, { owner: "acme", repo: "fixture" });
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`,
    GIT_CONFIG_VALUE_0: GITHUB_URL,
  });

  const { db, close } = await tempStore();
  type Rows = Record<string, unknown>[];
  const rows = async (query: SQL) => {
    const result = (await db.orm.execute(query)) as Rows | { rows: Rows };
    return Array.isArray(result) ? result : result.rows;
  };
  const exec = rows;
  const count = async (query: SQL) => Number((await rows(query))[0]!.count);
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
  await exec(sql`INSERT INTO workspace_repository VALUES(${workspace.id},'acme/fixture','team')`);
  const control = createRunnerControl({
    store: db,
    disconnect() {},
  });
  const enrollment = {
    name: "fixture",
  };
  const { runnerId } = await control.enroll({
    ...enrollment,
    token: (
      await control.createEnrollment(
        { workspaceId: workspace.id, userId, role: "admin", authenticatedAt: now, teamIds: [] },
        enrollment,
      )
    ).token,
  });
  await exec(sql`UPDATE runner SET status='active' WHERE id=${runnerId}`);
  await exec(sql`INSERT INTO runner_agent_policy(runner_id,agent) VALUES(${runnerId},'claude')`);
  if (switchProfiles)
    await exec(sql`INSERT INTO runner_agent_policy(runner_id,agent) VALUES(${runnerId},'codex')`);
  const foreignRunnerIds: string[] = [];
  let foreignAccount: (id: string) => Promise<void> = async () => {};
  if (wake === "foreign-workspace" || wake === "foreign-owner") {
    const otherUser = await putWorkspaceUser(db, {
      id: workspaceId(),
      linearUserId: "other",
      name: "Other",
      email: "other@example.invalid",
    });
    const otherWorkspace =
      wake === "foreign-workspace"
        ? await consumeWorkspaceBootstrap(db, {
            id: workspaceId(),
            organizationId: "other-org",
            name: "Other",
            userId: otherUser,
            tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "other-org", now)),
            now,
          })
        : workspace;
    await syncWorkspaceMember(db, {
      workspaceId: otherWorkspace.id,
      userId: otherUser,
      role: "member",
      active: true,
      teamIds: ["team"],
      now,
    });
    for (let index = 0; index < 2; index++) {
      const id = `foreign-${index}`;
      foreignRunnerIds.push(id);
      await exec(
        sql`INSERT INTO runner(id,workspace_id,owner_user_id,name,status,created_at,last_seen_at) VALUES(${id},${otherWorkspace.id},${otherUser},${id},'active',${now},${now})`,
      );
      await exec(sql`INSERT INTO runner_agent_policy(runner_id,agent) VALUES(${id},'claude')`);
    }
    foreignAccount = async (id) => {
      const common = { workspaceId: otherWorkspace.id, now: Date.now() };
      const account = await createAgentAccount(db, {
        ...common,
        ownerUserId: otherUser,
        agent: "claude",
      });
      await bindAgentAccount(db, {
        ...common,
        userId: otherUser,
        accountId: account.id,
        runnerId: id,
      });
    };
  }
  const item = await insertQueuedItem(db, { id: "item", now, sessionKey: "session" });
  const { run } = await beginImplementRun(db, item.id, now);
  await recordLinearInstallation(db, {
    organizationId: "org",
    oauthClientId: "app",
    appUserId: "app-user",
    sessionId: "session",
    teamId: "team",
    observedAtMs: now,
  });
  await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "owner" });
  await bindWorkItemRepository(db, item.id, {
    owner: "acme",
    repo: "fixture",
    remoteUrl: GITHUB_URL,
  });
  await exec(sql`UPDATE work_item SET owner_user_id=${userId} WHERE id=${item.id}`);
  mkdirSync(join(root, "runs"), { recursive: true });

  const shutdown = new AbortController();
  let limitedAt = 0;
  let limitedCommand = "";
  let recoveredBeforePause = false;
  let limitedPlacementReads = 0;
  await boundPlacementAccounts(db);
  if (workspaceKey) {
    await db.transaction((q) =>
      setWorkspacePayerSteps(q, {
        workspaceId: workspace.id,
        userId,
        payer: wake === "workspace-key" ? "workspace" : "member",
        now,
      }),
    );
    await exec(
      sql`UPDATE agent_account SET owner_user_id=NULL, auth='api_key', sign_in_method='anthropic'`,
    );
    await exec(sql`UPDATE work_item SET paid_by='workspace' WHERE id=${item.id}`);
  }
  for (const id of foreignRunnerIds)
    await exec(sql`UPDATE runner SET isolation='none' WHERE id=${id}`);
  async function open() {
    const work = createRunnerWork({
      store: db,
      eventKey: Buffer.alloc(32, 7),
    });
    boundHeartbeat(db, work);
    const results = createRunnerResults({ store: db, work });
    const health = createRunnerHealth({ store: db, work });
    boundResultSubmissions(db, results, health);
    const placement = createRunnerPlacement({ store: db });
    const backend = createRemoteAgentRunner({
      store: db,
      instanceId: await runnerFixtureInstance(db),
      work,
      results,
      health,
      pollIntervalMs: 5,
      placement: {
        ...placement,
        async candidates(input) {
          if (limitedAt) limitedPlacementReads++;
          if (wake === "before-pause" && limitedPlacementReads === 2 && !recoveredBeforePause) {
            await resumeAccountHealthNow(db, "claude", runnerId, Date.now());
            recoveredBeforePause = true;
          }
          return placement.candidates(input);
        },
        *finishedSteps(q, input) {
          const disposition = yield* placement.finishedSteps(q, input);
          if (input.commandId === limitedCommand && !limitedAt) {
            limitedAt = input.finishedAt;
            if (restart) shutdown.abort(new PawsShutdown());
          }
          return disposition;
        },
      },
      async fetchCandidate(candidate) {
        candidate.signal.throwIfAborted();
        await git(["-C", candidate.mirror, "fetch", origin, candidate.candidateSha]);
        await git(["-C", candidate.mirror, "update-ref", candidate.ref, candidate.candidateSha]);
      },
      async checkpointBot() {
        return {
          login: "paws[bot]",
          name: "Paws",
          email: "1+paws[bot]@users.noreply.github.com",
        };
      },
    });
    return { work, results, backend };
  }
  let services = await open();

  const receipt = async (commandId: string): Promise<Record<string, unknown> | null> =>
    (await db.run((q) =>
      q.one(
        q.orm
          .select()
          .from(q.t.runnerExecutionUsage)
          .where(eq(q.t.runnerExecutionUsage.commandId, commandId)),
      ),
    )) ?? null;
  const policy = async (): Promise<Record<string, unknown> | null> =>
    (await db.run((q) =>
      q.one(
        q.orm
          .select({ cooldownUntil: q.t.agentAccountHealth.resetsAt })
          .from(q.t.agentAccountHealth)
          .where(
            and(
              eq(q.t.agentAccountHealth.runnerId, runnerId),
              eq(q.t.agentAccountHealth.agent, "claude"),
              eq(q.t.agentAccountHealth.kind, "quota"),
            ),
          ),
      ),
    )) ?? null;
  const sim = {
    stopped: false,
    paused: false,
    pause: null as { resetsAt: number } | null,
    policyAtPause: null as Record<string, unknown> | null,
  };
  let selectedAgent: "claude" | "codex" = "claude";
  const agents: string[] = [];
  let pauseEvents = 0;
  let attemptsAtPause = 0;
  const pauseNotices: string[] = [];
  let pauseObservedAt = 0;
  let foreignReady = 0;
  const handled = new Set<string>();
  const runner = (async () => {
    while (!sim.stopped) {
      if (!sim.paused) {
        const { work, results } = services;
        await work.heartbeat(runnerId);
        const pause = await db.run((q) =>
          q.one(
            q.orm
              .select({ runId: q.t.usagePause.runId, resetsAt: q.t.usagePause.resetsAt })
              .from(q.t.usagePause),
          ),
        );
        if (pause && !sim.pause) {
          sim.pause = { resetsAt: pause.resetsAt! };
          attemptsAtPause = agents.length;
          sim.policyAtPause = await policy();
          pauseObservedAt = Date.now();
          if (switchProfiles) selectedAgent = "codex";
          else if (wake === "resume") await resumeUsagePauseNow(db, pause.runId, Date.now());
          else if (wake === "cooldown")
            await resumeAccountHealthNow(db, "claude", runnerId, Date.now());
        }
        if (foreignRunnerIds.length && pauseObservedAt) {
          const elapsed = Date.now() - pauseObservedAt;
          if (foreignReady < 2 && elapsed >= 150 + foreignReady * 300) {
            await foreignAccount(foreignRunnerIds[foreignReady]!);
            foreignReady++;
          }
          if (elapsed >= 900) await resumeAccountHealthNow(db, "claude", runnerId, Date.now());
        }
        for (const envelope of await work.commands(runnerId)) {
          const command = envelope.payload as RunnerCommand;
          if (handled.has(command.id)) continue;
          handled.add(command.id);
          await work.acknowledge(runnerId, command.id);
          if (command.type !== "run") continue;
          agents.push(command.profile.agent);
          const limited = !limitedCommand;
          if (limited) limitedCommand = command.id;
          const grant = await work.issueGrant({
            runnerId,
            runId: command.runId,
            commandId: command.id,
            generation: command.generation,
          });
          await results.submit({
            runnerId,
            runId: command.runId,
            generation: command.generation,
            token: grant.token,
            result: {
              executionId: workspaceId(),
              commandId: command.id,
              role: "implementer",
              stopReason: limited ? "error" : "end_turn",
              timedOut: false,
              cancelled: false,
              authRequired: false,
              agentExited: true,
              candidateSha,
              identity: { session: `session-${command.id}`, model: "fixture", provider: "fixture" },
              ...(limited ? { errorMessage: limitMessage } : {}),
            },
          });
        }
      }
      await Bun.sleep(5);
    }
  })();

  const options = (signal: AbortSignal) => ({
    role: "implementer" as const,
    itemId: item.id,
    runId: run.id,
    prompt: "Write output",
    worktreePath: worktree,
    pawsRoot: root,
    profile: {
      agent: "claude" as const,
      model: null,
      ...(workspaceKey ? { provider: "anthropic" } : {}),
    },
    resolveProfile: async () => ({ agent: selectedAgent, model: null }),
    onEvent: (event: { type: string; text?: string }) => {
      if (event.type === "progress" && event.text?.startsWith("Waiting for ")) {
        pauseEvents++;
        pauseNotices.push(event.text);
      }
    },
    networkGit: (args: string[]) => git(args.map((arg) => (arg === GITHUB_URL ? origin : arg))),
    signal,
  });
  let shutdownError: unknown;
  let receiptBeforeRestart: Record<string, unknown> | null = null;
  let policyBeforeRestart: Record<string, unknown> | null = null;
  let detachedCancels: number | null = null;
  try {
    let finished;
    if (restart) {
      shutdownError = await followTurn(
        services.backend,
        item.id,
      )(options(shutdown.signal)).then(
        () => null,
        (error: unknown) => error,
      );
      sim.paused = true;
      receiptBeforeRestart = await receipt(limitedCommand);
      policyBeforeRestart = await policy();
      detachedCancels = await count(
        sql`SELECT count(*) AS count FROM runner_command WHERE kind='cancel'`,
      );
      services = await open();
      sim.paused = false;
    }
    finished = await followTurn(services.backend, item.id)(options(new AbortController().signal));
    const [cancel] = await rows(
      sql`SELECT acknowledged_at AS acknowledged FROM runner_command WHERE kind='cancel' AND generation=(SELECT generation FROM runner_command WHERE id=${limitedCommand})`,
    );
    return {
      candidateSha,
      pauseEvents,
      attemptsAtPause,
      pauseNotices,
      foreignReady,
      recoveredBeforePause,
      agents,
      finishedAt: Date.now(),
      activePauses: await count(sql`SELECT count(*) AS count FROM usage_pause`),
      limitedAt,
      shutdown: shutdownError,
      detachedCancels,
      receiptBeforeRestart,
      policyBeforeRestart,
      limitedReceipt: await receipt(limitedCommand),
      policyAtPause: sim.policyAtPause,
      receipts: await count(sql`SELECT count(*) AS count FROM runner_execution_usage`),
      paused: sim.pause,
      cancelAcknowledged: cancel?.acknowledged !== null && cancel?.acknowledged !== undefined,
      finished,
      head: seeded.head(),
      detail: JSON.stringify({
        receipts: await rows(
          sql`SELECT command_id,outcome,ended_at,resets_at FROM runner_execution_usage`,
        ),
        commands: await rows(sql`SELECT kind,generation,acknowledged_at FROM runner_command`),
        shutdown: String(shutdownError),
      }),
    };
  } finally {
    sim.stopped = true;
    await runner;
    await close();
    rmSync(root, { recursive: true, force: true });
  }
}
