import { writeFileSync } from "node:fs";
import { expect } from "bun:test";
import path from "node:path";
import { createFakeGitHub } from "../packages/plugin-github/src/github";
import type { FakeScript } from "../src/acp/testing/script";
import type { Clock } from "../src/core";
import {
  FLOW_QUEUE,
  getWorkItem,
  JobLoop,
  newestFlowSteps,
  nextClaimableRunAtSteps,
  OutboxDispatcher,
  submitCommandSteps,
} from "../src/db";
import { deliveryKinds, type OrchestratorOptions } from "../src/loop";
import { registerExecutions } from "../src/executions";
import type { CodeHost } from "../src/plugins";
import { startWorkFromIssue } from "../src/work-start";
import { createWorkflows, type WorkflowOptions } from "../src/workflows";
import type { Definition } from "../src/workflows/definition";
import { decide, personSteps } from "../src/workflows/runner";
import { emptyReview, githubClient, repoLayout, tickWithRestartsPg, writeOk } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { flowFile, issue, labelled } from "./issue-flow-world";
import { WHOLE } from "./flow-run";
import { forGitHub } from "./github-repository";
import { exec, fakeAgent, PRIVATE_KEY, publicationGitExec } from "./loop-e2e-support";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { attachTestWork, seedTestWorkspace, TEST_STARTER, TEST_WORKSPACE } from "./start-work";
import { dying } from "./stopping-store";
import { waitFor } from "./wait-for";

const REPOSITORY = { owner: "pmdroid", repo: "paws-demo" };
export const LABEL = "ask after";

/* Invariant: What happens outside Paws, in the order of an issue. Each can come right before or right after the moment
 * that a control plane stops.
 */
export const MOMENTS = [
  "the agent works",
  "the review runs",
  "before the push",
  "after the push",
  "before the pull request",
  "after the pull request",
  "before the merge",
  "after the merge",
] as const;
export type Moment = (typeof MOMENTS)[number];

/* Why: After a stop Paws knows its own pull request by the account that opened it. */
const withBot = (repository: ReturnType<ReturnType<typeof forGitHub>>) => {
  if (!repository) return null;
  const host = { ...repository.host, bot };
  return { ...repository, host };
};
const bot: CodeHost["bot"] = async () => ({
  ...{
    state: "ready" as const,
    value: { login: "paws[bot]", name: "Paws", email: "paws@example.com" },
  },
});

type Launch = Parameters<NonNullable<OrchestratorOptions["launch"]>>[0];
export type World = Awaited<ReturnType<typeof issueToMergeWorld>>;

/* Invariant: A real Git repository, real processes for the agents and the real services of Paws on one database. GitHub
 * and what the agents say are pretended. As many control planes as a test wants come one after another.
 */
export async function issueToMergeWorld(
  scripts: (launch: Launch, count: number) => FakeScript["steps"] | null = () => null,
) {
  const layout = await repoLayout("paws-issue-to-merge-");
  const { db, close } = await tempStore();
  let ahead = 0;
  const clock: Clock = {
    now: () => Date.now() + ahead,
    mono: () => Math.floor(performance.now()) + ahead,
  };
  const github = createFakeGitHub();
  const client = githubClient(layout.bare, github);
  const launches: { purpose: string; plane: number; at: number }[] = [];
  const pushed: string[] = [];
  let planes = 0;
  type Act = { press?: true; dies?: true };
  /* Why: What happens the next time that this moment comes, after it was left alone so many times. */
  let next: { moment: Moment; skip: number; act: Act } | null = null;
  const binding = { ...REPOSITORY, remoteUrl: layout.bare };
  await seedTestWorkspace(db, [binding]);
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workflowSource)
      .values({ workspaceId: TEST_WORKSPACE, repository: "pmdroid/configuration" }),
  );

  async function plane() {
    const number = ++planes;
    const weak = dying(db, Number.POSITIVE_INFINITY);
    let dead = false;
    /* Why: It may be stuck outside, with no call to the database that would notice the stop. */
    const gone = Promise.withResolvers<"stopped">();
    const orStopped = <T>(work: Promise<T>) => Promise.race([weak.orStopped(work), gone.promise]);
    /* Why: A control plane that is gone gets no answer and does nothing more, whatever it had begun. */
    const at = (moment: Moment) => {
      if (next?.moment === moment && !dead && next.skip-- === 0) {
        const { act } = next;
        next = null;
        const pressed = act.press && world.stop();
        if (!act.dies) return pressed;
        dead = true;
        weak.stopNow();
        gone.resolve("stopped");
      }
      return dead ? new Promise<never>(() => {}) : null;
    };
    const workflows = createWorkflows({
      ...{ store: weak.db, clock },
      readFolder: async () => ({
        ...{ ok: true as const, commit: "c".repeat(40) },
        files: Object.entries({ default: flowFile("default"), "ask-after": WHOLE }).map(
          ([name, text]) => ({ path: `.paws/workflows/${name}.yaml`, object: name, text }),
        ),
      }),
      readMerge: (itemId) => orchestrator.readMerge(itemId),
      sourceOf: () => null,
      own: { list: () => [] } as unknown as WorkflowOptions["own"],
      helper: {} as WorkflowOptions["helper"],
      machines: {} as WorkflowOptions["machines"],
    });
    const jobs = new JobLoop(weak.db, clock, { workerId: `plane-${number}` });
    const outbox = new OutboxDispatcher(weak.db, clock);
    const signedIn = forGitHub(() => ({
      ...{ appId: "1", installationId: "2", privateKeyPem: PRIVATE_KEY },
      client: {
        async request(req) {
          const what =
            req.method === "POST" && req.path.endsWith("/pulls")
              ? "pull request"
              : req.method === "PUT" && req.path.endsWith("/merge")
                ? "merge"
                : null;
          if (what) await at(`before the ${what}`);
          const came = await client.request(req);
          if (what) await at(`after the ${what}`);
          return came;
        },
      },
    }));
    const orchestrator = attachTestWork({
      ...{ store: weak.db, admission: workspaceAdmission(weak.db), jobs, outbox, clock },
      ...{ pawsRoot: layout.pawsRoot, home: layout.home, repositories: [binding] },
      async publicationGitExec(args, options) {
        if (!args.includes("push")) return publicationGitExec(args, options);
        await at("before the push");
        const came = await publicationGitExec(args, options);
        pushed.push(args.at(-1)!);
        await at("after the push");
        return came;
      },
      githubForRepository: (repository) => withBot(signedIn(repository)),
      launch(input) {
        launches.push({ purpose: input.purpose ?? "", plane: number, at: clock.now() });
        const review = input.role === "reviewer";
        if (input.purpose === "review") void at("the review runs");
        if (input.purpose === "implement") void at("the agent works");
        const count = launches.filter(({ purpose }) => purpose === input.purpose).length;
        const steps =
          scripts(input, count) ??
          (review ? emptyReview().steps : [writeOk(input.worktree), { type: "end" as const }]);
        const script = path.join(layout.root, `script-${launches.length}.json`);
        const model = review ? "test-codex-model" : "test-claude-model";
        writeFileSync(script, JSON.stringify({ model, steps }));
        const result = path.join(layout.root, `result-${launches.length}.json`);
        return { command: process.execPath, args: [fakeAgent, result, script], env: process.env };
      },
    });
    const hostOf = (repository: string) => orchestrator.hostOf(repository);
    const kinds = {
      ...workflows.kinds,
      ...deliveryKinds({ store: weak.db, hostOf, now: () => clock.now() }),
    };
    await registerExecutions(weak.db, jobs, clock, kinds, new AbortController().signal);
    jobs.register(FLOW_QUEUE, (job) => workflows.follow((job.payload as { run: string }).run));
    return {
      ...{ orchestrator, workflows, jobs },
      dead: () => dead,
      tick: async () => {
        const job = await orStopped(tickWithRestartsPg(jobs, orchestrator, weak.db));
        if (job !== null) return;
        await orStopped(outbox.tick());
        /* Why: The recurring job of the running service. */
        await orStopped(orchestrator.reconcileExecution());
        const due = dead ? null : await db.run((q) => nextClaimableRunAtSteps(q));
        /* Why: Nobody waits for real until Paws looks again. */
        if (due !== null) ahead += Math.max(0, due - clock.now());
      },
    };
  }
  let now = await plane();
  await now.workflows.read();
  let item = "";
  /* Invariant: However often Paws stopped, one pull request was opened and exactly the commit that passed was merged once. */
  const merged = async () => {
    await world.until(async () => (await world.flow()).state === "done");
    const { acceptedHead, state } = await world.work();
    expect(state).toBe("merged");
    expect(github.opened).toHaveLength(1);
    expect(github.merged.map(({ expectedHeadSha }) => expectedHeadSha)).toEqual([acceptedHead!]);
  };
  const flow = async () => (await db.run((q) => newestFlowSteps<Definition>(q, item)))!;
  const world = {
    ...{ db, github, launches, pushed, clock, flow, merged },
    planes: () => planes,
    plane: () => now,
    work: async () => (await getWorkItem(db, item))!,
    stopAt: (moment: Moment, skip = 0) => void (next = { moment, skip, act: { dies: true } }),
    pressStopAt: (moment: Moment, act: Omit<Act, "press"> = {}) =>
      void (next = { moment, skip: 0, act: { press: true, ...act } }),
    /* Why: As the Stop button of the dashboard does it. Nobody waits here until the agent is gone. */
    async stop() {
      const command = { type: "stop", source: "dashboard", itemId: item } as const;
      const { applied } = await db.transaction((q) =>
        submitCommandSteps(
          ...([q, { ...command, requestedAt: clock.now() }, () => {}, () => {}] as const),
        ),
      );
      void now.orchestrator.interruptItem(item);
      return applied;
    },
    /* Why: What the one that is gone held comes free once its leases are over. */
    async another(after = 120_000) {
      ahead += after;
      now = await plane();
    },
    async hand(labels: string[] = []) {
      const came = await startWorkFromIssue(
        db,
        issue("ENG-7", {
          ...labelled("ENG-7", ...labels),
          repository: "pmdroid/paws-demo",
          owner: { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER },
        }),
        {
          now: () => clock.now(),
          workUrl: (id: string) => `https://paws.test/issues/${id}`,
          flowsUrl: () => "https://paws.test/workflows",
        },
      );
      const [{ id }] = (await db.run((q) =>
        q.all(q.orm.select({ id: q.t.workItem.id }).from(q.t.workItem)),
      )) as [{ id: string }];
      item = id;
      return came;
    },
    async answer(name: string, choice = "go") {
      const { id: runId, revision, steps, definition } = await flow();
      const context = await now.workflows.contextOf(TEST_WORKSPACE);
      const who = { workspaceId: TEST_WORKSPACE, runId, by: TEST_STARTER, seen: revision };
      const value = steps[definition.steps[name]!.takes.show as string]!.gives;
      const told = decide(context, name, TEST_STARTER, { choice, value });
      return db.transaction((q) => personSteps(q, context, who, told));
    },
    /* Invariant: Goes on until this is so. A control plane that stopped is followed by another one. */
    until: (what: () => Promise<boolean>) =>
      waitFor(
        async () => {
          await now.tick();
          if (now.dead()) await world.another();
          return (await what()) || undefined;
        },
        {
          /* Why: A whole piece of work with nine turns takes 20 seconds on CI and more when it is busy. This ends before the 60 seconds of a test, so that a failure still shows where the work was. */
          timeoutMs: 55_000,
          observe: async () => ({ planes, launches, steps: (await flow()).steps }),
        },
      ),
    /* Why: What is on the main branch of the repository in the end. */
    file: async (name: string) =>
      (await exec("git", ["--git-dir", layout.bare, "show", `main:${name}`])).stdout,
    stateOf: async (step: string) => (await flow()).steps[step]!.state as string,
    async end() {
      await now.orchestrator.shutdown().catch(() => undefined);
      await close();
      await layout.cleanup();
    },
  };
  return world;
}
