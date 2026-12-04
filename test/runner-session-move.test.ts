import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { candidateRef, mirrorPath } from "../src/acp";
import { createAgentSessions, createFakeAgentSessionObjects } from "../src/agent-sessions";
import { sql, type SQL } from "drizzle-orm";
import { RunnerCapacityWait } from "../src/core";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
  runnerOccupancy,
  type Db,
} from "../src/db";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import { verifyRunnerCommand, type RunnerCommand, type RunnerEvent } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { createRunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { tempStore } from "./pglite";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import { CURRENT_RUNNER_RELEASE } from "./pglite-fixtures";

type Setup = Awaited<ReturnType<typeof setup>>;

const execute = (db: Db, query: SQL) => db.run((q) => q.exec(q.orm.execute(query)));
type RunCommand = Extract<RunnerCommand, { type: "run" }>;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "paws-session-move-"));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const { db, close } = await tempStore();
  const exec = (query: SQL) => execute(db, query);
  let now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const otherUserId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "other",
    name: "Other",
    email: "other@example.invalid",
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
  await exec(
    sql`INSERT INTO workspace_repository VALUES(${workspace.id},'fixture/repository','fixture-team')`,
  );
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
  const runners: Record<"a" | "b", string> = { a: "", b: "" };
  for (const name of ["a", "b"] as const) {
    const key = await createRunnerKey(join(root, `client-${name}`));
    const pending = { name: name.toUpperCase(), csr: key.csr };
    runners[name] = (
      await control.enroll({
        ...pending,
        token: (await control.createEnrollment(principal, pending)).token,
      })
    ).runnerId;
    await exec(sql`UPDATE runner SET status='active' WHERE id=${runners[name]}`);
  }
  // Placement breaks a tie on runner id, and two ids minted in one millisecond order at random.
  // A is the runner that wins the tie, so the first turn always lands on it.
  if (runners.b < runners.a) {
    [runners.a, runners.b] = [runners.b, runners.a];
    await exec(sql`UPDATE runner SET name='A' WHERE id=${runners.a}`);
    await exec(sql`UPDATE runner SET name='B' WHERE id=${runners.b}`);
  }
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
  const sessions = createAgentSessions({
    db,
    work,
    objects: createFakeAgentSessionObjects(),
    key: randomBytes(32),
    now: () => now,
  });
  const source = join(root, "source");
  const run = (args: string[]) => {
    const child = Bun.spawnSync(["/usr/bin/git", ...args], {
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
    });
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    return child.stdout.toString().trim();
  };
  run(["init", "-q", "-b", "main", source]);
  writeFileSync(join(source, "result.txt"), "base");
  run(["-C", source, "add", "."]);
  run(["-C", source, "commit", "-q", "-m", "Base"]);
  const base = run(["-C", source, "rev-parse", "HEAD"]);
  writeFileSync(join(source, "result.txt"), "candidate");
  run(["-C", source, "commit", "-q", "-am", "Candidate"]);
  const head = run(["-C", source, "rev-parse", "HEAD"]);
  // Paws keeps the repository's bare mirror; each item's head is its candidate ref there.
  const mirror = mirrorPath(root, "fixture", "repository");
  run(["clone", "-q", "--bare", source, mirror]);
  const backend = createRemoteAgentRunner({
    store: db,
    instanceId: await runnerFixtureInstance(db, now),
    work,
    results,
    health,
    now: () => now,
    pollIntervalMs: 1,
    async fetchCandidate(candidate) {
      run(["-C", candidate.mirror, "update-ref", candidate.ref, candidate.candidateSha]);
    },
  });
  const seen = new Set<string>();
  async function next(runnerId: string) {
    for (let index = 0; index < 2000; index++) {
      for (const envelope of await work.commands(runnerId)) {
        const verified = verifyRunnerCommand(envelope, {
          trustedKeys: new Map([["fixture", signing.publicKey]]),
          runnerId,
          workspaceId: workspace.id,
          now,
          allowedRepositories: ["fixture/repository"],
          claimCommand: (id) => !seen.has(id) && Boolean(seen.add(id)),
        });
        if (verified.ok) {
          await work.acknowledge(runnerId, verified.command.id);
          return verified.command;
        }
      }
      await delay(1);
    }
    throw new Error("No dispatched runner command");
  }
  let sequence = 0;
  async function item() {
    run(["-C", source, "reset", "-q", "--hard", base]);
    await exec(
      sql`UPDATE run SET status='ended' WHERE status='active' AND id IN (SELECT run_id FROM runner_work WHERE ended_at IS NOT NULL)`,
    );
    const id = `item-${++sequence}`;
    run(["--git-dir", mirror, "update-ref", candidateRef(`display-${id}`), base]);
    const sessionKey = `session-${sequence}`;
    const record = await insertQueuedItem(db, { id, now, sessionKey });
    const { run: started } = await beginImplementRun(db, id, now);
    await recordLinearInstallation(db, {
      organizationId: "fixture-work",
      oauthClientId: "fixture-app",
      appUserId: "app-user",
      sessionId: sessionKey,
      teamId: "fixture-team",
      observedAtMs: now,
    });
    await bindLinearSessionTask(db, sessionKey, record.delegationId, {
      actorId: "owner",
    });
    await exec(sql`UPDATE work_item SET owner_user_id=${userId} WHERE id=${id}`);
    await bindWorkItemRepository(db, id, {
      owner: "fixture",
      repo: "repository",
      remoteUrl: "https://github.com/fixture/repository.git",
    });
    return { id, runId: started.id };
  }
  /**
   * Both runners online at the current release, signed in to Claude 2.1.7,
   * Codex 2.1.1 and Grok 1.0.50, owned by the delegator.
   */
  async function reset() {
    for (const runnerId of Object.values(runners)) {
      await exec(
        sql`UPDATE runner SET status='active',revoked_at=NULL,owner_user_id=${userId} WHERE id=${runnerId}`,
      );
      await work.heartbeat(runnerId);
      await exec(sql`INSERT INTO runner_host_status(runner_id,runner_version,reported_at) VALUES(${runnerId},${CURRENT_RUNNER_RELEASE},${now})
         ON CONFLICT(runner_id) DO UPDATE SET runner_version=excluded.runner_version`);
      await exec(sql`DELETE FROM runner_agent_policy WHERE runner_id=${runnerId}`);
      await exec(sql`DELETE FROM runner_agent WHERE runner_id=${runnerId}`);
      for (const [agent, version] of [
        ["claude", "2.1.7"],
        ["codex", "2.1.1"],
        ["grok", "1.0.50"],
      ]) {
        await exec(
          sql`INSERT INTO runner_agent_policy(runner_id,agent) VALUES(${runnerId},${agent!})`,
        );
        await exec(
          sql`INSERT INTO runner_agent(runner_id,agent,version,status,reported_at) VALUES(${runnerId},${agent!},${version!},'current',${now})`,
        );
      }
    }
    await exec(sql`UPDATE runner SET last_seen_at=${now - 1} WHERE id=${runners.b}`);
  }
  /** A finished turn: optional runner events, then the result. */
  async function finish(command: RunCommand, runnerId: string, events: RunnerEvent[] = []) {
    const grant = await work.issueGrant({
      runnerId,
      runId: command.runId,
      commandId: command.id,
      generation: command.generation,
    });
    for (const [index, event] of events.entries())
      await work.event({
        runnerId,
        runId: command.runId,
        generation: command.generation,
        sequence: index + 1,
        token: grant.token,
        event,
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
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        candidateSha: head,
        sessionId: "claude-session",
        identity: { session: "claude-session", model: "model", provider: "anthropic" },
      },
    });
  }
  /** The agent version each runner reports, and so the one a snapshot records. */
  const VERSIONS = { claude: "2.1.7", codex: "2.1.1", grok: "1.0.50" };
  /** Runner A seals a snapshot of its turn through the store, as the runner uploads it. */
  async function seal(command: RunCommand, agent: "claude" | "codex" | "grok") {
    const grant = await work.issueGrant({
      runnerId: runners.a,
      runId: command.runId,
      commandId: command.id,
      generation: command.generation,
    });
    const access = { runnerId: runners.a, runId: command.runId, token: grant.token };
    const bundle = randomBytes(700_000);
    for (let offset = 0; offset < bundle.length; offset += 524_288) {
      const chunk = bundle.subarray(offset, offset + 524_288);
      await sessions.upload(access, {
        generation: command.generation,
        offset,
        sha256: createHash("sha256").update(chunk).digest("hex"),
        data: chunk.toString("base64"),
      });
    }
    await sessions.finish(access, {
      generation: command.generation,
      sizeBytes: bundle.length,
      sha256: createHash("sha256").update(bundle).digest("hex"),
      agent,
      agentVersion: VERSIONS[agent],
      sessionId: "claude-session",
      workspacePath: `/var/lib/paws-agent/work/${command.runId}`,
      commitSha: head,
      turn: command.generation,
    });
    return { bundle, generation: command.generation };
  }
  /**
   * A turn on A that seals a snapshot unless `snapshot` is false, then A goes offline and
   * `change` runs before the next turn, which `turnOnB` drives on B.
   */
  async function move(options: {
    /** The run's agent; Claude when unset. */
    agent?: "claude" | "codex" | "grok";
    snapshot?: boolean;
    change?: () => Promise<unknown>;
    events?: RunnerEvent[];
    /** A stays online, so the next turn stays on it. */
    stay?: boolean;
    /** Runs while the second turn's command holds the run. */
    dispatched?: (command: RunCommand, runnerId: string) => Promise<void>;
  }) {
    await reset();
    // A and B tie on rank and load, and ULIDs minted in one millisecond order at random, so B
    // stays offline until A has run the first turn.
    await exec(sql`UPDATE runner SET last_seen_at=${now - 60_001} WHERE id=${runners.b}`);
    const record = await item();
    const notices: string[] = [];
    const turn = () =>
      backend.forItem(record.id)({
        profile: { agent: options.agent ?? "claude", model: "model" },
        role: "implementer",
        itemId: `display-${record.id}`,
        runId: record.runId,
        prompt: "Implement fixture",
        worktreePath: join(root, "workspace"),
        pawsRoot: root,
        networkGit: async () => "",
        onEvent(event) {
          if (event.type === "progress") notices.push(event.text);
        },
      });
    // B waits out the first turn: runners enrolled in the same millisecond tie on everything but
    // their ids, so placement could otherwise start the run on B.
    await exec(sql`UPDATE runner SET status='paused' WHERE id=${runners.b}`);
    const first = turn();
    const onA = (await next(runners.a)) as RunCommand;
    await exec(sql`UPDATE runner SET status='active' WHERE id=${runners.b}`);
    const sealed =
      options.snapshot === false ? undefined : await seal(onA, options.agent ?? "claude");
    await finish(onA, runners.a);
    await first;
    expect(onA.restoreSession).toBeUndefined();
    notices.length = 0;
    await work.heartbeat(runners.b);
    if (!options.stay)
      await exec(sql`UPDATE runner SET last_seen_at=${now - 60_001} WHERE id=${runners.a}`);
    await options.change?.();
    const second = turn();
    const target = options.stay ? runners.a : runners.b;
    const onB = (await next(target)) as RunCommand;
    let finished = false;
    try {
      await options.dispatched?.(onB, target);
      await finish(onB, target, options.events);
      finished = true;
      await second;
    } finally {
      if (!finished) await finish(onB, target).catch(() => undefined);
      await second.catch(() => undefined);
      await exec(sql`UPDATE run SET status='ended' WHERE id=${record.runId}`);
      await free();
    }
    return { record, onA, onB, sealed, notices };
  }
  async function free() {
    const deadline = Date.now() + 5_000;
    for (const [name, runnerId] of Object.entries(runners)) {
      let occupied = (await runnerOccupancy(db, runnerId, now)).occupied;
      while (occupied > 0) {
        if (Date.now() > deadline)
          throw new Error(
            `Runner ${name.toUpperCase()} still holds ${occupied} slot(s) 5 s after the move ended`,
          );
        await delay(5);
        occupied = (await runnerOccupancy(db, runnerId, now)).occupied;
      }
    }
  }
  return {
    db,
    root,
    runners,
    userId,
    otherUserId,
    head,
    sessions,
    work,
    get now() {
      return now;
    },
    advance(ms: number) {
      now += ms;
    },
    backend,
    source,
    item,
    next,
    finish,
    reset,
    move,
    async cleanup() {
      await close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

let context: Setup;
beforeAll(async () => {
  context = await setup();
});
afterAll(() => context.cleanup());

const exec = (query: SQL) => execute(context.db, query);

const FALLBACK =
  "Moved this run to B because A is offline. Starting a new session from the last pushed commit: the earlier session couldn't be restored";

test("a move with an eligible snapshot sends restoreSession and posts the restored notice once", async () => {
  let read: Buffer | undefined;
  const { onB, sealed, notices } = await context.move({
    events: [{ type: "session_restore", restored: true }],
    // The new runner, holding the run's grant, reads the snapshot Paws sealed for A.
    async dispatched(command, runnerId) {
      const grant = await context.work.issueGrant({
        runnerId,
        runId: command.runId,
        commandId: command.id,
        generation: command.generation,
      });
      const parts: Uint8Array[] = [];
      for await (const part of await context.sessions.read(
        { runnerId, runId: command.runId, token: grant.token, generation: command.generation },
        command.restoreSession!.generation,
      ))
        parts.push(part);
      read = Buffer.concat(parts);
    },
  });
  expect(read?.equals(sealed!.bundle)).toBe(true);
  expect(onB.restoreSession).toEqual({
    generation: sealed!.generation,
    agent: "claude",
    agentVersion: "2.1.7",
    sessionId: "claude-session",
    sha256: createHash("sha256").update(sealed!.bundle).digest("hex"),
    sizeBytes: sealed!.bundle.length,
  });
  expect(onB.resumeSessionId).toBe("claude-session");
  expect(onB.repository.baseSha).toBe(context.head);
  expect(notices).toEqual([
    `Moved this run to B because A is offline. Continuing the agent's session from turn ${sealed!.generation}.\n`,
  ]);
});

const INELIGIBLE: [string, string, Parameters<Setup["move"]>[0]][] = [
  ["no saved session", "no saved session", { snapshot: false }],
  [
    "another member's snapshot",
    "B is signed in to a different Claude account",
    {
      change: () =>
        exec(
          sql`UPDATE agent_session_snapshot SET owner_user_id=${context.otherUserId} WHERE status='sealed'`,
        ),
    },
  ],
  [
    "Claude missing on B",
    "Claude isn't installed on B",
    { change: () => exec(sql`DELETE FROM runner_agent WHERE runner_id=${context.runners.b}`) },
  ],
];

test.each(INELIGIBLE)(
  "an ineligible move falls back without restoreSession: %s",
  async (_name, reason, options) => {
    try {
      const { onB, notices } = await context.move(options);
      expect(onB.restoreSession).toBeUndefined();
      expect(onB.resumeSessionId).toBeUndefined();
      expect(notices).toEqual([`${FALLBACK} (${reason}).\n`]);
    } finally {
      await exec(sql`DELETE FROM agent_session_snapshot_chunk`);
      await exec(sql`DELETE FROM agent_session_snapshot`);
    }
  },
);

test("another Claude version still restores, and a failed load names both versions", async () => {
  const { runners } = context;
  const { onB, notices } = await context.move({
    change: () => exec(sql`UPDATE runner_agent SET version='2.2.0' WHERE runner_id=${runners.b}`),
    events: [{ type: "session_restore", restored: false, reason: "load" }],
  });
  expect(onB.restoreSession?.agentVersion).toBe("2.1.7");
  expect(notices).toEqual([
    `${FALLBACK} (the saved session didn't load: Claude 2.1.7 on A, 2.2.0 on B).\n`,
  ]);
});

test("a restore the runner could not finish falls back with the runner's reason", async () => {
  for (const [reason, text] of [
    ["integrity", "the saved session didn't match its checksum"],
    ["download", "the saved session couldn't be downloaded"],
    ["unpack", "the saved session held a file outside its session folder"],
    ["load", "the saved session didn't load"],
  ] as const) {
    const { onB, notices } = await context.move({
      events: [{ type: "session_restore", restored: false, reason }],
    });
    expect(onB.restoreSession).toBeDefined();
    expect(notices).toEqual([`${FALLBACK} (${text}).\n`]);
  }
});

test("a run that stays on its runner never sends restoreSession", async () => {
  const { onA, onB, notices } = await context.move({ stay: true });
  expect(onB.runnerId).toBe(onA.runnerId);
  expect(onA.restoreSession).toBeUndefined();
  expect(onB.restoreSession).toBeUndefined();
  expect(onB.resumeSessionId).toBe("claude-session");
  expect(notices.some((notice) => notice.startsWith("Moved this run"))).toBe(false);
});

test("answering Retry on another runner after an overloaded check timeout moves the next turn off its online runner", async () => {
  const { runners } = context;
  const { onA, onB, sealed } = await context.move({
    async change() {
      await context.work.heartbeat(runners.a);
      await exec(
        sql`INSERT INTO question(id,item_id,run_id,session_id,kind,body,options,status,answer,created_at,answered_at,reason)
          SELECT 'overloaded-' || id, item_id, id, 'session', 'runner-wait', 'Timed out.', '["Retry here","Retry on another runner","Stop"]'::jsonb,
            'answered', 'Retry on another runner', 0, 1, 'runner_overloaded'
          FROM run WHERE status='active' AND id IN (SELECT run_id FROM runner_work)`,
      );
    },
  });
  expect([onA.runnerId, onB.runnerId]).toEqual([runners.a, runners.b]);
  expect(onB.restoreSession?.generation).toBe(sealed!.generation);
});

test("a run moved after waiting for a slot on its pinned runner takes its next turn on another runner", async () => {
  const { runners } = context;
  const { onA, onB, sealed } = await context.move({
    async change() {
      await context.work.heartbeat(runners.a);
      await exec(
        sql`INSERT INTO runner_slot_move(item_id,run_id,from_runner_id,moved_at)
          SELECT item_id, id, ${runners.a}, 0 FROM run
          WHERE status='active' AND id IN (SELECT run_id FROM runner_work)`,
      );
    },
  });
  expect([onA.runnerId, onB.runnerId]).toEqual([runners.a, runners.b]);
  expect(onB.restoreSession?.generation).toBe(sealed!.generation);
});

test("a moved Codex run restores its rollout", async () => {
  const { onB, sealed, notices } = await context.move({
    agent: "codex",
    events: [{ type: "session_restore", restored: true }],
  });
  expect(onB.profile.agent).toBe("codex");
  expect(onB.restoreSession).toEqual({
    generation: sealed!.generation,
    agent: "codex",
    agentVersion: "2.1.1",
    sessionId: "claude-session",
    sha256: createHash("sha256").update(sealed!.bundle).digest("hex"),
    sizeBytes: sealed!.bundle.length,
  });
  expect(onB.resumeSessionId).toBe("claude-session");
  expect(notices).toEqual([
    `Moved this run to B because A is offline. Continuing the agent's session from turn ${sealed!.generation}.\n`,
  ]);
});

test("another Codex version still restores, and a failed load names both versions", async () => {
  const { runners } = context;
  const { onB, notices } = await context.move({
    agent: "codex",
    change: () =>
      exec(
        sql`UPDATE runner_agent SET version='2.2.2' WHERE runner_id=${runners.b} AND agent='codex'`,
      ),
    events: [{ type: "session_restore", restored: false, reason: "load" }],
  });
  expect(onB.restoreSession?.agentVersion).toBe("2.1.1");
  expect(notices).toEqual([
    `${FALLBACK} (the saved session didn't load: Codex 2.1.1 on A, 2.2.2 on B).\n`,
  ]);
});

test("a moved Grok run restores its session folder", async () => {
  const { onB, sealed, notices } = await context.move({
    agent: "grok",
    events: [{ type: "session_restore", restored: true }],
  });
  expect(onB.profile.agent).toBe("grok");
  expect(onB.restoreSession).toEqual({
    generation: sealed!.generation,
    agent: "grok",
    agentVersion: "1.0.50",
    sessionId: "claude-session",
    sha256: createHash("sha256").update(sealed!.bundle).digest("hex"),
    sizeBytes: sealed!.bundle.length,
  });
  expect(onB.resumeSessionId).toBe("claude-session");
  expect(notices).toEqual([
    `Moved this run to B because A is offline. Continuing the agent's session from turn ${sealed!.generation}.\n`,
  ]);
});

test("a Grok run never restores onto another member's runner", async () => {
  const { otherUserId } = context;
  const { onB, notices } = await context.move({
    agent: "grok",
    change: () =>
      exec(
        sql`UPDATE agent_session_snapshot SET owner_user_id=${otherUserId} WHERE status='sealed'`,
      ),
  });
  expect(onB.restoreSession).toBeUndefined();
  expect(notices).toEqual([`${FALLBACK} (B is signed in to a different Grok account).\n`]);
});

test("another Grok version still restores, and a failed load names both versions", async () => {
  const { runners } = context;
  const { onB, notices } = await context.move({
    agent: "grok",
    change: () =>
      exec(
        sql`UPDATE runner_agent SET version='1.0.51' WHERE runner_id=${runners.b} AND agent='grok'`,
      ),
    events: [{ type: "session_restore", restored: false, reason: "load" }],
  });
  expect(onB.restoreSession?.agentVersion).toBe("1.0.50");
  expect(notices).toEqual([
    `${FALLBACK} (the saved session didn't load: Grok 1.0.50 on A, 1.0.51 on B).\n`,
  ]);
});

/**
 * Runner A ran the item's first turn and is now full with other work; B is online and free. The
 * item is first in its merge queue and re-verifies.
 */
async function mergeQueueItemOnFullRunner() {
  const { db, runners, backend, root } = context;
  await context.reset();
  await exec(sql`UPDATE runner SET status='paused' WHERE id=${runners.b}`);
  const record = await context.item();
  const turn = (options: { checkpoint?: false } = {}) =>
    backend.forItem(record.id)({
      profile: { agent: "claude", model: "model" },
      role: "implementer",
      itemId: `display-${record.id}`,
      runId: record.runId,
      prompt: "Implement fixture",
      worktreePath: join(root, "workspace"),
      pawsRoot: root,
      networkGit: async () => "",
      ...options,
    });
  const first = turn();
  const onA = (await context.next(runners.a)) as RunCommand;
  await context.finish(onA, runners.a);
  await first;
  await exec(sql`UPDATE runner SET status='active' WHERE id=${runners.b}`);
  await context.work.heartbeat(runners.a);
  await context.work.heartbeat(runners.b);
  // A re-verify moves the first item in the merge queue to verifying; it keeps its place.
  await exec(sql`UPDATE work_item SET state='verifying' WHERE id=${record.id}`);
  await exec(
    sql`INSERT INTO merge_queue_entry(item_id,repository,ready_at) VALUES(${record.id},'fixture/repository',${context.now})`,
  );
  const other = await insertQueuedItem(db, { id: `busy-${record.id}`, now: context.now });
  const busy = (await beginImplementRun(db, other.id, context.now)).run.id;
  await exec(
    sql`INSERT INTO runner_work(run_id,runner_id,workspace_id,generation,runner_fence,command_id,lease_until) SELECT ${busy},${runners.a},workspace_id,1,0,${`busy-${record.id}`},${context.now + 60 * 60_000} FROM runner WHERE id=${runners.a}`,
  );
  const freeA = async () => {
    await exec(
      sql`UPDATE runner_work SET ended_at=${context.now},teardown_confirmed_at=${context.now} WHERE run_id=${busy}`,
    );
    await exec(sql`UPDATE run SET status='ended' WHERE id=${busy}`);
  };
  return { record, turn, freeA };
}

test("a merge-queue re-verify's checks run on a free runner while the pinned runner is full", async () => {
  const { runners } = context;
  const { record, turn, freeA } = await mergeQueueItemOnFullRunner();
  try {
    const checks = turn({ checkpoint: false });
    const onB = (await context.next(runners.b)) as RunCommand;
    expect(onB.runnerId).toBe(runners.b);
    expect(onB.checkpoint).toBe(false);
    await context.finish(onB, runners.b);
    await checks;
  } finally {
    await freeA();
    await exec(sql`UPDATE run SET status='ended' WHERE id=${record.runId}`);
  }
});

test("a merge-queue agent turn that continues the session still waits for its pinned runner", async () => {
  const { runners } = context;
  const { record, turn, freeA } = await mergeQueueItemOnFullRunner();
  try {
    const fix = await turn().then(
      () => null,
      (error: unknown) => error,
    );
    expect(fix).toBeInstanceOf(RunnerCapacityWait);
    expect((fix as RunnerCapacityWait).runnerIds).toEqual([runners.a]);
  } finally {
    await freeA();
    await exec(sql`UPDATE run SET status='ended' WHERE id=${record.runId}`);
  }
});

test("after checks ran on another runner, the next agent turn returns to the runner holding its session", async () => {
  const { runners } = context;
  const { record, turn, freeA } = await mergeQueueItemOnFullRunner();
  try {
    const checks = turn({ checkpoint: false });
    const onB = (await context.next(runners.b)) as RunCommand;
    await context.finish(onB, runners.b);
    await checks;
    await freeA();
    const fix = turn();
    const onA = (await context.next(runners.a)) as RunCommand;
    expect(onA.runnerId).toBe(runners.a);
    expect(onA.resumeSessionId).toBe("claude-session");
    await context.finish(onA, runners.a);
    await fix;
  } finally {
    await freeA();
    await exec(sql`UPDATE run SET status='ended' WHERE id=${record.runId}`);
  }
});
