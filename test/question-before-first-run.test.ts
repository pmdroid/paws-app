import { fixtureRepositoryConfig } from "./fixture-agents";
import { bindFixtureAccounts } from "./pglite-fixtures";
import { expect, test } from "bun:test";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  bindLinearSessionTask,
  bindWorkItemRepository,
  ensureLinearSession,
  getWorkItem,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
  syncWorkspaceMember,
  listJobs,
  type Db,
} from "../src/db";
import { eq } from "drizzle-orm";
import { findOpenQuestion } from "../src/questions";
import { Orchestrator } from "../src/loop";
import {
  itemOwnerEligibleRunnerSteps,
  itemOwnerHasEligibleRunnerSteps,
  itemOwnerRunnerSetupNeedSteps,
} from "../src/runner-placement";
import { seed } from "./pglite-fixtures";
import { policyFixtureRepo, tempHome } from "./helpers";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";

const START = 1_000;

async function workspace(db: Db, root: string) {
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws", linearOrganizationId: "org", name: "Workspace", createdAt: 0 }),
  );
  await putWorkspaceUser(db, {
    id: "me",
    linearUserId: "linear-me",
    name: "me",
    email: "me@example.invalid",
  });
  await syncWorkspaceMember(db, {
    workspaceId: "ws",
    userId: "me",
    role: "admin",
    active: true,
    teamIds: ["team"],
    now: 0,
  });
  await addRunner(db, "runner-1", START);
  const item = await insertQueuedItem(db, { id: "cli", now: START, sessionKey: "session" });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ linearIdentifier: "DEP-12", ownerUserId: "me" })
      .where(eq(q.t.workItem.id, "cli")),
  );
  await ensureLinearSession(db, {
    sessionId: "session",
    issueId: item.linearIssueId,
    organizationId: "org",
    creatorId: "linear-me",
    now: START,
  });
  await recordLinearInstallation(db, {
    sessionId: "session",
    organizationId: "org",
    oauthClientId: "client",
    appUserId: "app",
    teamId: "team",
    observedAtMs: 0,
  });
  await bindLinearSessionTask(db, "session", item.delegationId);
  await bindWorkItemRepository(db, "cli", {
    owner: "acme",
    repo: "cli",
    remoteUrl: policyFixtureRepo(root),
  });
}

async function addRunner(db: Db, id: string, seenAt: number) {
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        isolation: "issue_vm",
        id,
        workspaceId: "ws",
        ownerUserId: "me",
        name: id,
        status: "active",
        createdAt: 0,
        lastSeenAt: seenAt,
      }),
    (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: id, capacity: 1 }),
    (q) =>
      q.orm
        .insert(q.t.runnerAgentPolicy)
        .values(["claude", "codex"].map((agent) => ({ runnerId: id, agent }))),
  );
  await bindFixtureAccounts(db, id);
}

function orchestrator(db: Db, clock: FakeClock) {
  const unexpectedAgent = async () => {
    throw new Error("The question should precede agent execution");
  };
  return new Orchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    admission: workspaceAdmission(db),
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: tempHome(),
    scheduling: async () => ({}),
    remoteExecution: {
      dispatchOnAssignment: true,
      agentForItem: () => unexpectedAgent,
      agentForSession: () => unexpectedAgent,
    },
    ownerHasRunner: (q, itemId, use, now) =>
      itemOwnerHasEligibleRunnerSteps(q, { itemId, ...use, now }),
    runnerSetupNeed: async (itemId, use, now) =>
      db.run((q) => itemOwnerRunnerSetupNeedSteps(q, { itemId, ...use, now })),
    eligibleRunner: async (itemId, use, now) =>
      db.run((q) => itemOwnerEligibleRunnerSteps(q, { itemId, ...use, now })),
  });
}

async function startJobs(db: Db): Promise<number> {
  return (await listJobs(db)).filter(
    (job) =>
      (job.queue === JOB_KIND.start || job.queue === JOB_KIND.resume) &&
      (job.status === "pending" || job.status === "running") &&
      (job.payload as { itemId?: string }).itemId === "cli",
  ).length;
}

async function withPaws(
  run: (input: { db: Db; clock: FakeClock; paws: Orchestrator }) => Promise<void>,
) {
  const { db, close } = await tempStore();
  const clock = new FakeClock(START);
  const paws = orchestrator(db, clock);
  try {
    await workspace(db, tempHome());
    await run({ db, clock, paws });
  } finally {
    await paws.shutdown();
    await close();
  }
}

for (const answer of ["Stop", "Retry"]) {
  test("an error before the first run waits for " + answer, async () => {
    await withPaws(async ({ db, clock, paws }) => {
      const item = await getWorkItem(db, "cli");
      if (!item) throw new Error("Missing queued item");
      expect(await paws["askUnchangingError"](item, "Sign in first.")).toBe(true);
      const question = await findOpenQuestion(db, item.sessionId);
      if (!question) throw new Error("Missing sign-in question");
      expect(await getWorkItem(db, item.id)).toMatchObject({
        state: "awaiting_input",
        currentRunId: null,
      });
      for (let tick = 0; tick < 10; tick++) {
        clock.advance(30_000);
        await paws.reconcileExecution();
        expect(await startJobs(db)).toBe(0);
      }
      expect(
        await paws.answerFromPaws({
          questionId: question.id,
          answer,
          answeredBy: "me",
          answeredByName: "me",
        }),
      ).toBe("answered");
      expect((await getWorkItem(db, item.id))?.state).toBe(
        answer === "Stop" ? "cancelled" : "queued",
      );
      expect(await startJobs(db)).toBe(answer === "Stop" ? 0 : 1);
    });
  });
}
