import { waitFor } from "./wait-for";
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
  listPendingLinearTurns,
  OutboxDispatcher,
  getWorkItem,
  getConfirmedRemoteMerge,
  enqueueJob,
  enqueueJobOnce,
  saveCheckpoint,
  listJobs,
  listOpenPolicyBlocks,
  listArtifacts,
  listOutbox,
  syncSteps,
} from "../src/db";
import { createFakeGitHub, fakeMergeReadiness } from "../src/github";
import {
  createFakeTracker,
  createFakeLinearAccessReads,
  createFakeLinearIssueLifecycle,
  parseAgentEvent,
  createLinearFileTransfer,
  type AcceptedLinearEvent,
} from "../src/linear";

import { findOpenQuestion, getQuestion } from "../src/questions";

import { attachOrchestrator, itemPathId, LinearTaskAccess, type AgentLaunch } from "../src/loop";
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
  tickUntil,
  runGitHubQueue,
  runCiFix,
  commitOnMain,
  linearEvent,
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

test("a task from start to merge reads its Linear issue context once", async () => {
  const result = await runCiFix({ failRounds: 0, linearTaskModes: true });
  expect(result.state, result.detail).toBe("merged");
  const reads = result.linearCalls.filter(
    (call) => !["postProgress", "updateSession", "setStatus"].includes(call),
  );
  expect(reads, result.detail).toEqual([...new Set(reads)]);
  expect(result.linearCalls.length, result.linearCalls.join(", ")).toBeLessThanOrEqual(16);
}, 120_000);

test("Closeout retries when main regains a policy lost during the turn", async () => {
  const layout = await repoLayout("paws-no-policy-");
  const seed = path.join(layout.root, "seed");
  const { db, close } = await tempStore();
  const tracker = createFakeTracker([
    {
      linearIssueId: "no-policy",
      identifier: "ENG-975",
      title: "Write ok.txt",
      description: null,
      subIssues: [],
    },
  ]);
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  let launches = 0;
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    publicationGitExec,
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client: githubClient(layout.bare, github),
    }),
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
    await orchestrator.onLinearEvent(linearEvent("created", null, null, "no-policy"));
    await tickWithRestarts(jobs, orchestrator, db);
    const deadline = Date.now() + 60_000;
    await waitFor(
      async () => {
        if ((await stateOf(db, "ENG-975")) === "awaiting_input") return true;
        await tickWithRestarts(jobs, orchestrator, db);
        await wakeJobs(db, JOB_KIND.merge);
        return false;
      },
      {
        timeoutMs: deadline - Date.now(),
        what: "policy question",
        observe: () => debug(layout, db),
      },
    );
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
            "to the GitHub merge queue. Second in the pmdroid/paws-demo GitHub merge queue, queued.",
          ),
      ),
      moved: result.summaries.includes(
        "First in the pmdroid/paws-demo GitHub merge queue, waiting for checks.",
      ),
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
    added: false,
    moved: false,
    rebaseOrRecheck: false,
    queueResponses: [],
    dashboard: [
      "Second in the pmdroid/paws-demo GitHub merge queue, queued.",
      "First in the pmdroid/paws-demo GitHub merge queue, waiting for checks.",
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
  const tracker = createFakeTracker([
    {
      linearIssueId: "rebase-base",
      identifier: "ENG-92",
      title: "Write ok.txt",
      description: null,
      subIssues: [],
    },
  ]);
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const client = githubClient(layout.bare, github);
  const seen = { reads: 0 };
  let sequence = 0;
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    publicationGitExec,
    githubForRepository: () => ({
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
    }),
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
    await orchestrator.onLinearEvent(linearEvent("created", null, null, "rebase-base"));
    const deadline = Date.now() + 60_000;
    await tickUntil(
      jobs,
      orchestrator,
      db,
      deadline,
      async () => (await stateOf(db, "ENG-92")) === "merge_queue",
    );
    const before = (await listWorkItems(db)).find((entry) => entry.linearIdentifier === "ENG-92")!;
    await commitOnMain(layout.bare, "side\n", "side.txt");
    const main = (await exec("git", ["--git-dir", layout.bare, "rev-parse", "main"])).stdout.trim();
    await tickUntil(jobs, orchestrator, db, deadline, async () => seen.reads > 0);
    await saveCheckpoint(db, before.id, before.checkpoint!);
    const reverify = await enqueueJobOnce(db, {
      queue: JOB_KIND.reverify,
      jobKey: "stale-reverify",
      payload: { itemId: before.id },
      now: Date.now(),
    });
    await tickUntil(jobs, orchestrator, db, deadline, async () =>
      ["done", "dead"].includes(
        (await listJobs(db)).find((job) => job.id === reverify)?.status ?? "",
      ),
    );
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
  const tracker = createFakeTracker([
    {
      linearIssueId: "unreadable-ci",
      identifier: "ENG-93",
      title: "Write ok.txt",
      description: null,
      subIssues: [],
    },
  ]);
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
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    retryBaseMs: 10,
    publicationGitExec,
    githubForRepository: () => ({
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
    }),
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
    await orchestrator.onLinearEvent(linearEvent("created", null, null, "unreadable-ci"));
    const deadline = Date.now() + 60_000;
    await waitFor(
      async () => {
        if (await settled(db, "ENG-93")) return true;
        await write(db, (q) =>
          q.orm.update(q.t.job).set({ maxAttempts: 2 }).where(pendingJobs(q, JOB_KIND.merge)),
        );
        if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await outbox.tick();
        return false;
      },
      {
        timeoutMs: deadline - Date.now(),
        what: "settlement of ENG-93",
        observe: () => debug(layout, db),
      },
    );
    while ((await outbox.tick()).length > 0) await outbox.idle();
    expect(await stateOf(db, "ENG-93"), await debug(layout, db)).toBe("failed");
    expect(reads, await debug(layout, db)).toBe(6);
    expect(
      tracker.progress
        .filter((update) => update.kind === "response" && update.body.startsWith("Closed:"))
        .map((update) => update.body),
    ).toEqual([
      `Closed: Stopped after 2 attempts. could not read GitHub CI and review threads. The accepted work is on branch \`${await branchOf(db, "ENG-93")}\`.`,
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
    const tracker = createFakeTracker([
      {
        linearIssueId: "reverify-timeout",
        identifier: "ENG-94",
        title: "Write ok.txt",
        description: null,
        subIssues: [],
      },
    ]);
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
    const orchestrator = attachOrchestrator({
      store: db,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      tracker,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      publicationGitExec,
      githubForRepository: () => ({
        appId: "1",
        installationId: "2",
        privateKeyPem: PRIVATE_KEY,
        client,
      }),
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
      await orchestrator.onLinearEvent(linearEvent("created", null, null, "reverify-timeout"));
      const deadline = Date.now() + 60_000;
      await tickUntil(
        jobs,
        orchestrator,
        db,
        deadline,
        async () => (await stateOf(db, "ENG-94")) === "merge_queue",
      );
      const item = (await listWorkItems(db)).find((entry) => entry.linearIdentifier === "ENG-94")!;
      await cancelPendingJobs(db);
      remaining = timeouts;
      await enqueueJob(db, {
        queue: JOB_KIND.reverify,
        payload: { itemId: item.id },
        maxAttempts: 2,
        now: Date.now(),
      });
      await waitFor(
        async () => {
          if (await settled(db, "ENG-94")) return true;
          if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await outbox.tick();
          return false;
        },
        {
          timeoutMs: deadline - Date.now(),
          what: "settlement of ENG-94",
          observe: () => debug(layout, db),
        },
      );
      while ((await outbox.tick()).length > 0) await outbox.idle();
      expect(await stateOf(db, "ENG-94"), await debug(layout, db)).toBe(
        outcome === "merges" ? "merged" : "failed",
      );
      expect(
        tracker.progress.filter((update) => update.kind === "error").map((update) => update.body),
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

for (const race of ["token", "merge", "followup"] as const) {
  test(`Stop during GitHub ${race} publication preserves verified external truth`, async () => {
    const layout = await repoLayout("paws-e2e-");
    const tracker = createFakeTracker([
      {
        linearIssueId: "publication",
        identifier: "ENG-50",
        title: "Guard publication",
        description: null,
        subIssues: [],
      },
    ]);
    const { db, close } = await tempStore();
    const jobs = new JobLoop(db, systemClock);
    const outbox = new OutboxDispatcher(db, systemClock);
    const github = createFakeGitHub();
    const original = githubClient(layout.bare, github);
    let reached = false;
    const release = Promise.withResolvers<void>();
    let sequence = 0;
    let publishing = false;
    let publication: Promise<unknown> | undefined;
    let stopped: Promise<unknown> | undefined;
    const orchestrator = attachOrchestrator({
      store: db,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      tracker,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      githubForRepository: () => ({
        appId: "1",
        installationId: "2",
        privateKeyPem: PRIVATE_KEY,
        tokenProvider: {
          mode: "token",
          async tokenFor(purpose) {
            if (race === "token" && purpose === "push" && publishing) {
              reached = true;
              await release.promise;
            }
            return "synthetic-token";
          },
        },
        client: {
          async request(request) {
            const response = await original.request(request);
            if (race !== "token" && request.method === "PUT") {
              reached = true;
              await release.promise;
            }
            return response;
          },
        },
      }),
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
      await orchestrator.onLinearEvent(linearEvent("created", null, null, "publication"));
      await tickWithRestarts(jobs, orchestrator, db);
      const item = (await listWorkItems(db))[0]!;
      expect((await getWorkItem(db, item.id))?.state).toBe("merge_queue");
      publishing = true;
      publication = tickWithRestarts(jobs, orchestrator, db);
      await waitFor(() => reached, { what: "GitHub " + race + " publication" });
      stopped = orchestrator.onLinearEvent(
        race === "followup"
          ? linearEvent("prompted", "Also implement a different follow-up", null, "publication")
          : linearEvent("prompted", null, "stop"),
      );
      if (race === "token")
        await waitFor(async () => (await getWorkItem(db, item.id))?.state === "paused");
      if (race === "token") expect((await getWorkItem(db, item.id))?.state).toBe("paused");
      else if (race === "merge") {
        await stopped;
        expect(await getWorkItem(db, item.id)).toMatchObject({
          state: "merge_queue",
          cancelRequested: false,
        });
      } else
        await waitFor(
          async () =>
            (await listPendingLinearTurns(db, "ses_1")).some(
              (turn) => turn.body === "Also implement a different follow-up",
            ) || (await listWorkItems(db)).length === 2,
        );
      release.resolve();
      await publication;
      await stopped;
      expect((await getWorkItem(db, item.id))?.state).toBe(race === "token" ? "paused" : "merged");
      if (race === "merge") {
        await wakeJobs(db, JOB_KIND.command);
        await tickWithRestarts(jobs, orchestrator, db);
        expect(
          (await listOutbox(db)).filter(
            (row) =>
              row.status !== "dropped" &&
              String((row.payload as { body?: string }).body).includes("was already merged"),
          ),
        ).toHaveLength(1);
        expect(
          (await listOutbox(db)).filter(
            (row) =>
              row.status !== "dropped" &&
              String((row.payload as { body?: string }).body).startsWith("Merged #"),
          ),
        ).toHaveLength(1);
      }
      if (race === "followup") {
        const items = await listWorkItems(db);
        expect(items).toHaveLength(2);
        expect(items.find((entry) => entry.id !== item.id)?.state).toBe("queued");
      }
      expect(tracker.statuses.some((status) => status.stateType === "completed")).toBe(false);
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
      await Promise.allSettled([publication, stopped]);
      await orchestrator.shutdown();
      await close();
      await layout.cleanup();
    }
  }, 30_000);
}

test("a Linear correction interrupts code, returns a screenshot, and completes after verified merge through Linear", async () => {
  const layout = await repoLayout("paws-e2e-");
  const reopen = await reopenable(layout);
  let { store: db, close } = await reopen();
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ENG-1",
      title: "Draw the corrected chart",
      description: "Create the chart and its screenshot.",
      subIssues: [],
    },
  ]);
  const github = createFakeGitHub();
  const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };
  const access = createFakeLinearAccessReads({
    installation: scope,
    sessions: [{ ...scope, sessionId: "ses_1", issueId: "issue", teamId: "team" }],
    teams: ["team"],
  });
  const lifecycle = createFakeLinearIssueLifecycle({
    id: "issue",
    teamId: "team",
    assigneeId: "pascal",
    delegateId: null,
    stateType: "unstarted",
  });
  const revoked: string[] = [];
  let gate: LinearTaskAccess;
  let jobs = new JobLoop(db, systemClock);
  let outbox = new OutboxDispatcher(db, systemClock);
  const traces: string[] = [];
  let implementations = 0;
  let uploaded = false;
  const implementationTraces: string[] = [];
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAIAAABqhmJGAAADJ0lEQVR42u3csbHCMBBFUbfgjA4oQQGRSlBL1EAHbsKVEUMBJDJivFrOzG3g4T2jH/1lvVwlTdriJ5AAlgSwJIAlgCUBLAlgSQBLAEsCWBLAEsCSAJYEsCSAJYAlASwJYEkASwB/7rHt7/yyEsCSAJYABlgCWBLAkgCWAAZYAlgSwBLA3wIutUnqygsseYEBlgCWBLCydbs/IwQwwAIYYAEMMMACGGCABTDAAAtggAUwwAALYIABFsAASwADLIABBlgAAwywAAZYAAMMsAAGGGABDLAEMMACGGCABTDAAAtggAUwwAALYIABFsAAAyyAARbAAAMsgAEGWAADLAEMsAAGGGABDDDAAjgz4FKbegty2WaelRfY0zTB0+QF9ic0wAADDDDAAAMMsMs2E2ABDDDAAAMMMMAAmwmwXDbAAAMMMMAAAwwwwAC7bDMBFsAAAwwwwAADDDDAAAPsss0EGGCAAQYYYIABBhhgMwGWywYYYIABBhhggAEGGGCXbSbAAhhggAEGGGCAAQYYYIBdtpkAAwwwwAADDDDAAANsJsBy2QADDDDAAE8G2GWbCTDALttMgAF22WamB1xqG1iQTz52lJm5Zx7IC+xpMtMLDLDLNhNgn9xMgAF22WYCDLDLNhNggF22mQD75GYCDLDLNhNggF22mQADbKaZALtsMwEG2GWbCTDALttMgH1yMwEG2GWbCTDALttMgAF22WYC7JObCTDALttMgAF22WYCDLCZZgLsss0EGGCXbSbAALtsMwH2yc0EGGCXbSbAALtsMwEG2GWbCbBPbibAALtsMwEG2GWbCTDAZgIMsMs2E2CAXbaZAHcCLrUNLMgnHzvKzNwzD+QF9jSZ6QUG2GWbCbBPbibAALtsMwEG2GWbCTDALttMgH1yMwEG2GWbCTDALttMgAE200yAXbaZAAPsss0EGGCXbSbAPrmZAAPsss0EGGCXbSbAALtsMwH2yc0EGGCXbSbAsf8nlvQPhQAsaeIXWBLAkgCWAJYEsCSAJQEsASwJYEkASwBLAlgSwJIAlgCWBLAkgCUBLAEsCWBJAEsASwJY0g97Ae4LgLPej1NpAAAAAElFTkSuQmCC";
  const files = createLinearFileTransfer({
    client: {
      async query() {
        return {
          fileUpload: {
            success: true,
            uploadFile: {
              uploadUrl: "https://storage.example/upload",
              assetUrl: "https://uploads.linear.app/chart.png",
              headers: [],
            },
          },
        };
      },
    },
    auth: {
      async ensureFresh() {
        return "host-only";
      },
    },
    fetch: async (_url, request) => {
      expect(request?.method).toBe("PUT");
      expect(await stateOf(db, "ENG-1")).toBe("running");
      expect(github.opened).toHaveLength(0);
      expect(tracker.progress.some((update) => update.kind === "response")).toBe(false);
      expect(Buffer.from(await new Response(request?.body).arrayBuffer())).toEqual(
        Buffer.from(png, "base64"),
      );
      uploaded = true;
      return new Response(null, { status: 200 });
    },
  });
  const launch: AgentLaunch = (input) => {
    const message = (text: string): FakeScript["steps"][number] => ({
      type: "update",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    });
    const steps: FakeScript["steps"] =
      input.purpose === "classify"
        ? [message('{"mode":"code"}'), { type: "end" }]
        : input.purpose === "review"
          ? emptyReview().steps
          : [];
    if (input.purpose === "implement") {
      implementations++;
      if (input.prompt.includes("corrected chart layout"))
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
            attachToIssue: true,
          },
          message("Created the corrected chart and screenshot."),
          { type: "end" },
        );
      else if (input.prompt.includes("Use larger labels"))
        steps.push(
          message("The chart color was chosen."),
          { type: "fs_write", path: "before-correction.txt", content: "retained" },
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
  const createOrchestrator = () => {
    gate = new LinearTaskAccess(db, {
      access: access.adapter,
      lifecycle,
      oauthClientId: scope.oauthClientId,
      appUserId: scope.appUserId,
      stopSession: (_q, sessionId) =>
        syncSteps(() => {
          revoked.push(sessionId);
        }),
      interruptSession: (sessionId) => orchestrator.interruptLinearSession(sessionId),
    });
    return attachOrchestrator({
      store: db,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      tracker,
      files,
      secretsDir: path.join(layout.pawsRoot, "secrets"),
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      publicationGitExec,
      githubForRepository: () => ({
        appId: "1",
        installationId: "2",
        privateKeyPem: PRIVATE_KEY,
        client: githubClient(layout.bare, github),
      }),
      launch,
      linearTaskModes: true,
      linearAccess: gate,
    });
  };
  let orchestrator = createOrchestrator();
  const event = async (key: string, body: string | null): Promise<AcceptedLinearEvent> => {
    const createdAt = Math.max(
      Date.now(),
      ((await findOpenQuestion(db, "ses_1"))?.createdAt ?? 0) + 1,
    );
    return parseAgentEvent(
      JSON.stringify({
        type: "AgentSessionEvent",
        action: body === null ? "created" : "prompted",
        ...scope,
        agentSession: {
          id: "ses_1",
          creatorId: "pascal",
          issue: { id: "issue", team: { id: "team" } },
        },
        ...(body === null
          ? {}
          : {
              agentActivity: {
                id: key,
                userId: "pascal",
                createdAt: new Date(createdAt).toISOString(),
                content: { type: "prompt", body },
              },
            }),
      }),
      `delivery:${key}`,
      createdAt,
    )!;
  };
  const sendEvent = async (key: string, body: string | null) => {
    const incoming = await event(key, body);
    expect(await gate.accept(incoming)).toBe(true);
    await orchestrator.onLinearEvent(incoming);
  };
  let earlyAnswer: Promise<void> | undefined;
  let earlyQuestionId: string | undefined;
  let earlyAnswerState: string | undefined;
  const askQuestion = tracker.askQuestion;
  tracker.askQuestion = async (question, options) => {
    await askQuestion(question, options);
    if (tracker.questions.length === 1) {
      earlyQuestionId = (await findOpenQuestion(db, "ses_1"))!.id;
      earlyAnswer = sendEvent("color-answer", "blue");
      await waitFor(async () => (await getQuestion(db, earlyQuestionId!))?.status === "answered");
      earlyAnswerState = (await getQuestion(db, earlyQuestionId))?.status;
    }
  };
  const waitForSignal = (condition: () => boolean) =>
    waitFor(condition, {
      observe: async () => ({
        details: await debug(layout, db),
        implementations,
        traces,
        questions: tracker.questions,
        progress: tracker.progress,
      }),
    });
  let initial: Promise<unknown> | undefined;
  try {
    await sendEvent("created", null);
    initial = tickWithRestarts(jobs, orchestrator, db);
    await waitForSignal(() => tracker.questions.length === 1);
    await initial;
    await tickWithRestarts(jobs, orchestrator, db);
    await waitForSignal(() => tracker.questions.length === 2);
    await earlyAnswer;
    expect(earlyAnswerState).toBe("answered");
    expect(await getQuestion(db, earlyQuestionId!)).toMatchObject({
      answer: "blue",
      answeredBy: "pascal",
    });
    expect(github.opened).toHaveLength(0);
    expect(tracker.questions[0]?.options).toEqual([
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
    expect((await findOpenQuestion(db, "ses_1"))?.options).toEqual([
      { label: "Original labels", value: "original" },
      { label: "Compact labels", value: "compact" },
    ]);
    const recoveredQuestionId = (await findOpenQuestion(db, "ses_1"))!.id;
    expect(await getQuestion(db, earlyQuestionId!)).toMatchObject({
      answer: "blue",
      answeredBy: "pascal",
    });
    await sendEvent("color-answer", "blue");
    expect((await findOpenQuestion(db, "ses_1"))?.id).toBe(recoveredQuestionId);
    await sendEvent("label-answer", "Use larger labels and keep the blue color.");
    expect(await getQuestion(db, recoveredQuestionId)).toMatchObject({
      answer: "Use larger labels and keep the blue color.",
      answeredBy: "pascal",
      status: "answered",
    });
    initial = tickWithRestarts(jobs, orchestrator, db);
    const task = (await listWorkItems(db))[0]!;
    const workspace = worktreePath(layout.pawsRoot, itemPathId((await getWorkItem(db, task.id))!));
    await waitForSignal(() => existsSync(path.join(workspace, "before-correction.txt")));
    await sendEvent("correction", "Use the corrected chart layout and include a screenshot.");
    await initial;
    for (let tick = 0; tick < 10 && (await stateOf(db, "ENG-1")) !== "merged"; tick++)
      await tickWithRestarts(jobs, orchestrator, db);
    expect(implementations).toBe(4);
    expect(revoked).toEqual([]);
    expect(lifecycle.started.length).toBeGreaterThan(0);
    expect(
      lifecycle.started.every((start) => start.issueId === "issue" && start.actorId === "pascal"),
    ).toBe(true);
    expect(lifecycle.issue.assigneeId).toBe("pascal");
    expect(lifecycle.issue.delegateId).toBe("app");
    expect(tracker.statuses.every((update) => update.linearIssueId === "issue")).toBe(true);
    expect(tracker.questions).toHaveLength(2);
    expect(
      (await exec("git", ["--git-dir", layout.bare, "show", "main:before-correction.txt"])).stdout,
    ).toBe("retained");
    expect(
      (await exec("git", ["--git-dir", layout.bare, "show", "main:before-restart.txt"])).stdout,
    ).toBe("retained across restart");
    expect(uploaded).toBe(true);
    expect(tracker.attachments).toEqual([
      {
        id: expect.any(String),
        issueId: "issue",
        title: "chart.png",
        url: "https://uploads.linear.app/chart.png",
      },
    ]);
    expect(github.opened).toHaveLength(1);
    expect(github.merged).toHaveLength(1);
    expect(await stateOf(db, "ENG-1"), await debug(layout, db)).toBe("merged");
    expect(tracker.progress.some((update) => update.body.includes("Epic complete"))).toBe(false);
    expect(tracker.progress.some((update) => update.kind === "response")).toBe(true);
    const artifactIndex = tracker.progress.findIndex((update) =>
      update.body.includes("https://uploads.linear.app/chart.png"),
    );
    expect(artifactIndex).toBeGreaterThanOrEqual(0);
    expect(tracker.progress[artifactIndex]?.kind).toBe("thought");
    expect(await listArtifacts(db, task.id)).toHaveLength(1);
    expect((await listArtifacts(db, task.id))[0]).toMatchObject({
      state: "uploaded",
      mimeType: "image/png",
      displayName: "chart.png",
      sizeBytes: Buffer.from(png, "base64").byteLength,
      assetUrl: "https://uploads.linear.app/chart.png",
    });
    expect(await getQuestion(db, earlyQuestionId!)).toMatchObject({
      status: "answered",
      answer: "blue",
    });
    expect(await findOpenQuestion(db, "ses_1")).toBeNull();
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
    expect(JSON.stringify(resumed.prompts)).toContain("corrected chart layout");
    expect(JSON.stringify(resumed)).not.toContain("host-only");
  } finally {
    await orchestrator.shutdown();
    await Promise.allSettled([initial, earlyAnswer]);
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
  ).toEqual([responses[1]!]);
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

test("a PR session stays quiet through a CI fix and rebase re-verification until its merged response", async () => {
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
  ).toEqual([responses[1]!]);
}, 120_000);
