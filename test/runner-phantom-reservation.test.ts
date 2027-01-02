import { followTurn } from "./followed-turn";
import {
  boundPlacementAccounts,
  boundHeartbeat,
  boundResultSubmissions,
} from "./bound-runner-account";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JOB_KIND, RunnerCapacityWait } from "../src/core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  enqueueJob,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerPlacement } from "../src/runner-placement";
import type { RunnerCommand } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { advanceRunnerFixtureInstance, runnerFixtureInstance } from "./runner-instance-fixture";
import {
  offerFixtureModels,
  seed,
  signInFixtureRunner,
  withoutForeignKeys,
} from "./pglite-fixtures";
import { tempStore } from "./pglite";

const roots: string[] = [];
const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "paws-phantom-"));
  roots.push(root);
  const { db: store, close } = await tempStore();
  const stop = new AbortController();
  const preparing = new Set<Promise<unknown>>();
  open.push(async () => {
    stop.abort();
    await Promise.allSettled(preparing);
    await close();
  });
  let clock = Date.now();
  const userId = await putWorkspaceUser(store, {
    id: workspaceId(),
    linearUserId: "acme-owner",
    name: "Acme Owner",
    email: "owner@acme.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(store, {
    id: workspaceId(),
    organizationId: "acme",
    name: "Acme",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(store, "acme", clock)),
    now: clock,
  });
  await seed(store, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId: workspace.id, repository: "acme/fixture", teamId: "acme-team" }),
  );
  const control = createRunnerControl({
    store,
    disconnect() {},
  });
  const enroll = async (name: string, ready: number) => {
    const enrollment = { name };
    const { runnerId } = await control.enroll({
      ...enrollment,
      token: (
        await control.createEnrollment(
          { workspaceId: workspace.id, userId, role: "admin", authenticatedAt: clock, teamIds: [] },
          enrollment,
        )
      ).token,
    });
    await seed(store, (q) =>
      q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
    );
    if (ready)
      await seed(store, (q) =>
        q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId: runnerId, agent: "codex" }),
      );
    await seed(store, (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId, capacity: 1 }));
    return runnerId;
  };
  const agentbox = await enroll("agentbox", 1);
  const goldbox = await enroll("goldbox", 0);
  await boundPlacementAccounts(store);
  const work = createRunnerWork({
    store,
    eventKey: Buffer.alloc(32, 7),
    now: () => clock,
  });
  boundHeartbeat(store, work);
  const health = createRunnerHealth({ store, work, now: () => clock });
  const results = createRunnerResults({ store, work });
  boundResultSubmissions(store, results, health);
  const instanceId = await runnerFixtureInstance(store, clock);
  const backend = createRemoteAgentRunner({
    store,
    instanceId,
    work,
    results,
    health,
    now: () => clock,
    pollIntervalMs: 5,
    placement: createRunnerPlacement({ store, now: () => clock }),
    async fetchCandidate() {
      throw new Error("This fixture does not return a candidate");
    },
  });
  for (const id of [agentbox, goldbox]) await work.heartbeat(id);
  let sequence = 0;
  const item = async (held = false) => {
    const id = `acme-${++sequence}`;
    const sessionId = `acme-session-${sequence}`;
    const record = await insertQueuedItem(store, { id, now: clock, sessionKey: sessionId });
    const { run } = await beginImplementRun(store, id, clock);
    await recordLinearInstallation(store, {
      organizationId: "acme",
      oauthClientId: "acme-app",
      appUserId: "acme-app-user",
      sessionId,
      teamId: "acme-team",
      observedAtMs: clock,
    });
    await bindLinearSessionTask(store, sessionId, record.delegationId, { actorId: "acme-owner" });
    await seed(store, (q) =>
      q.orm.update(q.t.workItem).set({ ownerUserId: userId }).where(eq(q.t.workItem.id, id)),
    );
    await bindWorkItemRepository(store, id, {
      owner: "acme",
      repo: "fixture",
      remoteUrl: "https://github.com/acme/fixture.git",
    });
    mkdirSync(join(root, id), { recursive: true });
    if (held)
      await seed(store, (q) =>
        q.orm.insert(q.t.runnerWork).values({
          runId: run.id,
          runnerId: goldbox,
          workspaceId: workspace.id,
          generation: 1,
          runnerFence: 0,
          commandId: `ended-${id}`,
          leaseUntil: 0,
          endedAt: clock,
          teardownConfirmedAt: clock,
        }),
      );
    const attempt = followTurn(
      backend,
      id,
    )({
      profile: { agent: "codex", model: "model" },
      role: "implementer",
      itemId: id,
      runId: run.id,
      prompt: "Prepare acme",
      worktreePath: join(root, id),
      pawsRoot: root,
      prepareOnly: true,
      signal: stop.signal,
      async networkGit() {
        throw new Error("Preparation does not reach Git");
      },
    });
    preparing.add(attempt);
    return attempt;
  };
  const probe = async (runnerId: string) => {
    for (const until = performance.now() + 5_000; performance.now() < until; await Bun.sleep(5))
      for (const envelope of await work.commands(runnerId)) {
        const command = envelope.payload;
        if (command.type === "probe") return command as RunnerCommand;
      }
    throw new Error(`no probe on ${runnerId}`);
  };
  return {
    db: store,
    agentbox,
    goldbox,
    health,
    item,
    probe,
    async tick(ms: number) {
      await advanceRunnerFixtureInstance(store, instanceId, clock + ms);
      clock += ms;
    },
    heartbeat: async (id: string) => {
      await boundPlacementAccounts(store);
      return work.heartbeat(id);
    },
  };
}

async function failOnAgentbox(f: Awaited<ReturnType<typeof fixture>>, fail = true) {
  const failed = f.item(true);
  void failed.catch(() => undefined);
  const command = await f.probe(f.agentbox);
  if (fail) {
    await f.health.submit(f.agentbox, {
      executionId: workspaceId(),
      commandId: command.id,
      role: "implementer",
      stopReason: "end_turn",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
      errorMessage: "agent exited with code 1",
    });
    await expect(failed).rejects.toThrow(
      "agentbox (codex, model) reported no session model: agent exited with code 1",
    );
  }
  await signInFixtureRunner(f.db, f.goldbox, "codex");
  await offerFixtureModels(f.db, f.goldbox, "codex", ["model"]);
  await f.tick(90_000);
  await f.heartbeat(f.goldbox);
}

test("a run held on B whose preflight failed on A, with A then offline, does not count against B", async () => {
  const f = await fixture();
  await failOnAgentbox(f);
  const next = f.item();
  void next.catch(() => undefined);
  expect((await f.probe(f.goldbox)).type).toBe("probe");
});

test("a run held between commands keeps its slot, and the rejection names what fills it", async () => {
  const f = await fixture();
  await failOnAgentbox(f, false);
  const lines: string[] = [];
  const restore = setJournalSink((line, level) => lines.push(`${level}: ${line}`));
  try {
    await expect(f.item()).rejects.toBeInstanceOf(RunnerCapacityWait);
    const failed = {
      itemId: "acme-2",
      role: "implementer",
      purpose: "prepare",
      rejected: [
        { runnerId: f.agentbox, detail: "offline" },
        {
          runnerId: f.goldbox,
          detail: "no free capacity (work 0, unassigned 0, between commands 1, reserved 0 of 1)",
        },
      ],
    };
    expect(lines).toContain(`warning: Runner placement failed ${Bun.inspect(failed)}`);
  } finally {
    restore();
  }
});

test("a run holding its slot between commands resumes there even while others are admitted to that runner", async () => {
  const f = await fixture();
  await signInFixtureRunner(f.db, f.goldbox, "codex");
  await offerFixtureModels(f.db, f.goldbox, "codex", ["model"]);
  await f.tick(90_000);
  await f.heartbeat(f.goldbox);
  await insertQueuedItem(f.db, { id: "admitted", now: 0 });
  await applyWorkItemEvent(f.db, "admitted", "dispatched");
  const jobId = await enqueueJob(f.db, {
    queue: JOB_KIND.resume,
    payload: { itemId: "admitted", admissionRunnerId: f.goldbox },
    runAt: 0,
    now: 0,
  });
  await seed(f.db, (q) =>
    q.orm.insert(q.t.schedulerAdmission).values({
      itemId: "admitted",
      jobId,
      projectKey: "p",
      repositoryKey: "r",
      paths: [],
      hot: 0,
      createdAt: 0,
    }),
  );
  const held = f.item(true);
  void held.catch(() => undefined);
  expect((await f.probe(f.goldbox)).type).toBe("probe");
});

test("an item with a missing issue VM binding reports sign-in and refuses another runner", async () => {
  const f = await fixture();
  await withoutForeignKeys(f.db);
  await seed(f.db, (q) =>
    q.orm.insert(q.t.issueVm).values({
      id: "vm-1",
      workspaceId: "ws",
      itemId: "acme-1",
      memberUserId: "owner",
      provider: "host",
      hostRunnerId: "host",
      runnerId: f.goldbox,
      state: "awake",
      want: "awake",
      generation: 1,
      createdAt: 0,
      stateAt: 0,
    }),
  );
  const lines: string[] = [];
  const restore = setJournalSink((line, level) => lines.push(`${level}: ${line}`));
  try {
    await expect(f.item()).rejects.toThrow("goldbox: agent not signed in");
    const line = lines.find((one) => one.includes("Runner placement failed"))!;
    const printed = line.replace(/\s+/g, " ");
    expect(printed).toContain(
      `runnerId: "${f.agentbox}", detail: "the item runs only in its own issue VM"`,
    );
    expect(printed).toContain(`runnerId: "${f.goldbox}", detail: "agent not signed in"`);
  } finally {
    restore();
  }
});
