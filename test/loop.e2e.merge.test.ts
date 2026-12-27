import {
  askedQuestions,
  attachTestWork,
  postedTexts,
  TEST_STARTER,
  type TestIssue,
} from "./start-work";
import { existsSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

import path from "node:path";

import { expect, spyOn, test } from "bun:test";

import * as acp from "../src/acp";

import { worktreePath } from "../src/acp";
import type { FakeScript } from "../src/acp/testing/script";
import { createCloseoutGate } from "../src/closeout";

import { JOB_KIND, systemClock } from "../src/core";
import {
  JobLoop,
  listWorkItems,
  OutboxDispatcher,
  getWorkItem,
  getConfirmedRemoteMerge,
  enqueueJob,
  enqueueJobOnce,
  saveCheckpoint,
  listJobs,
  listOpenPolicyBlocks,
  submitCommand,
  workItemFilesSteps,
} from "../src/db";
import { createFakeGitHub, fakeMergeReadiness } from "../packages/plugin-github/src/github";
import { getQuestion } from "../src/questions";

import { itemPathId, type AgentLaunch } from "../src/loop";
import {
  emptyReview,
  githubClient,
  isMergeReadiness,
  repoLayout,
  stateOfPg as stateOf,
  tickWithRestartsPg as tickWithRestarts,
  writeOk,
} from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import {
  exec,
  fakeAgent,
  PRIVATE_KEY,
  publicationGitExec,
  runGitHubQueue,
  runCiFix,
  commitOnMain,
  write,
  pendingJobs,
  wakeJobs,
  cancelPendingJobs,
  reopenable,
  settled,
  branchOf,
  debug,
  PRE_EXISTING_P1,
  BELOW_FAIL_ON_P2,
} from "./loop-e2e-support";
import { forGitHub } from "./github-repository";

test("Closeout retries when main regains a policy lost during the turn", async () => {
  const layout = await repoLayout("paws-no-policy-");
  const seed = path.join(layout.root, "seed");
  const { db, close } = await tempStore();
  const issues: TestIssue[] = [
    {
      id: "no-policy",
      identifier: "ENG-975",
      title: "Write ok.txt",
      description: null,
    },
  ];
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  let launches = 0;
  const orchestrator = attachTestWork({
    store: db,
    issues,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    publicationGitExec,
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client: githubClient(layout.bare, github),
    })),
    closeoutGate(options) {
      const gate = createCloseoutGate(options);
      return {
        ...gate,
        run: async (input) => {
          if (!existsSync(path.join(seed, ".agents/closeout.yaml"))) return gate.run(input);
          await exec("git", ["-C", seed, "rm", ".agents/closeout.yaml"]);
          await exec("git", ["-C", seed, "commit", "-m", "remove policy"]);
          await exec("git", ["-C", seed, "push", "origin", "HEAD:main"]);
          return gate.run(input);
        },
      };
    },
    launch(input) {
      const script = path.join(layout.root, `no-policy-${++launches}.json`);
      writeFileSync(
        script,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps:
            input.purpose === "review"
              ? emptyReview().steps
              : [writeOk(input.worktree), { type: "end" }],
        }),
      );
      return {
        command: process.execPath,
        args: [fakeAgent, path.join(layout.root, `result-${launches}.json`), script],
        env: process.env,
      };
    },
  });
  try {
    await orchestrator.startIssue("no-policy");
    await tickWithRestarts(jobs, orchestrator, db);
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && (await stateOf(db, "ENG-975")) !== "awaiting_input") {
      await tickWithRestarts(jobs, orchestrator, db);
      await wakeJobs(db, JOB_KIND.merge);
      await Bun.sleep(25);
    }
    expect(await stateOf(db, "ENG-975"), await debug(layout, db)).toBe("awaiting_input");
    expect(github.merged).toHaveLength(0);
    while ((await outbox.tick()).length > 0) await outbox.idle();
    expect(await listOpenPolicyBlocks(db)).toMatchObject([{ cause: "policy_missing" }]);
    await orchestrator.checkPolicyBlocks();
    expect(await stateOf(db, "ENG-975")).toBe("awaiting_input");
    await exec("git", ["-C", seed, "revert", "--no-edit", "HEAD"]);
    await exec("git", ["-C", seed, "push", "origin", "HEAD:main"]);
    await orchestrator.checkPolicyBlocks();
    expect(await stateOf(db, "ENG-975")).toBe("verifying");
  } finally {
    await orchestrator.shutdown();
    await close();
    await layout.cleanup();
  }
}, 120_000);

test("a Closeout policy without a review check never starts the reviewer", async () => {
  const result = await runCiFix({ failRounds: 0, withoutReview: true });
  expect(result.state, result.detail).toBe("merged");
  expect(result.reviewerLaunches, result.detail).toBe(0);
}, 120_000);

test("CI green on the first round merges without a fix round, and no open findings and normal risk add no section and no line", async () => {
  const result = await runCiFix({ failRounds: 0, publicUrl: "https://paws.example" });
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns).toBe(1);
  expect(result.lines).toEqual([]);
  expect(
    result.bodies.filter(
      (body) =>
        body.startsWith("Closeout is checking") ||
        body.startsWith("Closeout: accepted") ||
        body.startsWith("Still working on"),
    ),
    result.detail,
  ).toEqual([]);
  expect(result.questions).toEqual([]);
  expect(result.pullBodies[0]).not.toContain("Open findings");
  const responses = result.activities.filter((activity) => activity.kind === "response");
  expect(responses[0]!.body).toEndWith("Risk: normal — no high-risk path changed");
  expect(responses[1]!.body).toMatch(/^Merged #\d+ into main at [0-9a-f]+\. ENG-94 is Done\.$/);
}, 120_000);

test("a reply with guidance after the last CI fix attempt starts one more fix round", async () => {
  const result = await runCiFix({
    ciFixAttempts: 1,
    failRounds: 2,
    answer: "Pin the clock in the test.",
  });
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns).toBe(3);
  expect(result.questions).toHaveLength(1);
  expect(result.prompts[2]).toContain("Pin the clock in the test.");
  expect(result.prompts[2]).toContain("- test (https://ci.example/1)");
}, 120_000);

test("with the GitHub merge queue order, Paws queues the accepted pull request and GitHub merges it", async () => {
  const result = await runGitHubQueue((queue, pull, round) => {
    if (round === 0) queue.move(pull, 1, "AWAITING_CHECKS");
    else queue.merge(pull);
  });
  expect(
    {
      state: result.state,
      implementRuns: result.implementRuns,
      enqueued: result.enqueued,
      selfMerges: result.selfMerges,
      added: result.summaries.some(
        (line) =>
          line.startsWith("Added ") &&
          line.endsWith(
            "to the GitHub merge queue. Second in the pmdroid/paws-demo GitHub merge queue.",
          ),
      ),
      moved: result.summaries.includes("First in the pmdroid/paws-demo GitHub merge queue."),
      rebaseOrRecheck: result.summaries.some((line) => line.startsWith("Branch updated")),
      queueResponses: result.lines.filter((line) => line.includes("GitHub merge queue")),
      dashboard: result.dashboard,
    },
    result.detail,
  ).toEqual({
    state: "merged",
    implementRuns: 1,
    enqueued: 1,
    selfMerges: 0,
    added: true,
    moved: true,
    rebaseOrRecheck: false,
    queueResponses: [],
    dashboard: [
      "Second in the pmdroid/paws-demo GitHub merge queue.",
      "First in the pmdroid/paws-demo GitHub merge queue.",
    ],
  });
}, 120_000);

test("a reverify after a pushed rebase uses the new main as its base", async () => {
  const identity = {
    GIT_AUTHOR_NAME: "Paws Test",
    GIT_AUTHOR_EMAIL: "paws-test@example.invalid",
    GIT_COMMITTER_NAME: "Paws Test",
    GIT_COMMITTER_EMAIL: "paws-test@example.invalid",
  };
  const previous = Object.fromEntries(Object.keys(identity).map((key) => [key, process.env[key]]));
  Object.assign(process.env, identity);
  const layout = await repoLayout("paws-e2e-");
  const issues: TestIssue[] = [
    {
      id: "rebase-base",
      identifier: "ENG-92",
      title: "Write ok.txt",
      description: null,
    },
  ];
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const client = githubClient(layout.bare, github);
  const seen = { reads: 0 };
  let sequence = 0;
  const orchestrator = attachTestWork({
    store: db,
    issues,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    publicationGitExec,
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client: {
        async request(req) {
          if (!isMergeReadiness(req)) return client.request(req);
          seen.reads += 1;
          const body = fakeMergeReadiness(
            (req.body as { variables: { head: string } }).variables.head,
          );
          body.data.repository.object.statusCheckRollup.contexts.nodes = [
            { name: "ci", conclusion: null },
          ];
          return { status: 200, body };
        },
      },
    })),
    launch(input) {
      sequence += 1;
      const scriptPath = path.join(layout.root, `base-${sequence}.json`);
      const resultPath =
        input.purpose === "implement" ? path.join(layout.root, `base-result-${sequence}.json`) : "";
      const steps: FakeScript["steps"] =
        input.purpose === "implement"
          ? [writeOk(input.worktree), { type: "end" }]
          : emptyReview().steps;
      writeFileSync(
        scriptPath,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps,
        }),
      );
      return {
        command: process.execPath,
        args: [fakeAgent, resultPath, scriptPath],
        env: process.env,
      };
    },
  });
  try {
    await orchestrator.startIssue("rebase-base");
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && (await stateOf(db, "ENG-92")) !== "merge_queue") {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    const before = (await listWorkItems(db)).find((entry) => entry.key === "ENG-92")!;
    await commitOnMain(layout.bare, "side\n", "side.txt");
    const main = (await exec("git", ["--git-dir", layout.bare, "rev-parse", "main"])).stdout.trim();
    while (Date.now() < deadline && seen.reads === 0) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    await saveCheckpoint(db, before.id, before.checkpoint!);
    const reverify = await enqueueJobOnce(db, {
      queue: JOB_KIND.reverify,
      jobKey: "stale-reverify",
      payload: { itemId: before.id },
      now: Date.now(),
    });
    while (
      Date.now() < deadline &&
      !["done", "dead"].includes(
        (await listJobs(db)).find((job) => job.id === reverify)?.status ?? "",
      )
    ) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    const item = (await listWorkItems(db)).find((entry) => entry.id === before.id)!;
    expect(item.checkpoint?.baseSha, await debug(layout, db)).toBe(main);
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}, 120_000);

test("an unreadable CI read retries the merge job and fails the task with the reason on its last attempt", async () => {
  const layout = await repoLayout("paws-e2e-");
  const issues: TestIssue[] = [
    {
      id: "unreadable-ci",
      identifier: "ENG-93",
      title: "Write ok.txt",
      description: null,
    },
  ];
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock, { backoffBaseMs: 10 });
  const outbox = new OutboxDispatcher(db, systemClock);
  const client = githubClient(layout.bare, createFakeGitHub());
  let reads = 0;
  let sequence = 0;
  const realSetTimeout = globalThis.setTimeout;
  const quickReadRetries = spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: () => void,
    ms?: number,
  ) => realSetTimeout(handler, ms === 10_000 ? 1 : ms)) as unknown as typeof setTimeout);
  const orchestrator = attachTestWork({
    store: db,
    issues,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    retryBaseMs: 10,
    publicationGitExec,
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client: {
        async request(req) {
          if (!isMergeReadiness(req)) return client.request(req);
          reads += 1;
          return { status: 502, body: {} };
        },
      },
    })),
    launch(input) {
      sequence += 1;
      const scriptPath = path.join(layout.root, `unreadable-${sequence}.json`);
      const steps: FakeScript["steps"] =
        input.purpose === "implement"
          ? [writeOk(input.worktree), { type: "end" }]
          : emptyReview().steps;
      writeFileSync(
        scriptPath,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps,
        }),
      );
      return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
    },
  });
  try {
    await orchestrator.startIssue("unreadable-ci");
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !(await settled(db, "ENG-93"))) {
      await write(db, (q) =>
        q.orm.update(q.t.job).set({ maxAttempts: 2 }).where(pendingJobs(q, JOB_KIND.merge)),
      );
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) {
        await outbox.tick();
        await Bun.sleep(25);
      }
    }
    while ((await outbox.tick()).length > 0) await outbox.idle();
    expect(await stateOf(db, "ENG-93"), await debug(layout, db)).toBe("failed");
    // Why: Both attempts read GitHub, and each asks a small number of times before it gives up.
    expect(reads, await debug(layout, db)).toBeGreaterThanOrEqual(6);
    expect(reads, await debug(layout, db)).toBeLessThanOrEqual(14);
    expect(
      (await postedTexts(db))
        .filter((update) => update.kind === "error")
        .map((update) => update.body),
    ).toEqual([
      `Stopped after 2 attempts. could not read GitHub CI and review threads. The accepted work is on branch \`${await branchOf(db, "ENG-93")}\`.`,
    ]);
    expect(
      (await listJobs(db)).filter((job) => job.queue === JOB_KIND.merge).map((job) => job.status),
    ).toEqual(["cancelled"]);
  } finally {
    quickReadRetries.mockRestore();
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}, 120_000);

test.each([
  [1, "merges"],
  [Infinity, "fails"],
])(
  "a reverify whose worktree read times out %p time(s) is retried and %s",
  async (timeouts, outcome) => {
    const layout = await repoLayout("paws-e2e-");
    const issues: TestIssue[] = [
      {
        id: "reverify-timeout",
        identifier: "ENG-94",
        title: "Write ok.txt",
        description: null,
      },
    ];
    const { db, close } = await tempStore();
    const jobs = new JobLoop(db, systemClock, { backoffBaseMs: 10 });
    const outbox = new OutboxDispatcher(db, systemClock);
    const client = githubClient(layout.bare, createFakeGitHub());
    let remaining = 0;
    let sequence = 0;
    const realGit = acp.git;
    const flakyGit = spyOn(acp, "git").mockImplementation(async (args, options) => {
      if (remaining > 0 && args.includes("rev-parse")) {
        remaining -= 1;
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      return realGit(args, options);
    });
    const orchestrator = attachTestWork({
      store: db,
      issues,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      publicationGitExec,
      githubForRepository: forGitHub(() => ({
        appId: "1",
        installationId: "2",
        privateKeyPem: PRIVATE_KEY,
        client,
      })),
      launch(input) {
        sequence += 1;
        const scriptPath = path.join(layout.root, `reverify-${sequence}.json`);
        const steps: FakeScript["steps"] =
          input.purpose === "implement"
            ? [writeOk(input.worktree), { type: "end" }]
            : emptyReview().steps;
        writeFileSync(
          scriptPath,
          JSON.stringify({
            model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
            steps,
          }),
        );
        return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
      },
    });
    try {
      await orchestrator.startIssue("reverify-timeout");
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && (await stateOf(db, "ENG-94")) !== "merge_queue") {
        if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
      }
      const item = (await listWorkItems(db)).find((entry) => entry.key === "ENG-94")!;
      await cancelPendingJobs(db);
      remaining = timeouts;
      await enqueueJob(db, {
        queue: JOB_KIND.reverify,
        payload: { itemId: item.id },
        maxAttempts: 2,
        now: Date.now(),
      });
      while (Date.now() < deadline && !(await settled(db, "ENG-94"))) {
        if ((await tickWithRestarts(jobs, orchestrator, db)) === null) {
          await outbox.tick();
          await Bun.sleep(25);
        }
      }
      while ((await outbox.tick()).length > 0) await outbox.idle();
      expect(await stateOf(db, "ENG-94"), await debug(layout, db)).toBe(
        outcome === "merges" ? "merged" : "failed",
      );
      expect(
        (await postedTexts(db))
          .filter((update) => update.kind === "error")
          .map((update) => update.body),
      ).toEqual(
        outcome === "merges"
          ? []
          : [
              `Stopped after 2 attempts. The operation timed out. The accepted work is on branch \`${await branchOf(db, "ENG-94")}\`.`,
            ],
      );
      expect(
        (await listJobs(db))
          .filter((job) => job.queue === JOB_KIND.reverify)
          .map((job) => job.status),
      ).toEqual([outcome === "merges" ? "done" : "cancelled"]);
    } finally {
      flakyGit.mockRestore();
      await orchestrator.shutdown().catch(() => undefined);
      await close();
      await layout.cleanup();
    }
  },
  120_000,
);

for (const race of ["token", "merge"] as const) {
  test(`Stop during GitHub ${race} publication preserves verified external truth`, async () => {
    const layout = await repoLayout("paws-e2e-");
    const issues: TestIssue[] = [
      {
        id: "publication",
        identifier: "ENG-50",
        title: "Guard publication",
        description: null,
      },
    ];
    const { db, close } = await tempStore();
    const jobs = new JobLoop(db, systemClock);
    const outbox = new OutboxDispatcher(db, systemClock);
    const github = createFakeGitHub();
    const original = githubClient(layout.bare, github);
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let sequence = 0;
    let publishing = false;
    const orchestrator = attachTestWork({
      store: db,
      issues,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      githubForRepository: forGitHub(() => ({
        appId: "1",
        installationId: "2",
        privateKeyPem: PRIVATE_KEY,
        tokenProvider: {
          mode: "token",
          async tokenFor(purpose) {
            if (race === "token" && purpose === "push" && publishing) {
              reached.resolve();
              await release.promise;
            }
            return "synthetic-token";
          },
        },
        client: {
          async request(request) {
            const response = await original.request(request);
            if (race !== "token" && request.method === "PUT") {
              reached.resolve();
              await release.promise;
            }
            return response;
          },
        },
      })),
      launch(input) {
        const script = path.join(layout.root, `publication-${++sequence}.json`);
        writeFileSync(
          script,
          JSON.stringify({
            model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
            steps:
              input.purpose === "review"
                ? emptyReview().steps
                : [writeOk(input.worktree), { type: "end" }],
          }),
        );
        return { command: process.execPath, args: [fakeAgent, "", script], env: process.env };
      },
    });
    try {
      await orchestrator.startIssue("publication");
      await tickWithRestarts(jobs, orchestrator, db);
      const item = (await listWorkItems(db))[0]!;
      expect((await getWorkItem(db, item.id))?.state).toBe("merge_queue");
      publishing = true;
      const publication = tickWithRestarts(jobs, orchestrator, db);
      await reached.promise;
      const stopped = submitCommand(db, orchestrator.bus, {
        type: "stop",
        source: "dashboard",
        itemId: item.id,
        requestedAt: Date.now(),
      }).then(async (result) => {
        if (result.applied) await orchestrator.interruptItem(item.id);
      });
      if (race === "token") {
        for (let i = 0; i < 1_000 && (await getWorkItem(db, item.id))?.state !== "cancelled"; i++)
          await Bun.sleep(1);
        expect((await getWorkItem(db, item.id))?.state).toBe("cancelled");
      } else {
        await stopped;
        expect(await getWorkItem(db, item.id)).toMatchObject({
          state: "merge_queue",
          cancelRequested: false,
        });
      }
      release.resolve();
      await publication;
      await stopped;
      expect((await getWorkItem(db, item.id))?.state).toBe(
        race === "token" ? "cancelled" : "merged",
      );
      if (race === "merge") {
        await wakeJobs(db, JOB_KIND.command);
        await tickWithRestarts(jobs, orchestrator, db);
        const bodies = (await postedTexts(db)).map((post) => post.body);
        expect(bodies.filter((body) => body.includes("was already merged"))).toHaveLength(1);
        expect(bodies.filter((body) => body.startsWith("Merged #"))).toHaveLength(1);
      }
      if (race === "token") {
        expect(github.opened).toEqual([]);
        expect(github.merged).toEqual([]);
        expect(await getConfirmedRemoteMerge(db, item.id)).toBeNull();
      } else {
        expect(github.merged).toHaveLength(1);
        const sha = (
          await exec("git", ["--git-dir", layout.bare, "rev-parse", "main"])
        ).stdout.trim();
        expect(await getConfirmedRemoteMerge(db, item.id)).toMatchObject({
          repositoryOwner: "pmdroid",
          repositoryName: "paws-demo",
          pullNumber: 1,
          mergeSha: sha,
        });
      }
    } finally {
      release.resolve();
      await orchestrator.shutdown();
      await close();
      await layout.cleanup();
    }
  }, 30_000);
}

test("answers, a Paws restart, and a pause keep the work, and it merges with its screenshot", async () => {
  const layout = await repoLayout("paws-e2e-");
  const reopen = await reopenable(layout);
  let { store: db, close } = await reopen();
  const issues: TestIssue[] = [
    {
      id: "issue",
      identifier: "ENG-1",
      title: "Draw the corrected chart",
      description: "Create the chart and its screenshot.",
    },
  ];
  const github = createFakeGitHub();
  let jobs = new JobLoop(db, systemClock);
  let outbox = new OutboxDispatcher(db, systemClock);
  const traces: string[] = [];
  let implementations = 0;
  const implementationTraces: string[] = [];
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAIAAABqhmJGAAADJ0lEQVR42u3csbHCMBBFUbfgjA4oQQGRSlBL1EAHbsKVEUMBJDJivFrOzG3g4T2jH/1lvVwlTdriJ5AAlgSwJIAlgCUBLAlgSQBLAEsCWBLAEsCSAJYEsCSAJYAlASwJYEkASwB/7rHt7/yyEsCSAJYABlgCWBLAkgCWAAZYAlgSwBLA3wIutUnqygsseYEBlgCWBLCydbs/IwQwwAIYYAEMMMACGGCABTDAAAtggAUwwAALYIABFsAASwADLIABBlgAAwywAAZYAAMMsAAGGGABDLAEMMACGGCABTDAAAtggAUwwAALYIABFsAAAyyAARbAAAMsgAEGWAADLAEMsAAGGGABDDDAAjgz4FKbegty2WaelRfY0zTB0+QF9ic0wAADDDDAAAMMsMs2E2ABDDDAAAMMMMAAmwmwXDbAAAMMMMAAAwwwwAC7bDMBFsAAAwwwwAADDDDAAAPsss0EGGCAAQYYYIABBhhgMwGWywYYYIABBhhggAEGGGCXbSbAAhhggAEGGGCAAQYYYIBdtpkAAwwwwAADDDDAAANsJsBy2QADDDDAAE8G2GWbCTDALttMgAF22WamB1xqG1iQTz52lJm5Zx7IC+xpMtMLDLDLNhNgn9xMgAF22WYCDLDLNhNggF22mQD75GYCDLDLNhNggF22mQADbKaZALtsMwEG2GWbCTDALttMgH1yMwEG2GWbCTDALttMgAF22WYC7JObCTDALttMgAF22WYCDLCZZgLsss0EGGCXbSbAALtsMwH2yc0EGGCXbSbAALtsMwEG2GWbCbBPbibAALtsMwEG2GWbCTDAZgIMsMs2E2CAXbaZAHcCLrUNLMgnHzvKzNwzD+QF9jSZ6QUG2GWbCbBPbibAALtsMwEG2GWbCTDALttMgH1yMwEG2GWbCTDALttMgAE200yAXbaZAAPsss0EGGCXbSbAPrmZAAPsss0EGGCXbSbAALtsMwH2yc0EGGCXbSbAsf8nlvQPhQAsaeIXWBLAkgCWAJYEsCSAJQEsASwJYEkASwBLAlgSwJIAlgCWBLAkgCUBLAEsCWBJAEsASwJY0g97Ae4LgLPej1NpAAAAAElFTkSuQmCC";
  const launch: AgentLaunch = (input) => {
    const message = (text: string): FakeScript["steps"][number] => ({
      type: "update",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    });
    const steps: FakeScript["steps"] = input.purpose === "review" ? emptyReview().steps : [];
    if (input.purpose === "implement") {
      implementations++;
      if (input.prompt.includes("Continue the task from its branch."))
        steps.push(
          { type: "fs_write", path: "ok.txt", content: "corrected chart" },
          {
            type: "terminal",
            command: "bun",
            cwd: input.worktree,
            args: ["-e", `await Bun.write('chart.png', Buffer.from('${png}', 'base64'))`],
          },
          {
            type: "publish_artifact",
            path: "chart.png",
            displayName: "chart.png",
            mimeType: "image/png",
          },
          message("Created the corrected chart and screenshot."),
          { type: "end" },
        );
      else if (input.prompt.includes("Use larger labels"))
        steps.push(
          message("The chart color was chosen."),
          { type: "fs_write", path: "before-pause.txt", content: "retained" },
          { type: "hang" },
        );
      else if (input.prompt.includes("Handoff from the previous session."))
        steps.push(
          {
            type: "ask_team",
            question: "How should the chart labels look?",
            options: [
              { label: "Original labels", value: "original" },
              { label: "Compact labels", value: "compact" },
            ],
            context: "Freeform label guidance is also welcome.",
          },
          { type: "end" },
        );
      else
        steps.push(
          { type: "fs_write", path: "before-restart.txt", content: "retained across restart" },
          {
            type: "ask_team",
            question: "Which color should the chart use?",
            options: [
              { label: "Ocean blue", value: "blue" },
              { label: "Leaf green", value: "green" },
            ],
          },
          { type: "end" },
        );
    }
    const script = path.join(layout.root, `acceptance-${traces.length}.json`);
    const result = path.join(layout.root, `acceptance-${traces.length}-result.json`);
    traces.push(result);
    if (input.purpose === "implement") implementationTraces.push(result);
    writeFileSync(
      script,
      JSON.stringify({
        model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
        steps,
      }),
    );
    return { command: process.execPath, args: [fakeAgent, result, script], env: process.env };
  };
  const createOrchestrator = () =>
    attachTestWork({
      store: db,
      issues,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      workFiles: { root: path.join(layout.pawsRoot, "work-files"), secrets: async () => false },
      secretsDir: path.join(layout.pawsRoot, "secrets"),
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      publicationGitExec,
      githubForRepository: forGitHub(() => ({
        appId: "1",
        installationId: "2",
        privateKeyPem: PRIVATE_KEY,
        client: githubClient(layout.bare, github),
      })),
      launch,
    });
  let orchestrator = createOrchestrator();
  const openQuestion = async () =>
    (await askedQuestions(db)).find((question) => question.status === "open");
  const waitFor = async (condition: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 500 && !(await condition()); i++) await Bun.sleep(10);
    expect(
      await condition(),
      (await debug(layout, db)) +
        JSON.stringify({
          implementations,
          traces,
          questions: await askedQuestions(db),
          progress: await postedTexts(db),
        }),
    ).toBe(true);
  };
  let initial: Promise<unknown> | undefined;
  try {
    await orchestrator.startIssue("issue");
    initial = tickWithRestarts(jobs, orchestrator, db);
    await waitFor(async () => (await openQuestion()) !== undefined);
    const first = (await openQuestion())!;
    expect(await orchestrator.answerQuestion("blue")).toBe("answered");
    await initial;
    await tickWithRestarts(jobs, orchestrator, db);
    await waitFor(async () => (await askedQuestions(db)).length === 2);
    expect(await getQuestion(db, first.id)).toMatchObject({
      status: "answered",
      answer: "blue",
      answeredBy: TEST_STARTER,
    });
    expect(github.opened).toHaveLength(0);
    expect((await askedQuestions(db))[0]?.options).toEqual([
      { label: "Ocean blue", value: "blue" },
      { label: "Leaf green", value: "green" },
    ]);
    await orchestrator.shutdown();
    await initial;
    await outbox.idle();
    await close();
    ({ store: db, close } = await reopen());
    jobs = new JobLoop(db, systemClock);
    outbox = new OutboxDispatcher(db, systemClock);
    orchestrator = createOrchestrator();
    expect((await openQuestion())?.options).toEqual([
      { label: "Original labels", value: "original" },
      { label: "Compact labels", value: "compact" },
    ]);
    const recoveredQuestionId = (await openQuestion())!.id;
    expect(await getQuestion(db, first.id)).toMatchObject({
      answer: "blue",
      answeredBy: TEST_STARTER,
    });
    expect(
      await orchestrator.answerFromPaws({
        questionId: first.id,
        answer: "green",
        answeredBy: TEST_STARTER,
        answeredByName: "Ada",
      }),
    ).toBe("rejected");
    expect((await getQuestion(db, first.id))?.answer).toBe("blue");
    expect((await openQuestion())?.id).toBe(recoveredQuestionId);
    expect(await orchestrator.answerQuestion("Use larger labels and keep the blue color.")).toBe(
      "answered",
    );
    expect(await getQuestion(db, recoveredQuestionId)).toMatchObject({
      answer: "Use larger labels and keep the blue color.",
      answeredBy: TEST_STARTER,
      status: "answered",
    });
    initial = tickWithRestarts(jobs, orchestrator, db);
    const task = (await listWorkItems(db))[0]!;
    const workspace = worktreePath(layout.pawsRoot, itemPathId((await getWorkItem(db, task.id))!));
    await waitFor(() => existsSync(path.join(workspace, "before-pause.txt")));
    expect(await orchestrator.pauseItem(task.id)).toBe(true);
    await initial;
    expect(await stateOf(db, "ENG-1")).toBe("paused");
    expect(await orchestrator.resumeItem(task.id)).toBe(true);
    for (let tick = 0; tick < 10 && (await stateOf(db, "ENG-1")) !== "merged"; tick++)
      await tickWithRestarts(jobs, orchestrator, db);
    expect(implementations).toBe(4);
    expect(await askedQuestions(db)).toHaveLength(2);
    expect(
      (await exec("git", ["--git-dir", layout.bare, "show", "main:before-pause.txt"])).stdout,
    ).toBe("retained");
    expect(
      (await exec("git", ["--git-dir", layout.bare, "show", "main:before-restart.txt"])).stdout,
    ).toBe("retained across restart");
    expect(github.opened).toHaveLength(1);
    expect(github.merged).toHaveLength(1);
    expect(await stateOf(db, "ENG-1"), await debug(layout, db)).toBe("merged");
    expect((await postedTexts(db)).some((update) => update.kind === "response")).toBe(true);
    const shown = await db.run((q) => workItemFilesSteps(q, task.id, "output"));
    expect(shown).toMatchObject([
      {
        source: "agent",
        filename: "chart.png",
        mediaType: "image/png",
        sizeBytes: Buffer.from(png, "base64").byteLength,
      },
    ]);
    expect(await getQuestion(db, first.id)).toMatchObject({
      status: "answered",
      answer: "blue",
    });
    expect(await openQuestion()).toBeUndefined();
    const recovered = JSON.parse(await readFile(implementationTraces[2]!, "utf8"));
    expect(JSON.stringify(recovered.prompts)).toContain(
      "Use larger labels and keep the blue color.",
    );
    for (const choice of ["Original labels", "original", "Compact labels", "compact"])
      expect(JSON.stringify(recovered.prompts)).toContain(choice);
    expect(JSON.stringify(recovered.prompts)).toContain("Freeform label guidance is also welcome.");
    const resumed = JSON.parse(await readFile(implementationTraces[3]!, "utf8"));
    expect(JSON.stringify(resumed.prompts)).toContain("blue");
    expect(JSON.stringify(resumed.prompts)).toContain("The chart color was chosen.");
    expect(JSON.stringify(resumed.prompts)).toContain("Continue the task from its branch.");
  } finally {
    await orchestrator.shutdown();
    await initial;
    await outbox.idle();
    await close();
    await layout.cleanup();
  }
}, 30000);

test("open findings at the accepted head are in the PR body, the PR response and the merged response, and a later round updates the body", async () => {
  const result = await runCiFix({
    failRounds: 1,
    publicUrl: "https://paws.example/",
    findings: (round) => (round === 1 ? [PRE_EXISTING_P1, BELOW_FAIL_ON_P2] : [PRE_EXISTING_P1]),
  });
  expect(result.state, result.detail).toBe("merged");
  const link = "https://paws.example/dashboard/issues/ENG-94";
  const first = result.pullBodies[0]!;
  expect(first, result.detail).toContain(
    `## Open findings\n\n2 findings still open (1 P1 pre-existing, 1 P2 below failOn). Check them: ${link}`,
  );
  expect(first.split(" · normal")[1]).toContain("## Open findings");
  expect(first).toContain(
    "- P1 `README.md:1` The readme names the wrong demo. It predates this change. (adversarial-review, pre-existing)",
  );
  expect(first).toContain(
    "- P2 `ok.txt:1` Ask @\u2060octocat, see \\[link\\](https:\u2060//evil.example) and \\<b\\>bold\\</b\\> #\u206012 (adversarial-review, below failOn)",
  );
  expect(first).not.toContain("@octocat");
  expect(first).not.toContain("[link](");
  expect(first).not.toContain("<b>");
  const last = result.pullBodies.at(-1)!;
  expect(result.pullBodies.length, result.detail).toBeGreaterThan(1);
  expect(last).toContain(
    `## Open findings\n\n1 finding still open (1 P1 pre-existing). Check them: ${link}`,
  );
  expect(last).not.toContain("ok.txt:1");
  const responses = result.activities.filter((activity) => activity.kind === "response");
  expect(responses, result.detail).toHaveLength(2);
  expect(responses[0]!.body).toContain(
    `Risk: normal — no high-risk path changed\n\n2 findings still open (1 P1 pre-existing, 1 P2 below failOn). Check them: ${link}`,
  );
  expect(responses[1]!.body).toMatch(
    new RegExp(
      `^Merged #\\d+ into main at [0-9a-f]+\\. ENG-94 is Done\\.\\n\\n1 finding still open \\(1 P1 pre-existing\\)\\. Check them: ${link}$`,
    ),
  );
  expect(
    result.activities.slice(result.activities.indexOf(responses[0]!) + 1),
    result.detail,
  ).toEqual([
    { kind: "thought", body: "Fixing CI for ENG-94, fix attempt 1 of 3." },
    { kind: "thought", body: "Worked for less than a minute." },
    responses[1]!,
  ]);
}, 120_000);

test("without a public URL the open findings say where to check them, with no link", async () => {
  const result = await runCiFix({ failRounds: 0, findings: () => [BELOW_FAIL_ON_P2] });
  expect(result.state, result.detail).toBe("merged");
  const line = "1 finding still open (1 P2 below failOn). Check them on the Paws dashboard.";
  expect(result.pullBodies[0]).toContain(`## Open findings\n\n${line}`);
  expect(result.pullBodies[0]).not.toContain("/dashboard/issues/");
  const responses = result.activities.filter((activity) => activity.kind === "response");
  expect(responses[0]!.body).toEndWith(`\n\n${line}`);
  expect(responses[1]!.body).toEndWith(`is Done.\n\n${line}`);
}, 120_000);

test("the PR response lists the follow-ups the item's agent filed", async () => {
  const result = await runCiFix({
    failRounds: 0,
    filed: { identifier: "ENG-95", title: "Tidy ok.txt", url: null, started: true },
  });
  expect(result.state, result.detail).toBe("merged");
  const responses = result.activities.filter((activity) => activity.kind === "response");
  expect(responses[0]!.body, result.detail).toContain(
    "Follow-ups filed from this work:\n- ENG-95: Tidy ok.txt (handed to Paws)",
  );
}, 120_000);

test("after the PR response a CI fix and a rebase re-verification post no second response until the merged one", async () => {
  const result = await runCiFix({ failRounds: 1, rebaseAfterPr: true });
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns, result.detail).toBe(2);
  expect(result.reviewerLaunches, result.detail).toBeGreaterThan(2);
  const responses = result.activities.filter((activity) => activity.kind === "response");
  expect(responses, result.detail).toHaveLength(2);
  expect(responses[0]!.body).toContain("Opened");
  expect(responses[1]!.body).toMatch(/^Merged #\d+ into main at [0-9a-f]+\. ENG-94 is Done\.$/);
  expect(
    result.activities.slice(result.activities.indexOf(responses[0]!) + 1),
    result.detail,
  ).toEqual([
    { kind: "thought", body: "Fixing CI for ENG-94, fix attempt 1 of 3." },
    { kind: "thought", body: "Worked for less than a minute." },
    responses[1]!,
  ]);
}, 120_000);
