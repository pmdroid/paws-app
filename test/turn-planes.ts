import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desc, eq } from "drizzle-orm";
import { boundGitHubHost } from "../packages/plugin-github/src/host";
import type { GitHubClient } from "../packages/plugin-github/src/github";
import type { RunAgentOptions } from "../src/acp";
import { JOB_KIND, systemClock } from "../src/core";
import {
  EXECUTION_ENDED_QUEUE,
  JobLoop,
  listJobs,
  listWorkItems,
  OutboxDispatcher,
  type Db,
  type Q,
  type WorkItemRecord,
} from "../src/db";
import { createFakeRepositoryAccess } from "../src/git";
import { createRemoteAgentRunner, type GitHubCommits } from "../src/runner-backend";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerPlacement } from "../src/runner-placement";
import type { RunnerCommand, RunnerEvent, RunnerResult } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork } from "../src/runner-work";
import { dispatch } from "../src/scheduler";
import { workspaceId } from "../src/workspace";
import {
  boundHeartbeat,
  boundPlacementAccounts,
  boundResultSubmissions,
} from "./bound-runner-account";
import { fixtureRepositoryConfig } from "./fixture-agents";
import { forGitHub } from "./github-repository";
import { writeFixturePolicy } from "./helpers";
import { tempStore } from "./pglite";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import {
  attachTestWork,
  seedTestWorkspace,
  TEST_STARTER,
  TEST_WORKSPACE,
  type TestIssue,
} from "./start-work";
import { waitFor } from "./wait-for";

const GITHUB_URL = "https://github.com/acme/fixture.git";
const REPOSITORY = { owner: "acme", repo: "fixture", remoteUrl: GITHUB_URL };
type RunCommand = Extract<RunnerCommand, { type: "run" }>;

async function fixtureRepository(root: string) {
  const [source, origin] = [join(root, "source"), join(root, "origin.git")];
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
  const git = async (args: string[]) => {
    const child = Bun.spawn(["/usr/bin/git", ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(err);
    return out.trim();
  };
  await git(["init", "-b", "main", source]);
  writeFixturePolicy(source);
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "Fixture"]);
  await git(["clone", "--bare", source, origin]);
  const main = await git(["-C", source, "rev-parse", "HEAD"]);
  writeFileSync(join(source, "feature.txt"), "runner work\n");
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "Runner work"]);
  const candidate = await git(["-C", source, "rev-parse", "HEAD"]);
  await git(["-C", source, "push", "--quiet", origin, "HEAD:refs/heads/runner-work"]);
  return { git, origin, main, candidate };
}

/* Why: Several control planes over one store, each with its own job loop, and the runners are played by the test. */
export async function turnPlanes(names = ["first"]) {
  const root = mkdtempSync(join(tmpdir(), "paws-turn-planes-"));
  const { git, origin, main, candidate } = await fixtureRepository(root);
  const { db, close } = await tempStore();
  await seedTestWorkspace(db, [REPOSITORY]);
  const control = createRunnerControl({ store: db, disconnect() {} });
  const owner = {
    ...{ workspaceId: TEST_WORKSPACE, userId: TEST_STARTER, role: "admin" as const },
    ...{ authenticatedAt: Date.now(), teamIds: [] },
  };
  const runners: string[] = [];
  for (const name of names) {
    const { token } = await control.createEnrollment(owner, { name });
    const { runnerId } = await control.enroll({ name, token });
    await db.run(function* (q) {
      const { runner, runnerAgentPolicy } = q.t;
      yield* q.exec(q.orm.update(runner).set({ status: "active" }).where(eq(runner.id, runnerId)));
      yield* q.exec(q.orm.insert(runnerAgentPolicy).values({ runnerId, agent: "claude" }));
    });
    runners.push(runnerId);
  }
  await boundPlacementAccounts(db);
  const work = createRunnerWork({ store: db, eventKey: Buffer.alloc(32, 7) });
  boundHeartbeat(db, work);
  const results = createRunnerResults({ store: db, work });
  const health = createRunnerHealth({ store: db, work });
  boundResultSubmissions(db, results, health);
  let pushed = false;
  const commits: GitHubCommits = {
    ref: async (name) =>
      name === "refs/heads/main"
        ? main
        : pushed && name.startsWith("refs/heads/paws/")
          ? candidate
          : null,
    commit: async (sha) => ({ subject: "", parents: sha === candidate ? [main] : [] }),
    contains: async (tip, sha) => tip === sha || (tip === candidate && sha === main),
  };
  const client: GitHubClient = {
    request: async ({ path }) =>
      path === "/repos/acme/fixture/git/ref/heads/main"
        ? { status: 200, body: { object: { sha: main, type: "commit" } } }
        : { status: 404, body: { message: "Not Found" } },
  };
  const binding = {
    ...{ appId: "1", installationId: "2", privateKeyPem: "unused", client },
    tokenProvider: { mode: "app" as const, tokenFor: async () => "ghs_test" },
  };
  const issues: TestIssue[] = [
    { id: "issue", identifier: "ENG-1", title: "Write output", description: null },
  ];
  /* Invariant: `readsConfig` runs each time before the plane reads paws.yaml: for a start, and again for its run. */
  async function plane(
    turnOver?: () => Promise<void>,
    readsConfig?: () => Promise<void>,
    hooks: Partial<RunAgentOptions> = {},
    launches: () => void = () => {},
  ) {
    const instanceId = await runnerFixtureInstance(db);
    const jobs = new JobLoop(db, systemClock);
    const backend = createRemoteAgentRunner({
      ...{ store: db, work, results, health, instanceId },
      placement: createRunnerPlacement({ store: db }),
      storedCandidates: () => commits,
      async fetchCandidate() {
        throw new Error("Stored candidates never import into a mirror");
      },
      checkpointBot: async () => ({
        ...{ login: "paws[bot]", name: "Paws", email: "1+paws[bot]@users.noreply.github.com" },
      }),
    });
    const orchestrator = attachTestWork({
      ...{ store: db, jobs, outbox: new OutboxDispatcher(db, systemClock), clock: systemClock },
      ...{ pawsRoot: join(root, crypto.randomUUID()), home: root, issues, instanceId },
      repositories: [REPOSITORY],
      scheduling: async () => ({}),
      readRepositoryConfig: async (mirror, commit) => {
        await readsConfig?.();
        return await fixtureRepositoryConfig(mirror, commit);
      },
      githubMirrors: false,
      githubForRepository: forGitHub(() => binding),
      codeHostForRepository: () =>
        boundGitHubHost(binding, createFakeRepositoryAccess({ "acme/fixture": origin })),
      reviewRequirements: async () => ({ ok: true, items: [] }),
      launch: () => {
        launches();
        return { command: "/forbidden-local-agent", args: [] };
      },
      remoteExecution: {
        agentForItem: (itemId) => (options) =>
          backend.forItem(itemId)({
            ...options,
            networkGit: git,
            ...(turnOver && { turnOver }),
            ...hooks,
          }),
        cancelItem: backend.cancelItem,
      },
    });
    const turnJobs = [JOB_KIND.start, JOB_KIND.resume, EXECUTION_ENDED_QUEUE];
    return { instanceId, orchestrator, look: () => jobs.tick(turnJobs) };
  }
  const first = await plane();
  const seen = new Set<string>();
  const sent: { runnerId: string; command: RunCommand }[] = [];
  /* Invariant: Answers what a runner answers by itself. The turns are left to the test. */
  async function runnersOnce() {
    for (const runnerId of runners) {
      await work.heartbeat(runnerId);
      for (const envelope of await work.commands(runnerId)) {
        const command = envelope.payload as RunnerCommand;
        if (seen.has(command.id)) continue;
        seen.add(command.id);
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
        if (command.type === "run") sent.push({ runnerId, command });
      }
    }
  }
  const until = async (done: () => Promise<boolean> | boolean, what: string) => {
    await waitFor(
      async () => {
        await runnersOnce();
        return await done();
      },
      {
        ...{ what, timeoutMs: 20_000 },
        observe: async () => (await listJobs(db)).map(({ queue, status }) => [queue, status]),
      },
    );
  };
  const access = async ({ runnerId, command }: (typeof sent)[number]) => {
    const { runId, generation, id: commandId } = command;
    const { token } = await work.issueGrant({ runnerId, runId, commandId, generation });
    return { runnerId, runId, generation, token };
  };
  return {
    ...{ db, work, runners, sent, candidate, first, plane, until },
    checkSignIn: (runnerId: string) =>
      health.request(owner, runnerId, { type: "login_check", agent: "claude" }),
    item: async (): Promise<WorkItemRecord> => (await listWorkItems(db))[0]!,
    /* Invariant: Looks with this control plane until the runner has the next turn and the job of the item sleeps. */
    async turn(by: Awaited<ReturnType<typeof plane>>) {
      const before = sent.length;
      let looking: Promise<unknown> | undefined;
      await until(async () => {
        looking ??= by.look().finally(() => (looking = undefined));
        return sent.length > before && (await follower(db)) !== undefined;
      }, "the next turn");
      await looking;
      return sent.at(-1)!;
    },
    async start() {
      await first.orchestrator.startIssue();
      await dispatch(db, { now: Date.now() });
    },
    async say(turn: (typeof sent)[number], sequence: number, event: RunnerEvent) {
      await work.event({ ...(await access(turn)), sequence, event });
    },
    async answer(turn: (typeof sent)[number], result: Partial<RunnerResult> = {}) {
      pushed ||= result.candidateSha !== undefined;
      return await results.submit({
        ...(await access(turn)),
        result: { ...receipt(turn.command), ...result },
      });
    },
    turns: () =>
      db.run((q: Q) => {
        const { execution: e, workExecution: w } = q.t;
        return q.all(
          q.orm
            .select({ id: e.id, number: e.number, state: e.state, input: e.input })
            .from(e)
            .innerJoin(w, eq(w.executionId, e.id))
            .where(eq(w.purpose, "implement"))
            .orderBy(desc(e.number)),
        );
      }),
    /* Invariant: Paws told a runner to stop its turn. */
    cancelled: async () =>
      (await db.run((q) => q.all(q.orm.select().from(q.t.runnerCommand)))).some(
        ({ kind }) => kind === "cancel",
      ),
    async close() {
      await close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/* Invariant: The sleeping job of the item that follows the open turn. */
export async function follower(db: Db) {
  return (await listJobs(db)).find(
    (job) => job.status === "pending" && (job.payload as { follows?: unknown } | null)?.follows,
  );
}

function receipt(command: RunnerCommand) {
  return {
    ...{ executionId: workspaceId(), commandId: command.id, role: "implementer" as const },
    ...{ stopReason: "end_turn" as const, timedOut: false, cancelled: false },
    ...{ authRequired: false, agentExited: true },
    identity: {
      session: `session-${command.id}`,
      model: "fixture-implement-model",
      provider: "fixture",
    },
  };
}
