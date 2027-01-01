import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { FakeClock, repositoryIdOf } from "../src/core";
import {
  applyWorkItemEvent,
  askWorkSteps,
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  claimNextJobSteps,
  consumeWorkspaceBootstrap,
  EXECUTION_QUEUE,
  executionSteps,
  getWorkItem,
  insertQueuedItem,
  putWorkspaceUser,
  recordItemCandidate,
  recordLinearInstallation,
  runnerCancelPendingSteps,
  runnerOccupancySteps,
  workExecutionSteps,
  type Execution,
  type WorkAsk,
} from "../src/db";
import { createRunnerKind, workOnExecution, type RunnerAsk } from "../src/executions";
import { closeoutRunnerWaitSteps } from "../src/loop";
import { createRunnerArtifactStore } from "../src/runner-artifacts";
import { createCheckPlacement } from "../src/runner-backend";
import { createRunnerControl } from "../src/runner-control";
import type { RunnerCommand, RunnerResult } from "../src/runner-protocol";
import { createRunnerPlacement } from "../src/runner-placement";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { serverPostgres, tempStore } from "./pglite";
import { bindFixtureAccounts, offerFixtureModels, seed } from "./pglite-fixtures";

export const HEAD = "b".repeat(40);
export const NEXT_HEAD = "c".repeat(40);
export const BASE = "a".repeat(40);
const LIMIT_MS = 30 * 60_000;
const REPOSITORY = { owner: "acme", repo: "fixture", remoteUrl: "https://github.com/acme/fixture" };

type Command = Extract<RunnerCommand, { type: "checks" }>;
type Taken = Pick<Command, "id" | "runnerId" | "runId" | "generation">;

export const download = { url: "https://example.com/scan", sha256: "a".repeat(64) };

export const scan = {
  type: "checks",
  closeoutRulesFirst: true,
  rulecheckMode: "shadow",
  repository: { baseSha: HEAD, mainSha: BASE, checkoutExclusions: [] },
  tool: { name: "scan", ...download, timeoutSeconds: 600, args: ["--json"] },
} satisfies RunnerAsk["command"];

/* Why: One item in Closeout on its own awake VM. `plane()` is one control plane, and nothing but the database is shared. */
export async function workExecutionFixture(
  connections = 1,
  checks: Partial<NonNullable<Parameters<typeof createRunnerKind>[0]["repositoryChecks"]>> = {},
  issueVm?: Parameters<typeof createRunnerKind>[0]["issueVm"],
) {
  const root = mkdtempSync(join(tmpdir(), "paws-work-execution-"));
  const server = process.env.PAWS_TEST_DATABASE_URL;
  const opened = server
    ? await serverPostgres(server, connections).then(({ store, close }) => ({ db: store, close }))
    : await tempStore();
  const { db } = opened;
  const clock = new FakeClock(Date.now());
  const now = () => clock.now();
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
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now())),
    now: now(),
  });
  const repository = repositoryIdOf(REPOSITORY);
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId: workspace.id, repository, teamId: "team" }),
  );
  const control = createRunnerControl({ store: db, disconnect() {}, now });

  async function addRunner(name: string) {
    const by = {
      workspaceId: workspace.id,
      userId,
      role: "admin" as const,
      authenticatedAt: now(),
      teamIds: [],
    };
    const { token } = await control.createEnrollment(by, { name });
    const { runnerId } = await control.enroll({ name, token });
    await seed(db, (q) =>
      q.orm
        .update(q.t.runner)
        .set({ status: "active", isolation: "issue_vm", lastSeenAt: now() + 24 * 60 * 60_000 })
        .where(eq(q.t.runner.id, runnerId)),
    );
    return runnerId;
  }

  async function addItem(id: string, runnerId: string) {
    const item = await insertQueuedItem(db, { id, now: now(), sessionKey: `session-${id}` });
    const { run } = await beginImplementRun(db, item.id, now());
    await recordLinearInstallation(db, {
      organizationId: "org",
      oauthClientId: "app",
      appUserId: "app-user",
      sessionId: item.sessionKey!,
      teamId: "team",
      observedAtMs: now(),
    });
    await bindLinearSessionTask(db, item.sessionKey!, item.delegationId, { actorId: "owner" });
    await bindWorkItemRepository(db, item.id, REPOSITORY);
    await applyWorkItemEvent(db, item.id, "turn_ended");
    await recordItemCandidate(db, {
      itemId: item.id,
      sha: HEAD,
      branch: `paws/${id}`,
      recordedAt: now(),
    });
    await seed(db, (q) =>
      q.orm.insert(q.t.issueVm).values({
        ...{ id: `vm-${id}`, workspaceId: workspace.id, itemId: item.id, memberUserId: userId },
        ...{ provider: "fixture", runnerId, state: "awake", createdAt: now(), stateAt: now() },
      }),
    );
    return { item, run };
  }

  const runnerId = await addRunner("vm");
  const { item, run } = await addItem("item", runnerId);

  /* Why: A turn of an agent needs a runner that has the agent and an account that is signed in on it. */
  async function addAgent(agent: string, to = runnerId) {
    await seed(db, (q) => q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId: to, agent }));
    await seed(db, (q) =>
      q.orm.update(q.t.runner).set({ lastSeenAt: now() }).where(eq(q.t.runner.id, to)),
    );
    await bindFixtureAccounts(db, to, agent);
    await offerFixtureModels(db, to, agent, ["model"]);
  }

  function plane(name: string) {
    const work = createRunnerWork({ store: db, eventKey: Buffer.alloc(32, 7), now });
    const placement = createRunnerPlacement({ store: db, now });
    const results = createRunnerResults({
      ...{ store: db, work, now },
      settleTurnSteps: (q, ended) => placement.finishedSteps(q, ended),
    });
    const artifacts = createRunnerArtifactStore({ root: join(root, "files"), work });
    const repositoryChecks = {
      place: createCheckPlacement({ store: db, now }),
      inputs: async () => ({}),
      ...checks,
    };
    const kinds = {
      runner: createRunnerKind({
        ...{ store: db, work: async () => work, placement, repositoryChecks, now },
        waits: closeoutRunnerWaitSteps,
        ...(issueVm && { issueVm }),
      }),
    };
    return {
      ...{ work, results, artifacts, kinds },
      async pass(): Promise<string | null> {
        const job = await db.run((q) =>
          claimNextJobSteps(q, {
            ...{ now: now(), queues: [EXECUTION_QUEUE], leaseMs: 30_000, workerId: name },
          }),
        );
        if (!job) return null;
        await workOnExecution(db, clock, kinds, job, new AbortController().signal);
        return (job.payload as { execution: string }).execution;
      },
    };
  }
  const main = plane("one");

  const read = async (id: string) => (await db.run((q) => executionSteps(q, id))) as Execution;
  const workOf = (executionId: string) =>
    db.run((q) =>
      q.one(q.orm.select().from(q.t.runnerWork).where(eq(q.t.runnerWork.executionId, executionId))),
    );
  const commands = async (of = runnerId) =>
    (await main.work.commands(of)).map(({ payload }) => payload);

  return {
    ...{ db, clock, root, workspaceId: workspace.id, userId, repository },
    ...{ item, run, runnerId, main, plane, addRunner, addAgent, addItem, read, workOf, commands },
    ask(position: number | string, more: Partial<WorkAsk> = {}, itemId = item.id) {
      const input: RunnerAsk = { command: scan };
      return db.transaction((q) =>
        askWorkSteps(
          q,
          {
            ...{ itemId, purpose: "check", base: BASE, head: HEAD, policyDigest: "p" },
            ...{ key: `check:${itemId}:security:h:${position}`, input, allowedBy: null },
            limitMs: LIMIT_MS,
            ...more,
          },
          now(),
        ),
      );
    },
    async command(executionId: string): Promise<Command> {
      const work = await workOf(executionId);
      const of = work?.runnerId ?? runnerId;
      const found = (await commands(of)).find(({ id }) => id === work?.commandId);
      if (found?.type !== "checks") throw new Error("The command was not sent.");
      return found;
    },
    async take(command: Taken, to = command.runnerId) {
      await main.work.acknowledge(to, command.id);
      return main.work.issueGrant({
        ...{ runnerId: to, runId: command.runId, generation: command.generation },
        commandId: command.id,
      });
    },
    submit(command: Command, token: string, more: Partial<RunnerResult> = {}) {
      return main.results.submit({
        ...{ runnerId: command.runnerId, runId: command.runId, generation: command.generation },
        token,
        result: {
          ...{ executionId: workspaceId(), commandId: command.id, role: "implementer" },
          ...{ stopReason: "end_turn", timedOut: false, cancelled: false, authRequired: false },
          agentExited: true,
          ...more,
        },
      });
    },
    confirmStopped({ runId, generation, id }: Taken, of = runnerId) {
      return main.work.heartbeat(of, {}, undefined, undefined, undefined, [
        { runId, generation, commandId: id },
      ]);
    },
    occupied: async (of = runnerId) => await db.run((q) => runnerOccupancySteps(q, of, now())),
    cancelPending: (of = runnerId) => db.run((q) => runnerCancelPendingSteps(q, of)),
    workRow: (id: string) => db.run((q) => workExecutionSteps(q, id)),
    current: async () => (await getWorkItem(db, item.id))!,
    async close() {
      await opened.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
