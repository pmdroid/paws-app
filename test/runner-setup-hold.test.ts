import { boundHeartbeat, boundResultSubmissions } from "./bound-runner-account";
import { writeFixturePolicy } from "./helpers";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import { CURRENT_RUNNER_RELEASE } from "./pglite-fixtures";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { sql, type SQL } from "drizzle-orm";
import { JOB_KIND, systemClock, type LinearCommand } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyLinearCommand,
  bindLinearSessionTask,
  consumeWorkspaceBootstrap,
  getRunnerSetupHold,
  getWorkItem,
  insertQueuedItem,
  insertRun,
  listJobs,
  listOutbox,
  listWorkItems,
  putWorkspaceUser,
  recordLinearInstallation,
  bindAgentAccount,
  createAgentAccount,
  listAgentBindings,
  setAgentAccountEnabled,
  syncWorkspaceMember,
  writeAgentAuthSteps,
  writeAgentCredentialCiphertextSteps,
  type Db,
} from "../src/db";
import { syncItemDependencies } from "../src/intake";
import { createFakeLinearIssueLifecycle, createFakeTracker } from "../src/linear";
import { attachOrchestrator, stopUndelegatedIssue } from "../src/loop";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import { createRunnerPlacement, itemOwnerEligibleRunnerSteps } from "../src/runner-placement";
import type { RunnerCommand } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork } from "../src/runner-work";
import { dispatch } from "../src/scheduler";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { seedCredential } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const GITHUB_URL = "https://github.com/acme/fixture.git";
const RUNNERS_URL = "https://paws.example/dashboard/runners";
const DAY_MS = 24 * 60 * 60_000;
const gitConfig = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"] as const;
const previousGitConfig = gitConfig.map((key) => process.env[key]);

afterAll(() => {
  gitConfig.forEach((key, index) => {
    const value = previousGitConfig[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
});

type Rows = Record<string, unknown>[];
const rows = async (db: Db, query: SQL): Promise<Rows> => {
  const result = (await db.orm.execute(query)) as Rows | { rows: Rows };
  return Array.isArray(result) ? result : result.rows;
};

type DelegatorRunner = "none" | "unsigned" | "busy" | "offline" | "reviewer-signed-out" | "expired";

/**
 * A workspace where the owner's runner is online and free, and a member delegates ENG-1. The
 * member has no runner, a runner whose agent is not signed in, or a signed-in runner that is busy.
 */
async function delegate(delegatorRunner: DelegatorRunner) {
  const root = mkdtempSync(join(tmpdir(), "paws-runner-setup-"));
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
  const exec = (query: SQL) => rows(db, query);
  const now = Date.now();
  const ownerId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "Fixture",
    userId: ownerId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  const memberId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "member",
    name: "Member",
    email: "member@example.invalid",
  });
  await syncWorkspaceMember(db, {
    workspaceId: workspace.id,
    userId: memberId,
    role: "member",
    active: true,
    teamIds: ["team"],
    now,
  });
  await exec(sql`INSERT INTO workspace_repository VALUES(${workspace.id},'acme/fixture','team')`);
  const issuer = join(root, "issuer");
  const control = createRunnerControl({
    store: db,
    authority: await initializeRunnerAuthority(issuer),
    disconnect() {},
  });
  const pair = async (name: string, userId: string, ready: number) => {
    const enrollment = {
      name,
      csr: (await createRunnerKey(join(root, name))).csr,
    };
    const { runnerId } = await control.enroll({
      ...enrollment,
      token: (
        await control.createEnrollment(
          {
            workspaceId: workspace.id,
            userId: ownerId,
            role: "admin",
            authenticatedAt: now,
            teamIds: [],
          },
          enrollment,
        )
      ).token,
    });
    await exec(sql`UPDATE runner SET status='active' WHERE id=${runnerId}`);
    await exec(sql`UPDATE runner SET owner_user_id=${userId} WHERE id=${runnerId}`);
    await exec(sql`INSERT INTO runner_agent_policy(runner_id,agent) VALUES(${runnerId},'claude')`);
    if (ready || ["unsigned", "offline"].includes(delegatorRunner)) {
      const common = { workspaceId: workspace.id, now };
      const { id } = await createAgentAccount(db, {
        ownerUserId: userId,
        ...common,
        agent: "claude",
        label: name,
      });
      await seedCredential(db, id, "claude", now);
      await bindAgentAccount(db, { userId: userId, ...common, accountId: id, runnerId });
      if (delegatorRunner === "expired" && userId === memberId)
        await db.transaction((q) =>
          writeAgentAuthSteps(
            q,
            id,
            JSON.stringify({ health: "auth-expired", version: 1, failures: 1 }),
          ),
        );
      if (!ready && delegatorRunner === "unsigned")
        await setAgentAccountEnabled(db, {
          ...common,
          accountId: id,
          enabled: false,
        });
    }
    await exec(
      sql`INSERT INTO runner_host_status(runner_id,runner_version,reported_at) VALUES(${runnerId},${CURRENT_RUNNER_RELEASE},${now})`,
    );
    return runnerId;
  };
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
  });
  boundHeartbeat(db, work);
  const freeRunner = await pair("owner-runner", ownerId, 1);
  await work.heartbeat(freeRunner, 8);
  let memberRunner: string | null = null;
  if (delegatorRunner !== "none") {
    const ready = ["busy", "reviewer-signed-out", "expired"].includes(delegatorRunner);
    memberRunner = await pair("member-vm", memberId, ready ? 1 : 0);
    if (delegatorRunner === "reviewer-signed-out")
      await exec(
        sql`INSERT INTO runner_agent_policy(runner_id,agent) VALUES(${memberRunner},'codex')`,
      );
    if (delegatorRunner === "offline")
      await exec(sql`UPDATE runner SET last_seen_at=${now - 10 * 60_000} WHERE id=${memberRunner}`);
    else await work.heartbeat(memberRunner, 1);
  }
  if (delegatorRunner === "busy") {
    const other = await insertQueuedItem(db, { id: "other", now });
    const otherRun = await insertRun(db, { itemId: other.id, now, status: "active" });
    await exec(
      sql`INSERT INTO runner_work(run_id,runner_id,workspace_id,generation,runner_fence,command_id,lease_until) VALUES(${otherRun.id},${memberRunner},${workspace.id},1,0,'other',${now + 60 * 60_000})`,
    );
  }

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
    placement: createRunnerPlacement({ store: db }),
    async fetchCandidate() {
      throw new Error("This fixture does not return a candidate");
    },
    async checkpointBot() {
      return { appId: "1", login: "paws[bot]", id: 1 };
    },
  });
  const fake = createFakeTracker([
    {
      linearIssueId: "issue-1",
      identifier: "ENG-1",
      title: "Task ENG-1",
      description: null,
      subIssues: [],
    },
  ]);
  // Counts every Linear call made while a runner-setup hold exists.
  const linearWhileHeld: string[] = [];
  const linearCalls: string[] = [];
  const tracker = new Proxy(fake, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        linearCalls.push(String(key));
        if ((await exec(sql`SELECT 1 FROM runner_setup_hold`)).length > 0)
          linearWhileHeld.push(String(key));
        return value.apply(target, args);
      };
    },
  });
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
    runnersUrl: RUNNERS_URL,
    ...(delegatorRunner === "reviewer-signed-out"
      ? {
          reviewRequirements: async () => ({
            ok: true as const,
            items: [
              {
                id: "review",
                gate: "beforePR" as const,
                independence: { differentSession: true, differentModel: false },
                parallel: false,
                failOn: "P1" as const,
              },
            ],
          }),
        }
      : {}),
    eligibleRunner: async (itemId, agent, at) =>
      db.run((q) => itemOwnerEligibleRunnerSteps(q, { itemId, agent, now: at })),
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

  const sim = { stopped: false };
  const answered = new Set<string>();
  const heartbeats = (async () => {
    while (!sim.stopped) {
      await work.heartbeat(freeRunner, 8);
      if (memberRunner && delegatorRunner !== "offline") await work.heartbeat(memberRunner, 1);
      if (memberRunner && delegatorRunner === "reviewer-signed-out")
        for (const envelope of await work.commands(memberRunner)) {
          const command = JSON.parse(
            Buffer.from(envelope.payload, "base64url").toString(),
          ) as RunnerCommand;
          if (command.type !== "probe" || answered.has(command.id)) continue;
          answered.add(command.id);
          await work.acknowledge(memberRunner, command.id);
          const signedIn = command.profile.agent !== "codex";
          await health.submit(memberRunner, {
            executionId: workspaceId(),
            commandId: command.id,
            role: "implementer",
            stopReason: signedIn ? "end_turn" : "error",
            timedOut: false,
            cancelled: false,
            authRequired: false,
            agentExited: true,
            ...(signedIn
              ? { identity: { session: command.id, model: "claude-model", provider: "claude" } }
              : { errorMessage: "Run failed during agent: agent exited with code 1" }),
          });
        }
      await Bun.sleep(5);
    }
  })();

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
  await bindLinearSessionTask(db, "session-1", item.delegationId, { actorId: "member" });
  await exec(sql`UPDATE work_item SET owner_user_id=${memberId} WHERE id=${item.id}`);
  await syncItemDependencies(db, {
    itemId: item.id,
    workspaceId: workspace.id,
    expectedGeneration: 0,
    tracker,
    lifecycle: createFakeLinearIssueLifecycle({
      id: "issue-1",
      teamId: "team",
      assigneeId: "member",
      delegateId: "app-user",
      stateType: "started",
      projectId: "project",
    }),
  });
  await dispatch(db, { now: Date.now() });

  const controller = new AbortController();
  const loop = jobs.run(controller.signal, (ms) => Bun.sleep(ms));
  const settled = async () => {
    const current = (await getWorkItem(db, item.id))!;
    if ((await getRunnerSetupHold(db, item.id)) && current.state === "queued") return true;
    return (await listJobs(db)).some(
      (job) =>
        (job.queue === JOB_KIND.resume ||
          (job.payload as { capacityWait?: unknown }).capacityWait !== undefined) &&
        job.status === "pending" &&
        (job.payload as { itemId?: string }).itemId === item.id,
    );
  };
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !(await settled())) await Bun.sleep(10);
  // Let the job that held the item finish before reading jobs.
  await Bun.sleep(100);

  return {
    db,
    itemId: item.id,
    memberId,
    memberRunner,
    tracker,
    linearWhileHeld,
    linearCalls,
    thoughts: async () =>
      (await listOutbox(db, "session-1"))
        .map((row) => row.payload as { kind?: string; body?: string })
        .filter((payload) => payload.kind === "thought")
        .map((payload) => payload.body),
    itemJobs: async () =>
      (await listJobs(db)).filter((job) => (job.payload as { itemId?: string }).itemId === item.id),
    async close() {
      controller.abort();
      sim.stopped = true;
      await heartbeats;
      await orchestrator.shutdown().catch(() => undefined);
      await loop;
      await close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a delegator without a runner gets one thought and a quiet hold that takes no slot", async () => {
  const fixture = await delegate("none");
  try {
    const { db, itemId } = fixture;
    const detail = JSON.stringify({
      item: await getWorkItem(db, itemId),
      jobs: (await fixture.itemJobs()).map((job) => `${job.queue}:${job.status}`),
      thoughts: await fixture.thoughts(),
    });
    expect((await getWorkItem(db, itemId))!.state, detail).toBe("queued");
    expect(await getRunnerSetupHold(db, itemId), detail).toMatchObject({
      reason: "no-agent-account",
      ownerUserId: fixture.memberId,
      notifiedAt: expect.any(Number),
    });
    expect(await fixture.thoughts(), detail).toEqual([
      "You haven't signed in a Claude account in Paws yet. Add one in Settings › Agent accounts: http://127.0.0.1:8787/dashboard/settings/agent-accounts. I'll start as soon as it's signed in.",
    ]);
    // No runner slot is held: nothing on any runner, no admission, no live run.
    expect(
      await rows(
        db,
        sql`SELECT 1 FROM runner_work WHERE run_id IN (SELECT id FROM run WHERE item_id=${itemId})`,
      ),
    ).toEqual([]);
    expect(
      await rows(
        db,
        sql`SELECT 1 FROM run WHERE item_id=${itemId} AND status IN ('active','provisioning')`,
      ),
    ).toEqual([]);

    // A day later the scheduler neither starts it nor counts it as waiting, so no queue notice,
    // no start timeout and no retry job.
    const outboxBefore = (await listOutbox(db)).length;
    const waiting: string[] = [];
    for (const offset of [60_000, 2 * 60 * 60_000, DAY_MS, DAY_MS + 60_000]) {
      const admitted = await dispatch(db, {
        now: Date.now() + offset,
        onWaiting: (ids) => waiting.push(...ids),
      });
      expect(admitted).not.toContain(itemId);
    }
    expect(waiting).not.toContain(itemId);
    expect(await rows(db, sql`SELECT 1 FROM scheduler_admission WHERE item_id=${itemId}`)).toEqual(
      [],
    );
    expect((await fixture.itemJobs()).filter((job) => job.status === "running")).toEqual([]);
    expect(
      (await fixture.itemJobs()).filter((job) => job.status === "pending").map((job) => job.queue),
    ).toEqual([JOB_KIND.resume]);
    expect((await getWorkItem(db, itemId))!.state).toBe("queued");
    expect((await listOutbox(db)).length).toBe(outboxBefore);
    expect((await fixture.thoughts()).join("\n")).not.toMatch(
      /Stopped after|couldn't start|Queued:/,
    );
  } finally {
    await fixture.close();
  }
}, 60_000);

test("a delegator with a disabled account hears that they need to sign in", async () => {
  const fixture = await delegate("unsigned");
  try {
    const { db, itemId } = fixture;
    expect((await getWorkItem(db, itemId))!.state).toBe("queued");
    expect(await getRunnerSetupHold(db, itemId)).toMatchObject({
      reason: "no-agent-account",
      agent: "claude",
    });
    expect(await fixture.thoughts()).toEqual([
      "You haven't signed in a Claude account in Paws yet. Add one in Settings › Agent accounts: http://127.0.0.1:8787/dashboard/settings/agent-accounts. I'll start as soon as it's signed in.",
    ]);
  } finally {
    await fixture.close();
  }
}, 60_000);

test("a reviewer preflight on a runner whose reviewer agent is signed out holds the item without a question", async () => {
  const fixture = await delegate("reviewer-signed-out");
  try {
    const { db, itemId } = fixture;
    const detail = JSON.stringify(await fixture.thoughts());
    expect((await getWorkItem(db, itemId))!.state, detail).toBe("queued");
    expect(await getRunnerSetupHold(db, itemId), detail).toMatchObject({
      reason: "no-agent-account",
      agent: "codex",
    });
    expect(await rows(db, sql`SELECT 1 FROM question WHERE item_id=${itemId}`)).toEqual([]);
    expect(await fixture.thoughts()).toEqual([
      "You haven't signed in a Codex account in Paws yet. Add one in Settings › Agent accounts: http://127.0.0.1:8787/dashboard/settings/agent-accounts. I'll start as soon as it's signed in.",
    ]);
  } finally {
    await fixture.close();
  }
}, 60_000);

test("a delegator whose runner is only busy still waits for capacity", async () => {
  const fixture = await delegate("busy");
  try {
    const { db, itemId } = fixture;
    expect(await getRunnerSetupHold(db, itemId)).toBeNull();
    expect(
      (await fixture.itemJobs())
        .filter(
          (job) =>
            job.status === "pending" &&
            (job.payload as { capacityWait?: unknown }).capacityWait !== undefined,
        )
        .map((job) => (job.payload as { capacityWait?: unknown }).capacityWait),
    ).toEqual([
      {
        since: expect.any(Number),
        attempt: 0,
        runnerIds: [fixture.memberRunner],
        online: expect.any(Array),
      },
    ]);
    expect((await fixture.thoughts()).join("\n")).not.toContain("runner Paws can use");
  } finally {
    await fixture.close();
  }
}, 60_000);

test("a delegator whose own runner is offline waits for it instead of hearing they have none", async () => {
  const fixture = await delegate("offline");
  try {
    const { db, itemId } = fixture;
    expect(await getRunnerSetupHold(db, itemId)).toBeNull();
    expect(
      (await fixture.itemJobs())
        .filter(
          (job) =>
            job.status === "pending" &&
            (job.payload as { capacityWait?: unknown }).capacityWait !== undefined,
        )
        .map((job) => (job.payload as { capacityWait?: unknown }).capacityWait),
    ).toEqual([
      { since: expect.any(Number), attempt: 0, runnerIds: [], online: expect.any(Array) },
    ]);
    expect((await fixture.thoughts()).join("\n")).not.toContain("runner Paws can use");
  } finally {
    await fixture.close();
  }
}, 60_000);

test("Stop ends the hold", async () => {
  const fixture = await delegate("none");
  try {
    const { db, itemId } = fixture;
    expect(await getRunnerSetupHold(db, itemId)).not.toBeNull();
    const stop: LinearCommand = { type: "stop", itemId, source: "linear", requestedAt: Date.now() };
    expect((await applyLinearCommand(db, stop)).applied).toBe(true);
    expect(await getRunnerSetupHold(db, itemId)).toBeNull();
    expect((await getWorkItem(db, itemId))!.state).toBe("paused");
  } finally {
    await fixture.close();
  }
}, 60_000);

test("undelegation cancels a held item and ends its hold", async () => {
  const fixture = await delegate("none");
  try {
    const { db, itemId } = fixture;
    expect(await getRunnerSetupHold(db, itemId)).not.toBeNull();
    await stopUndelegatedIssue(
      db,
      { organizationId: "org", appUserId: "app-user", issueId: "issue-1", createdAtMs: Date.now() },
      { notify() {} },
    );
    expect((await getWorkItem(db, itemId))!.state).toBe("cancelled");
    expect(await getRunnerSetupHold(db, itemId)).toBeNull();
  } finally {
    await fixture.close();
  }
}, 60_000);

test("re-enabling an account resumes the held item in the same run and session, without reading Linear", async () => {
  const fixture = await delegate("unsigned");
  try {
    const { db, itemId } = fixture;
    const hold = (await getRunnerSetupHold(db, itemId))!;
    const item = (await getWorkItem(db, itemId))!;
    expect(hold.runId).not.toBeNull();
    expect(item.currentRunId).toBe(hold.runId);

    const runner = (
      await rows(db, sql`SELECT workspace_id FROM runner WHERE id=${fixture.memberRunner!}`)
    )[0]!;
    const binding = (await listAgentBindings(db, String(runner.workspace_id))).find(
      (b) => b.runnerId === fixture.memberRunner,
    )!;
    await setAgentAccountEnabled(db, {
      workspaceId: String(runner.workspace_id),
      accountId: binding.accountId,
      enabled: true,
      now: Date.now(),
    });
    const deadline = Date.now() + 20_000;
    const active = async () =>
      (await rows(db, sql`SELECT 1 FROM run WHERE id=${hold.runId!} AND status='active'`)).length >
      0;
    while (Date.now() < deadline && !(await active())) await Bun.sleep(10);

    const resumed = (await getWorkItem(db, itemId))!;
    expect(await getRunnerSetupHold(db, itemId)).toBeNull();
    expect(await active()).toBe(true);
    expect(resumed.currentRunId).toBe(hold.runId);
    expect(resumed.sessionKey).toBe("session-1");
    expect(
      await rows(db, sql`SELECT CAST(count(*) AS integer) AS n FROM run WHERE item_id=${itemId}`),
    ).toEqual([{ n: 1 }]);
    expect((await fixture.thoughts()).slice(0, 2)).toEqual([
      "You haven't signed in a Claude account in Paws yet. Add one in Settings › Agent accounts: http://127.0.0.1:8787/dashboard/settings/agent-accounts. I'll start as soon as it's signed in.",
      "Starting ENG-1 on member-vm.",
    ]);
    expect((await fixture.thoughts()).filter((body) => body?.startsWith("Starting "))).toHaveLength(
      1,
    );
    // The counting fake saw the intake's calls, and none while the item was held.
    expect(fixture.linearCalls.length).toBeGreaterThan(0);
    expect(fixture.linearWhileHeld).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 60_000);

test("an expired sign-in holds the item with one line until a new sign-in starts it", async () => {
  const fixture = await delegate("expired");
  try {
    const { db, itemId } = fixture;
    const detail = JSON.stringify(await fixture.thoughts());
    expect((await getWorkItem(db, itemId))!.state, detail).toBe("queued");
    expect(await getRunnerSetupHold(db, itemId), detail).toMatchObject({
      reason: "sign-in-expired",
      agent: "claude",
    });
    expect(await fixture.thoughts()).toEqual([
      'Your Claude sign-in "member-vm" was rejected by the provider. Sign in again in Settings › Agent accounts: http://127.0.0.1:8787/dashboard/settings/agent-accounts. I\'ll start as soon as it works.',
    ]);
    const account = (await rows(db, sql`SELECT id FROM agent_account WHERE label='member-vm'`))[0]!;
    await db.transaction((q) =>
      writeAgentCredentialCiphertextSteps(q, {
        accountId: String(account.id),
        runnerId: null,
        version: 2,
        ciphertext: "renewed",
        now: Date.now(),
      }),
    );
    await waitFor(async () => (await getRunnerSetupHold(db, itemId)) === null, {
      timeoutMs: 20_000,
      what: "the new sign-in to release the hold",
    });
    await waitFor(async () => (await fixture.thoughts()).includes("Starting ENG-1 on member-vm."), {
      timeoutMs: 20_000,
      what: "the resume line",
    });
    expect(
      (await fixture.thoughts()).filter((body) => body?.startsWith("Your Claude sign-in")),
    ).toHaveLength(1);
  } finally {
    await fixture.close();
  }
}, 60_000);
