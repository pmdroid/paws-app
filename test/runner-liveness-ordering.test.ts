import { runnerAgentRules } from "../src/plugins";
import { expect, test } from "bun:test";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
} from "../src/db";
import { createRunnerWork, createRunnerWorkHttp, RUNNER_LIVE_GRACE_MS } from "../src/runner-work";
import { checkRunnerCommand, type RunnerCommand } from "../src/runner-protocol";
import { issueWorkspaceBootstrap, workspaceTokenHash } from "../src/workspace";
import { CURRENT_RUNNER_RELEASE, seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { repositoryBinding } from "./repository-binding";

type Live = { runId: string; generation: number }[];

async function fixture() {
  const { db, close } = await tempStore();
  const clock = { now: Date.now() };
  const userId = await putWorkspaceUser(db, {
    id: "me",
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: "ws",
    organizationId: "org",
    name: "Test",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", clock.now)),
    now: clock.now,
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.runner).values({
      id: "box",
      workspaceId: workspace.id,
      ownerUserId: userId,
      name: "box",
      status: "active",
      createdAt: clock.now,
      lastSeenAt: clock.now,
    }),
  );
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId: workspace.id, repository: "fixture/repository", teamId: "team" }),
  );
  const item = await insertQueuedItem(db, { id: "item", now: clock.now, sessionKey: "session" });
  const { run } = await beginImplementRun(db, item.id, clock.now);
  await recordLinearInstallation(db, {
    organizationId: "org",
    oauthClientId: "client",
    appUserId: "app",
    sessionId: "session",
    teamId: "team",
    observedAtMs: clock.now,
  });
  await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "owner" });
  const repository = { id: "fixture/repository", baseSha: "a".repeat(40) };
  await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
  const work = createRunnerWork({
    store: db,
    eventKey: Buffer.alloc(32, 7),
    now: () => clock.now,
  });
  const host = { runnerVersion: CURRENT_RUNNER_RELEASE };
  const command = (generation: number): Extract<RunnerCommand, { type: "run" }> => ({
    id: `work-${generation}`,
    type: "run",
    runnerId: "box",
    workspaceId: workspace.id,
    runId: run.id,
    itemId: item.id,
    generation,
    issuedAt: clock.now,
    expiresAt: clock.now + 3_600_000,
    repository,
    profile: { agent: "claude", model: null },
    prompt: "Implement the issue",
  });
  return {
    db,
    clock,
    work,
    runId: run.id,
    command,
    async heartbeat(
      live: Live,
      liveAfter?: number,
      terminated?: { runId: string; generation: number; commandId: string }[],
    ) {
      return work.heartbeat(
        "box",
        1,
        host,
        undefined,
        undefined,
        undefined,
        undefined,
        live,
        undefined,
        terminated,
        liveAfter,
      );
    },
    async row() {
      const [row] = await db.run((q) =>
        q.all(
          q.orm
            .select({
              generation: q.t.runnerWork.generation,
              endedAt: q.t.runnerWork.endedAt,
              confirmedAt: q.t.runnerWork.confirmedAt,
              lostAt: q.t.runnerWork.lostAt,
              teardownAt: q.t.runnerWork.teardownConfirmedAt,
            })
            .from(q.t.runnerWork),
        ),
      );
      return row!;
    },
    close,
  };
}

test.each(["closeoutStopLimits", "testRetries"] as const)(
  "command polling delivers %s only to compatible runners",
  async (capability) => {
    const f = await fixture();
    try {
      await f.heartbeat([], 0);
      const run = f.command(1);
      const { profile: _, prompt: __, ...checks } = run;
      const command =
        capability === "testRetries"
          ? {
              ...checks,
              type: "checks" as const,
              closeoutRulesFirst: true as const,
              rulecheckMode: "shadow" as const,
            }
          : run;
      const extended =
        command.type === "checks"
          ? {
              ...command,
              testRetries: [{ id: "test", key: "a".repeat(64), attempt: 1, files: ["a.test.ts"] }],
            }
          : { ...command, closeoutStopLimits: { refusals: 1, unavailable: 5 } };
      await f.work.assign(extended);
      const http = createRunnerWorkHttp(f.work);
      for (const supported of [false, true]) {
        const url = new URL("https://paws.invalid/v1/commands");
        if (supported) url.searchParams.set(capability, "1");
        const response = await http(new Request(url.href), "box");
        expect(response!.status).toBe(200);
        const { commands } = (await response!.json()) as { commands: unknown[] };
        expect(commands).toHaveLength(1);
        expect(
          checkRunnerCommand(commands[0], {
            agentRules: runnerAgentRules,
            runnerId: "box",
            workspaceId: command.workspaceId,
            now: f.clock.now,
            claimCommand: () => true,
          }),
        ).toEqual({ ok: true, command: supported ? extended : command });
      }
    } finally {
      await f.close();
    }
  },
);

test.each(["run", "checks", "review"] as const)(
  "a %s command sends language matches only to runners offering the matching API",
  async (kind) => {
    const f = await fixture();
    try {
      await f.heartbeat([], 0);
      const run = f.command(1);
      const { profile: _, prompt: __, ...checks } = run;
      const command =
        kind === "checks"
          ? {
              ...checks,
              type: kind,
              closeoutRulesFirst: true as const,
              rulecheckMode: "shadow" as const,
            }
          : kind === "review"
            ? { ...run, type: "review" as const }
            : run;
      const languages =
        kind === "review" ? [] : [{ id: "python", version: "0.1.0", roots: ["api", "shared"] }];
      await f.work.assign({ ...command, languages });
      const http = createRunnerWorkHttp(f.work);
      for (const revision of [null, "1", "2", "1"]) {
        const url = new URL("https://paws.invalid/v1/commands?testRetries=1&closeoutStopLimits=1");
        if (revision) url.searchParams.set("languages", revision);
        const response = await http(new Request(url.href), "box");
        expect(response!.status).toBe(200);
        const { commands } = (await response!.json()) as { commands: unknown[] };
        expect(commands).toHaveLength(1);
        expect(
          checkRunnerCommand(commands[0], {
            agentRules: runnerAgentRules,
            runnerId: "box",
            workspaceId: command.workspaceId,
            now: f.clock.now,
            claimCommand: () => true,
          }),
        ).toEqual({ ok: true, command: revision === "1" ? { ...command, languages } : command });
      }
    } finally {
      await f.close();
    }
  },
);

test("a delayed heartbeat sampled before the acknowledgement cannot fence the work as lost", async () => {
  const f = await fixture();
  try {
    const before = await f.heartbeat([], 0);
    expect(before.observedAt).toBe(f.clock.now);
    f.clock.now += 1_000;
    await f.work.assign(f.command(1));
    f.clock.now += 1_000;
    await f.work.acknowledge("box", "work-1");
    f.clock.now += 2 * RUNNER_LIVE_GRACE_MS;
    const http = createRunnerWorkHttp(f.work);
    const response = await http(
      new Request("https://paws.invalid/v1/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ live: [], liveAfter: before.observedAt }),
      }),
      "box",
    );
    expect(response!.status).toBe(200);
    const delayed = (await response!.json()) as {
      fenced: Live;
      leases: Live;
      observedAt: number;
    };
    expect(delayed.fenced).toEqual([]);
    expect(delayed.leases.map(({ runId }) => runId)).toEqual([f.runId]);
    expect(delayed.observedAt).toBe(f.clock.now);
    expect(await f.row()).toMatchObject({ endedAt: null, lostAt: null });

    f.clock.now += 1_000;
    const missing = await f.heartbeat([], delayed.observedAt);
    expect(missing.fenced).toEqual([{ runId: f.runId, generation: 1 }]);
    expect(await f.row()).toMatchObject({ endedAt: f.clock.now, lostAt: f.clock.now });
  } finally {
    await f.close();
  }
});

test("a sample that names the work confirms it, and out-of-order older samples never fence it", async () => {
  const f = await fixture();
  try {
    const first = await f.heartbeat([], 0);
    f.clock.now += 1_000;
    await f.work.assign(f.command(1));
    await f.work.acknowledge("box", "work-1");
    f.clock.now += 1_000;
    const named = await f.heartbeat([{ runId: f.runId, generation: 1 }], first.observedAt);
    expect((await f.row()).confirmedAt).toBe(f.clock.now);
    f.clock.now += 3 * RUNNER_LIVE_GRACE_MS;
    expect((await f.heartbeat([], first.observedAt)).fenced).toEqual([]);
    expect((await f.heartbeat([], 0)).fenced).toEqual([]);
    expect(await f.row()).toMatchObject({ endedAt: null, lostAt: null });
    expect((await f.heartbeat([], named.observedAt)).fenced).toEqual([
      { runId: f.runId, generation: 1 },
    ]);
  } finally {
    await f.close();
  }
});

test("a runner without a cursor keeps the grace rule", async () => {
  const f = await fixture();
  try {
    await f.work.assign(f.command(1));
    await f.work.acknowledge("box", "work-1");
    f.clock.now += RUNNER_LIVE_GRACE_MS - 1;
    const early = await f.heartbeat([]);
    expect(early.fenced).toEqual([]);
    expect(early.observedAt).toBeUndefined();
    f.clock.now += 1;
    expect((await f.heartbeat([])).fenced).toEqual([{ runId: f.runId, generation: 1 }]);
  } finally {
    await f.close();
  }
});

test("a new generation inherits neither confirmation nor loss, and an old report cannot confirm it", async () => {
  const f = await fixture();
  try {
    const first = await f.heartbeat([], 0);
    f.clock.now += 1_000;
    await f.work.assign(f.command(1));
    await f.work.acknowledge("box", "work-1");
    f.clock.now += 1_000;
    const named = await f.heartbeat([{ runId: f.runId, generation: 1 }], first.observedAt);
    f.clock.now += 1_000;
    const lost = await f.heartbeat([], named.observedAt, [
      { runId: f.runId, generation: 1, commandId: "work-1" },
    ]);
    expect(lost.fenced).toEqual([{ runId: f.runId, generation: 1 }]);
    expect(await f.row()).toMatchObject({ generation: 1 });
    expect((await f.row()).confirmedAt).not.toBeNull();
    expect((await f.row()).lostAt).not.toBeNull();
    expect((await f.row()).teardownAt).not.toBeNull();

    f.clock.now += 1_000;
    await f.work.assign(f.command(2));
    expect(await f.row()).toEqual({
      generation: 2,
      endedAt: null,
      confirmedAt: null,
      lostAt: null,
      teardownAt: null,
    });
    f.clock.now += 1_000;
    await f.heartbeat([{ runId: f.runId, generation: 1 }], lost.observedAt);
    expect(await f.row()).toMatchObject({ generation: 2, confirmedAt: null, lostAt: null });
  } finally {
    await f.close();
  }
});
