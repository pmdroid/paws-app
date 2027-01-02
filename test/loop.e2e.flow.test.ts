import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { createFakeGitHub } from "../packages/plugin-github/src/github";
import { systemClock } from "../src/core";
import {
  FLOW_QUEUE,
  getWorkItem,
  JobLoop,
  mergeWaitsSteps,
  newestFlowSteps,
  OutboxDispatcher,
} from "../src/db";
import { createWorkflows, type WorkflowOptions } from "../src/workflows";
import type { Definition } from "../src/workflows/definition";
import { decide, personSteps } from "../src/workflows/runner";
import { emptyReview, githubClient, repoLayout, tickWithRestartsPg, writeOk } from "./e2e-harness";
import { WHOLE } from "./flow-run";
import { workspaceAdmission } from "./fake-workspace";
import { forGitHub } from "./github-repository";
import { fakeAgent, PRIVATE_KEY, publicationGitExec } from "./loop-e2e-support";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { attachTestWork, seedTestWorkspace, TEST_STARTER, TEST_WORKSPACE } from "./start-work";
import { waitFor } from "./wait-for";

test("from the agent to the merge, a person says yes to the commit and then to the pull request", async () => {
  const layout = await repoLayout("paws-flow-");
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const github = createFakeGitHub();
  await seedTestWorkspace(db);
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workflowSource)
      .values({ workspaceId: TEST_WORKSPACE, repository: "pmdroid/paws-demo" }),
  );
  const text = WHOLE.replace(/ {4}with: { label: .*\n/, "");
  const workflows = createWorkflows({
    ...{ store: db, clock: systemClock, readMerge: async () => null },
    readFolder: async () => ({
      ...{ ok: true as const, commit: "c".repeat(40) },
      files: [{ path: ".paws/workflows/default.yaml", object: "1", text }],
    }),
    sourceOf: () => null,
    own: { list: () => [] } as unknown as WorkflowOptions["own"],
    helper: {} as WorkflowOptions["helper"],
    machines: {} as WorkflowOptions["machines"],
  });
  await workflows.read();
  let launches = 0;
  const orchestrator = attachTestWork({
    store: db,
    issues: [{ id: "flow", identifier: "ENG-7", title: "Write ok.txt", description: null }],
    admission: workspaceAdmission(db),
    jobs,
    outbox: new OutboxDispatcher(db, systemClock),
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    publicationGitExec,
    githubForRepository: forGitHub(() => ({
      ...{ appId: "1", installationId: "2", privateKeyPem: PRIVATE_KEY },
      client: githubClient(layout.bare, github),
    })),
    launch(input) {
      const script = path.join(layout.root, `flow-${++launches}.json`);
      const review = input.role === "reviewer";
      const steps = review ? emptyReview().steps : [writeOk(input.worktree), { type: "end" }];
      const model = review ? "test-codex-model" : "test-claude-model";
      writeFileSync(script, JSON.stringify({ model, steps }));
      const result = path.join(layout.root, `result-${launches}.json`);
      return { command: process.execPath, args: [fakeAgent, result, script], env: process.env };
    },
  });
  try {
    const { id } = await orchestrator.startIssue("flow");
    jobs.register(FLOW_QUEUE, (job) => workflows.follow((job.payload as { run: string }).run));
    const flow = async () => (await db.run((q) => newestFlowSteps<Definition>(q, id)))!;
    const answer = async (name: string, show: string) => {
      const { id: runId, revision, steps } = await flow();
      const context = await workflows.contextOf(TEST_WORKSPACE);
      const who = { workspaceId: TEST_WORKSPACE, runId, by: TEST_STARTER, seen: revision };
      const said = { choice: "go", value: steps[show]!.gives };
      const told = decide(context, name, TEST_STARTER, said);
      return db.transaction((q) => personSteps(q, context, who, told));
    };
    const until = (what: () => Promise<boolean>) =>
      waitFor(
        async () => {
          await tickWithRestartsPg(jobs, orchestrator, db);
          return (await what()) || undefined;
        },
        { timeoutMs: 30_000, observe: async () => (await flow()).steps },
      );
    const step = async (name: string) => (await flow()).steps[name]!;
    const line = async () => (await db.run((q) => mergeWaitsSteps(q, [id]))).get(id)?.line;

    await until(async () => (await line())?.includes("person to decide") ?? false);
    const { acceptedHead } = (await getWorkItem(db, id))!;
    expect(await step("ok")).toEqual({ state: "asking" });
    expect((await step("closeout")).gives).toMatchObject({
      ...{ repository: "pmdroid/paws-demo", commit: acceptedHead },
    });
    expect(github.opened).toEqual([]);

    expect(await answer("ok", "closeout")).toEqual({ kind: "saved" });
    await until(async () => (await step("land")).state === "asking");
    expect(github.opened).toHaveLength(1);
    expect((await step("pr")).gives).toMatchObject({ commit: acceptedHead });
    await until(async () => (await line())?.includes("person to decide") ?? false);
    expect(github.merged).toEqual([]);

    expect(await answer("land", "pr")).toEqual({ kind: "saved" });
    await until(async () => (await getWorkItem(db, id))?.state === "merged");
    expect(github.merged.map(({ expectedHeadSha }) => expectedHeadSha)).toEqual([acceptedHead!]);
    await until(async () => (await flow()).state === "done");
    expect((await step("merge")).state).toBe("done");
  } finally {
    await orchestrator.shutdown();
    await close();
    await layout.cleanup();
  }
}, 120_000);
