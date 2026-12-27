import { askedQuestions, attachTestWork, postedTexts, type TestIssue } from "./start-work";
import { useFixtureSettings } from "./fixture-agent-defaults";
import { existsSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

import path from "node:path";

import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { worktreePath } from "../src/acp";
import type { FakeResult, FakeScript } from "../src/acp/testing/script";

import { JOB_KIND, systemClock } from "../src/core";
import {
  type Db,
  JobLoop,
  listWorkItems,
  OutboxDispatcher,
  getWorkItem,
  enqueueJob,
  saveCheckpoint,
  recoverOnStartup,
  listJobs,
} from "../src/db";
import { createFakeGitHub, fakeMergeReadiness } from "../packages/plugin-github/src/github";

import { createAcpReviewer } from "../src/loop";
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
  afterPullRequest,
  runCiFix,
  runRebaseConflict,
  withGitIdentity,
  commitOnMain,
  write,
  wakeJobs,
  setState,
  cancelPendingJobs,
  reopenable,
  queuedSummaries,
  itemOf,
  settled,
  debug,
  sourceIdentifier,
  taskPath,
} from "./loop-e2e-support";
import { forGitHub } from "./github-repository";

const openQuestion = async (db: Db) =>
  (await askedQuestions(db)).find((question) => question.status === "open");

test("an ACP reviewer refused a terminal tool with only allow options finishes its review", async () => {
  const layout = await repoLayout("paws-e2e-");
  const scriptPath = path.join(layout.root, "allow-only-review.json");
  const tracePath = path.join(layout.root, "allow-only-review.trace.json");
  const script: FakeScript = {
    steps: [
      {
        type: "permission",
        toolCall: {
          toolCallId: "find",
          title: "find / -path '*react-router/package.json'",
          name: "run_terminal_command",
          kind: "execute",
          rawInput: { command: "find / -path '*react-router/package.json'" },
        },
        options: [
          { optionId: "once", name: "Allow once", kind: "allow_once" },
          { optionId: "always", name: "Always allow", kind: "allow_always" },
        ],
      },
      {
        type: "update",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[]" } },
      },
      { type: "end" },
    ],
  };
  writeFileSync(scriptPath, JSON.stringify(script));
  const reviewer = createAcpReviewer({
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    launch: () => ({
      command: process.execPath,
      args: [fakeAgent, tracePath, scriptPath],
      env: process.env,
    }),
  });
  try {
    const head = (await exec("git", ["--git-dir", layout.bare, "rev-parse", "main"])).stdout.trim();
    const result = await reviewer.review({
      worktree: path.join(layout.root, "seed"),
      taskId: "allow-only-review",
      itemId: "independent-review",
      base: head,
      head,
      candidate: { session: "implementer", model: "claude", provider: "anthropic" },
    });
    expect(result.findings).toEqual([]);
    const trace = JSON.parse(await readFile(tracePath, "utf8")) as {
      permissions: Array<{ toolCallId: string; outcome: unknown }>;
    };
    expect(JSON.stringify(trace.permissions)).toContain("Paws refused this tool call");
    expect(JSON.stringify(trace.permissions)).not.toContain('"cancelled"');
  } finally {
    await layout.cleanup();
  }
}, 15_000);

test("a 1M reviewer profile without its entry reviews on the standard model with one posted line", async () => {
  const layout = await repoLayout("paws-e2e-");
  const scriptPath = path.join(layout.root, "standard-window-review.json");
  const tracePath = path.join(layout.root, "standard-window-review.trace.json");
  const script: FakeScript = {
    model: "default",
    modelOptions: [
      { value: "default", name: "Default (recommended)" },
      { value: "opus", name: "Opus 5.5" },
    ],
    steps: [
      {
        type: "update",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[]" } },
      },
      { type: "end" },
    ],
  };
  writeFileSync(scriptPath, JSON.stringify(script));
  const posted: string[] = [];
  const reviewer = createAcpReviewer({
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    profiles: async () => ({
      implementer: { agent: "codex", model: null },
      reviewer: { agent: "claude", model: "opus[1m]" },
    }),
    postUpdate: {
      async post(text) {
        posted.push(text);
        return { posted: true };
      },
    },
    launch: () => ({
      command: process.execPath,
      args: [fakeAgent, tracePath, scriptPath],
      env: process.env,
    }),
  });
  try {
    const head = (await exec("git", ["--git-dir", layout.bare, "rev-parse", "main"])).stdout.trim();
    const result = await reviewer.review({
      worktree: path.join(layout.root, "seed"),
      taskId: "standard-window-review",
      itemId: "independent-review",
      base: head,
      head,
      candidate: { session: "implementer", model: "codex", provider: "openai" },
    });
    expect(result.findings).toEqual([]);
    expect(
      (JSON.parse(await readFile(tracePath, "utf8")) as { modelSelection?: { value: string } })
        .modelSelection?.value,
    ).toBe("opus");
    expect(posted).toEqual([
      "Opus 5.5 ran with the standard window: this runner's Claude account doesn't offer 1M.",
    ]);
  } finally {
    await layout.cleanup();
  }
}, 15_000);

for (const sameModel of [true, false]) {
  test(`configured Codex role models ${sameModel ? "block identical models before implementation" : "use the global profiles and retain their candidate snapshot"}`, async () => {
    const layout = await repoLayout("paws-e2e-");
    const configPath = layout.pawsRoot;
    useFixtureSettings(
      configPath,
      `[agents.defaults.implementer]\nagent = "codex"\nmodel = "model-a"\n[agents.defaults.reviewer]\nagent = "codex"\nmodel = "model-b"\n`,
    );
    if (sameModel) useFixtureSettings(configPath, `[agents]\nimplementer = "codex"\n`);
    const issues: TestIssue[] = [
      {
        id: "profile-item",
        identifier: "ENG-20",
        title: "Profile routing",
        description: null,
      },
    ];
    const { db, close } = await tempStore();
    const jobs = new JobLoop(db, systemClock);
    const outbox = new OutboxDispatcher(db, systemClock);
    const github = createFakeGitHub();
    const launches: Array<{ purpose: string; profile: unknown }> = [];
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
        client: githubClient(layout.bare, github),
      })),
      launch(input) {
        launches.push({ purpose: input.purpose, profile: input.profile });
        const scriptPath = path.join(layout.root, `profile-${++sequence}.json`);
        const script: FakeScript = {
          model: "model-a",
          models: ["model-a", "model-b"],
          steps:
            input.purpose === "review"
              ? emptyReview().steps
              : [writeOk(input.worktree), { type: "end" }],
        };
        writeFileSync(scriptPath, JSON.stringify(script));
        if (input.purpose === "implement")
          useFixtureSettings(configPath, `[agents]\nimplementer = "opencode"\n`);
        return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
      },
    });
    try {
      await orchestrator.startIssue("profile-item");
      for (let tick = 0; tick < 20; tick += 1)
        if ((await tickWithRestarts(jobs, orchestrator, db)) === null) break;
      if (sameModel) {
        expect(await stateOf(db, "ENG-20"), await debug(layout, db)).toBe("awaiting_input");
        expect(launches.every((launch) => launch.purpose === "prepare")).toBe(true);
        expect((await postedTexts(db)).some((update) => update.kind === "error")).toBe(false);
        expect((await askedQuestions(db))[0]?.body).toContain("different reviewer model");
        expect(github.opened).toHaveLength(0);
      } else {
        expect(await stateOf(db, "ENG-20"), await debug(layout, db)).toBe("merged");
        expect(launches.find((launch) => launch.purpose === "implement")?.profile).toEqual({
          agent: "codex",
          model: "model-a",
        });
        expect(
          launches
            .filter((launch) => launch.purpose === "review")
            .every(
              (launch) =>
                JSON.stringify(launch.profile) ===
                JSON.stringify({ agent: "codex", model: "model-b" }),
            ),
        ).toBe(true);
      }
    } finally {
      await close();
      await layout.cleanup();
    }
  }, 30_000);
}

for (const savedState of ["verifying", "merge_queue"] as const) {
  test(`upgraded ${savedState} candidate without model evidence asks for fresh implementation`, async () => {
    const layout = await repoLayout("paws-e2e-");
    const issues: TestIssue[] = [
      {
        id: "legacy-item",
        identifier: "ENG-30",
        title: "Upgrade candidate",
        description: null,
      },
    ];
    const { db, close } = await tempStore();
    const jobs = new JobLoop(db, systemClock);
    const outbox = new OutboxDispatcher(db, systemClock);
    const github = createFakeGitHub();
    const launched: string[] = [];
    const implementerProfiles: unknown[] = [];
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
        client: githubClient(layout.bare, github),
      })),
      launch(input) {
        launched.push(input.purpose);
        if (input.purpose === "implement") implementerProfiles.push(input.profile);
        const scriptPath = path.join(layout.root, `legacy-${++sequence}.json`);
        writeFileSync(
          scriptPath,
          JSON.stringify({
            model:
              input.profile?.model ??
              (input.role === "reviewer" ? "test-codex-model" : "test-claude-model"),
            steps:
              input.purpose === "review"
                ? emptyReview().steps
                : [writeOk(input.worktree), { type: "end" }],
          }),
        );
        return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
      },
    });
    try {
      await orchestrator.startIssue("legacy-item");
      await tickWithRestarts(jobs, orchestrator, db);
      const item = (await listWorkItems(db))[0]!;
      const initialRun = item.currentRunId!;
      await write(db, (q) =>
        q.orm.delete(q.t.runProfile).where(eq(q.t.runProfile.runId, initialRun)),
      );
      await write(db, (q) => q.orm.delete(q.t.job).where(eq(q.t.job.queue, JOB_KIND.merge)));
      await setState(db, item.id, savedState);
      const beforeHandoff = launched.length;
      await enqueueJob(db, {
        queue: savedState === "verifying" ? JOB_KIND.reverify : JOB_KIND.merge,
        payload: { itemId: item.id },
        now: systemClock.now(),
      });
      await tickWithRestarts(jobs, orchestrator, db);
      expect(await stateOf(db, "ENG-30"), await debug(layout, db)).toBe("awaiting_input");
      expect(launched).toHaveLength(beforeHandoff);
      expect((await postedTexts(db)).some((update) => update.kind === "error")).toBe(false);
      expect(await askedQuestions(db)).toHaveLength(1);
      expect((await askedQuestions(db))[0]?.body).toContain("no recorded ACP session model");
      expect(github.opened).toHaveLength(0);
      expect(github.merged).toHaveLength(0);
      const question = (await openQuestion(db))!;
      expect(question.body).toContain("no recorded ACP session model");
      expect(question.body).not.toContain("Checks you can bypass");
      expect(question.options).toEqual(["Restart implementation"]);
      expect(question.body).not.toContain("Retry Closeout");
      useFixtureSettings(
        layout.pawsRoot,
        `[agents.defaults.implementer]\nagent = "codex"\nmodel = "test-new-implementer"\n[agents.defaults.reviewer]\nagent = "codex"\nmodel = "test-codex-model"\n`,
      );
      expect(
        await orchestrator.answerQuestion("Restart implementation using the configured profiles"),
      ).toBe("answered");
      for (let tick = 0; tick < 10; tick += 1)
        if ((await tickWithRestarts(jobs, orchestrator, db)) === null) break;
      expect(await stateOf(db, "ENG-30"), await debug(layout, db)).toBe("merged");
      expect((await getWorkItem(db, item.id))?.currentRunId).toBe(initialRun);
      expect(launched.filter((purpose) => purpose === "implement")).toHaveLength(2);
      expect(github.merged).toHaveLength(1);
      expect(implementerProfiles.at(-1)).toEqual({ agent: "codex", model: "test-new-implementer" });
    } finally {
      await close();
      await layout.cleanup();
    }
  }, 30_000);
}

test("a verifying candidate with no commit and no session model restarts implementation once, then asks", async () => {
  const layout = await repoLayout("paws-e2e-");
  const issues: TestIssue[] = [
    {
      id: "empty-item",
      identifier: "ENG-32",
      title: "Empty candidate",
      description: null,
    },
  ];
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const launched: string[] = [];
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
      client: githubClient(layout.bare, github),
    })),
    launch(input) {
      launched.push(input.purpose);
      const scriptPath = path.join(layout.root, `empty-${++sequence}.json`);
      writeFileSync(
        scriptPath,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps:
            input.purpose === "review"
              ? emptyReview().steps
              : [writeOk(input.worktree), { type: "end" }],
        }),
      );
      return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
    },
  });
  try {
    await orchestrator.startIssue("empty-item");
    await tickWithRestarts(jobs, orchestrator, db);
    const item = (await listWorkItems(db))[0]!;
    const emptyCandidate = async () => {
      await write(db, (q) =>
        q.orm.delete(q.t.runProfile).where(eq(q.t.runProfile.runId, item.currentRunId!)),
      );
      const worktree = worktreePath(layout.pawsRoot, await taskPath(db, "ENG-32"));
      const base = Bun.spawnSync(["git", "-C", worktree, "merge-base", "HEAD", "origin/main"])
        .stdout.toString()
        .trim();
      Bun.spawnSync(["git", "-C", worktree, "reset", "--hard", base]);
      await cancelPendingJobs(db);
      await setState(db, item.id, "verifying");
      await saveCheckpoint(db, item.id, {
        phase: "verifying",
        baseSha: base,
        wipCommit: base,
      });
      await enqueueJob(db, {
        queue: JOB_KIND.reverify,
        payload: { itemId: item.id },
        now: systemClock.now(),
      });
      await jobs.tick([JOB_KIND.reverify]);
    };
    await emptyCandidate();
    expect(await askedQuestions(db)).toHaveLength(0);
    expect(await stateOf(db, "ENG-32"), await debug(layout, db)).toBe("queued");
    const resume = (await listJobs(db)).find((job) =>
      job.jobKey?.startsWith("restart:no-implementation:"),
    );
    const payload = resume?.payload as { reason?: string; handoff?: string; fixRounds?: number };
    expect(payload.reason).toBe("follow_up");
    expect(payload.handoff).toContain("ended before it committed anything");
    expect(payload.fixRounds).toBeUndefined();

    await emptyCandidate();
    expect(await stateOf(db, "ENG-32"), await debug(layout, db)).toBe("awaiting_input");
    const question = (await openQuestion(db))!;
    expect(question.body).toContain("no recorded ACP session model");
    expect(question.options).toEqual(["Restart implementation"]);
    expect(question.body).not.toContain("Retry Closeout");
  } finally {
    await close();
    await layout.cleanup();
  }
}, 30_000);

for (const movedHead of [false, true]) {
  test(`a merge waiting across a restart keeps its job after ${movedHead ? "repeated head movement" : "startup"} and merges exactly once`, async () => {
    const layout = await repoLayout("paws-e2e-");
    const issues: TestIssue[] = [
      {
        id: "recover-merge",
        identifier: "ENG-31",
        title: "Recover a verified merge",
        description: null,
      },
    ];
    const reopen = await reopenable(layout);
    let { store: db, close } = await reopen();
    const github = createFakeGitHub();
    let sequence = 0;
    let reviews = 0;
    let turn = 0;
    const movedTurns = new Set<number>();
    const originalClient = githubClient(layout.bare, github);
    const attach = () => {
      const jobs = new JobLoop(db, systemClock);
      const orchestrator = attachTestWork({
        store: db,
        issues,
        admission: workspaceAdmission(db),
        jobs,
        outbox: new OutboxDispatcher(db, systemClock),
        pawsRoot: layout.pawsRoot,
        home: layout.home,
        repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
        publicationGitExec,
        githubForRepository: forGitHub(() => ({
          appId: "1",
          installationId: "2",
          privateKeyPem: PRIVATE_KEY,
          client: {
            async request(request) {
              // Why: One merge turn reads GitHub more than once, so the head moves for a whole turn.
              if (movedHead && isMergeReadiness(request) && turn <= 2) {
                movedTurns.add(turn);
                return { status: 200, body: fakeMergeReadiness("c".repeat(40)) };
              }
              return originalClient.request(request);
            },
          },
        })),
        launch(input) {
          if (input.purpose === "review") reviews++;
          const script = path.join(layout.root, `merge-restart-${++sequence}.json`);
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
      return { jobs, orchestrator };
    };
    try {
      const first = attach();
      await first.orchestrator.startIssue("recover-merge");
      await tickWithRestarts(first.jobs, first.orchestrator, db);
      const item = (await listWorkItems(db))[0]!;
      const original = (await listJobs(db)).find((job) => job.queue === JOB_KIND.merge)!;
      expect(item.state).toBe("merge_queue");
      expect(reviews).toBe(1);
      expect(github.merged).toHaveLength(0);
      await close();
      ({ store: db, close } = await reopen());
      await recoverOnStartup(db);
      const titleWrites = await queuedSummaries(db);
      const restarted = attach();
      expect((await getWorkItem(db, item.id))?.state).toBe("merge_queue");
      for (turn = 1; turn <= 5; turn++) {
        await wakeJobs(db, JOB_KIND.merge);
        await tickWithRestarts(restarted.jobs, restarted.orchestrator, db);
      }
      expect((await getWorkItem(db, item.id))?.state, await debug(layout, db)).toBe("merged");
      expect(github.merged).toHaveLength(1);
      expect([...movedTurns]).toEqual(movedHead ? [1, 2] : []);
      expect(await titleWrites()).toEqual([
        "ENG-31: publishing",
        "ENG-31: merging",
        ...(movedHead ? ["The pull request head changed before the merge. Reading it again."] : []),
        "Merging",
        "ENG-31: completed",
      ]);
      expect(github.opened).toHaveLength(1);
      expect(
        (await listJobs(db))
          .filter((job) => job.queue === JOB_KIND.merge)
          .map((job) => [job.id, job.status]),
      ).toEqual([[original.id, "done"]]);
      expect(
        (await listJobs(db)).filter((job) => job.queue === JOB_KIND.reverify),
        await debug(layout, db),
      ).toHaveLength(0);
      expect(github.merged[0]!.expectedHeadSha).toBe(item.checkpoint!.wipCommit!);
      expect((await exec("git", ["--git-dir", layout.bare, "show", "main:ok.txt"])).stdout).toBe(
        "ok\n",
      );
      await tickWithRestarts(restarted.jobs, restarted.orchestrator, db);
      expect(github.merged).toHaveLength(1);
    } finally {
      await close();
      await layout.cleanup();
    }
  }, 30_000);
}

test("by default a rebased head merges on green CI without running Closeout again", async () => {
  const result = await withGitIdentity(() => runRebaseConflict());
  expect(result.state, result.detail).toBe("merged");
  expect(result.merged, result.detail).toBe(1);
  expect(result.mergedOnMovedMain, result.detail).toBe(true);
  expect(result.rounds, result.detail).toEqual([]);
  expect(result.reviews, result.detail).toBe(result.reviewsBeforeUpdate);
  expect(afterPullRequest(result.summaries), result.detail).toEqual([
    "ENG-73: merging",
    `Branch updated onto main ${result.movedMain.slice(0, 7)}, waiting for CI. Closeout does not run again, because "When main moved before the merge" for this task is set to wait for CI in Workspace → Merging.`,
    "ENG-73: publishing",
    "ENG-73: merging",
    "Merging",
    "ENG-73: completed",
  ]);
}, 120_000);

test("with main_moved set to closeout a rebased head is verified again before it merges", async () => {
  const result = await withGitIdentity(() =>
    runRebaseConflict({ toml: '[merge]\nmain_moved = "closeout"\n' }),
  );
  expect(result.state, result.detail).toBe("merged");
  expect(result.merged, result.detail).toBe(1);
  expect(result.mergedOnMovedMain, result.detail).toBe(true);
  expect(result.rounds, result.detail).toHaveLength(1);
  expect(result.reviews, result.detail).toBeGreaterThan(result.reviewsBeforeUpdate);
  const rebased = `Rebased onto main ${result.movedMain.slice(0, 7)}, re-verifying.`;
  expect(result.summaries, result.detail).toContain(rebased);
  expect(result.thoughts, result.detail).not.toContain(rebased);
}, 120_000);

test("a task merges while a second task in the same repository also waits to merge", async () => {
  const layout = await repoLayout("paws-e2e-");
  const issues: TestIssue[] = [
    { id: "pair-a", identifier: "ENG-81", title: "Write a.txt" },
    { id: "pair-b", identifier: "ENG-82", title: "Write b.txt" },
  ];
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const client = githubClient(layout.bare, github);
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
          const response = await client.request(req);
          if (req.path !== "/graphql" || (await stateOf(db, "ENG-82")) === "merge_queue")
            return response;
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
      const scriptPath = path.join(layout.root, `pair-${sequence}.json`);
      const resultPath =
        input.purpose === "implement" ? path.join(layout.root, `pair-result-${sequence}.json`) : "";
      const file = sourceIdentifier(input.itemId) === "ENG-81" ? "a.txt" : "b.txt";
      const steps: FakeScript["steps"] =
        input.purpose === "implement"
          ? [
              { type: "fs_write", path: path.join(input.worktree, file), content: "done\n" },
              { type: "end" },
            ]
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
    await commitOnMain(layout.bare, "ok\n");
    await orchestrator.startIssue("pair-a");
    await orchestrator.startIssue("pair-b");
    const deadline = Date.now() + 80_000;
    while (Date.now() < deadline && (await stateOf(db, "ENG-81")) !== "merge_queue") {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    await setState(db, (await itemOf(db, "ENG-82"))!.id, "merge_queue");
    while (Date.now() < deadline && !(await settled(db, "ENG-81"))) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    expect(await stateOf(db, "ENG-81"), await debug(layout, db)).toBe("merged");
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}, 120_000);

test("PR publication posts one response, a restart adds nothing, and the merge keeps the agent's title and body", async () => {
  const layout = await repoLayout("paws-e2e-");
  const issues: TestIssue[] = [
    {
      id: "pr-tool",
      identifier: "ENG-90",
      title: "Write ok.txt",
      description: null,
    },
  ];
  const reopen = await reopenable(layout);
  let { store: db, close } = await reopen();
  let jobs = new JobLoop(db, systemClock);
  let outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const client = githubClient(layout.bare, github);
  const titles: string[] = [];
  let sequence = 0;
  let ciReady = false;
  const prompts: string[] = [];
  const attach = () =>
    attachTestWork({
      store: db,
      issues,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      ciReadDebounceMs: 0,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      publicationGitExec,
      githubForRepository: forGitHub(() => ({
        appId: "1",
        installationId: "2",
        privateKeyPem: PRIVATE_KEY,
        client: {
          async request(req) {
            if (req.method === "PUT" && req.path.endsWith("/merge"))
              titles.push((req.body as { commit_title?: string }).commit_title ?? "");
            if (req.path === "/graphql" && github.opened.length > 0 && !ciReady) {
              const body = fakeMergeReadiness(
                (req.body as { variables: { head: string } }).variables.head,
              );
              body.data.repository.object.statusCheckRollup.contexts.nodes = [
                { name: "ci", conclusion: null },
              ];
              return { status: 200, body };
            }
            return client.request(req);
          },
        },
      })),
      launch(input) {
        sequence += 1;
        if (input.purpose === "implement") prompts.push(input.prompt);
        const scriptPath = path.join(layout.root, `pr-tool-${sequence}.json`);
        const resultPath =
          input.purpose === "implement"
            ? path.join(layout.root, `pr-tool-result-${sequence}.json`)
            : "";
        const steps: FakeScript["steps"] =
          input.purpose === "implement"
            ? [
                writeOk(input.worktree, `revision-${prompts.length}\n`),
                {
                  type: "open_pull_request",
                  title: "Add ok.txt for the seeded check",
                  body: "Writes ok.txt.\n\nVerified with test -f ok.txt.",
                },
                { type: "end" },
              ]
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
  let orchestrator = attach();
  try {
    await orchestrator.startIssue("pr-tool");
    const deadline = Date.now() + 150_000;
    const responses = () => postedTexts(db, "response");
    while (Date.now() < deadline && github.opened.length === 0) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    expect(await stateOf(db, "ENG-90"), await debug(layout, db)).toBe("merge_queue");
    expect(github.merged).toHaveLength(0);
    expect(await responses()).toHaveLength(1);
    const firstResponse = (await responses())[0]!;
    expect(firstResponse).toMatchObject({
      itemId: (await itemOf(db, "ENG-90"))!.id,
      body: expect.stringContaining("https://github.com/"),
    });
    await wakeJobs(db, JOB_KIND.merge);
    await tickWithRestarts(jobs, orchestrator, db);
    expect(await responses()).toHaveLength(1);
    expect((await postedTexts(db)).at(-1)).toEqual(firstResponse);
    await orchestrator.shutdown();
    await outbox.idle();
    await close();
    ({ store: db, close } = await reopen());
    jobs = new JobLoop(db, systemClock);
    outbox = new OutboxDispatcher(db, systemClock);
    orchestrator = attach();
    await wakeJobs(db, JOB_KIND.merge);
    await tickWithRestarts(jobs, orchestrator, db);
    expect(await responses()).toHaveLength(1);
    expect((await postedTexts(db)).at(-1)).toEqual(firstResponse);
    ciReady = true;
    while (Date.now() < deadline && (await stateOf(db, "ENG-90")) !== "merged") {
      await wakeJobs(db, JOB_KIND.merge);
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    expect(await stateOf(db, "ENG-90"), await debug(layout, db)).toBe("merged");
    expect(prompts).toHaveLength(1);
    expect(github.opened).toHaveLength(1);
    expect(await responses()).toHaveLength(2);
    expect((await postedTexts(db)).at(-1)).toMatchObject({
      kind: "response",
      body: expect.stringContaining("Merged #"),
    });
    expect(github.opened[0]?.title).toBe("Add ok.txt for the seeded check");
    expect(titles).toEqual(
      github.merged.map((pull) => `Add ok.txt for the seeded check (#${pull.number})`),
    );
    expect(github.opened[0]?.body).toStartWith(
      "Writes ok.txt.\n\nVerified with test -f ok.txt.\n\n**Closeout: accepted**",
    );
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}, 180_000);

test("post_update posts one thought and refuses a second update within a minute", async () => {
  const layout = await repoLayout("paws-e2e-");
  const issues: TestIssue[] = [
    {
      id: "update-tool",
      identifier: "ENG-93",
      title: "Write ok.txt",
      description: null,
    },
  ];
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const resultPath = path.join(layout.root, "update-tool-result.json");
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
      client: githubClient(layout.bare, github),
    })),
    launch(input) {
      sequence += 1;
      const scriptPath = path.join(layout.root, `update-tool-${sequence}.json`);
      const steps: FakeScript["steps"] =
        input.purpose === "implement"
          ? [
              { type: "post_update", text: "Found the cause: ok.txt was never written." },
              { type: "post_update", text: "Tests pass." },
              writeOk(input.worktree),
              { type: "end" },
            ]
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
        args: [fakeAgent, input.purpose === "implement" ? resultPath : "", scriptPath],
        env: process.env,
      };
    },
  });
  try {
    await orchestrator.startIssue("update-tool");
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !existsSync(resultPath)) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    const result = JSON.parse(await readFile(resultPath, "utf8")) as FakeResult;
    expect(result.updates).toEqual([
      { ok: true, text: "Posted." },
      { ok: true, text: "Too soon. The next update is allowed in 60 seconds." },
    ]);
    while (Date.now() < deadline && !(await settled(db, "ENG-93"))) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    expect(await stateOf(db, "ENG-93"), await debug(layout, db)).toBe("merged");
    expect(
      (await postedTexts(db)).filter((update) => update.body.startsWith("Found the cause")),
    ).toMatchObject([{ kind: "thought", body: "Found the cause: ok.txt was never written." }]);
    expect((await postedTexts(db)).some((update) => update.body === "Tests pass.")).toBe(false);
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}, 120_000);

test("reply posts each answer as a response and refuses a sixth in one turn", async () => {
  const layout = await repoLayout("paws-e2e-");
  const issues: TestIssue[] = [
    {
      id: "reply-tool",
      identifier: "ENG-94",
      title: "Write ok.txt",
      description: null,
    },
  ];
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const resultPath = path.join(layout.root, "reply-tool-result.json");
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
      client: githubClient(layout.bare, github),
    })),
    launch(input) {
      sequence += 1;
      const scriptPath = path.join(layout.root, `reply-tool-${sequence}.json`);
      const steps: FakeScript["steps"] =
        input.purpose === "implement"
          ? [
              ...[1, 2, 3, 4, 5, 6].map((n) => ({ type: "reply" as const, text: `Answer ${n}.` })),
              writeOk(input.worktree),
              { type: "end" },
            ]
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
        args: [fakeAgent, input.purpose === "implement" ? resultPath : "", scriptPath],
        env: process.env,
      };
    },
  });
  try {
    await orchestrator.startIssue("reply-tool");
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !existsSync(resultPath)) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    const result = JSON.parse(await readFile(resultPath, "utf8")) as FakeResult;
    expect(result.updates).toEqual([
      ...[1, 2, 3, 4, 5].map(() => ({ ok: true, text: "Posted in the conversation." })),
      { ok: true, text: "Not posted: at most 5 replies per turn" },
    ]);
    while (Date.now() < deadline && !(await settled(db, "ENG-94"))) {
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    expect(await stateOf(db, "ENG-94"), await debug(layout, db)).toBe("merged");
    expect(
      (await postedTexts(db)).filter((update) => update.body.startsWith("Answer ")),
    ).toMatchObject([1, 2, 3, 4, 5].map((n) => ({ kind: "response", body: `Answer ${n}.` })));
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}, 120_000);

test.each([false, true])(
  "CI repair continues after PR completion and can ask for help: %s",
  async (ask) => {
    const layout = await repoLayout("paws-e2e-");
    const issues: TestIssue[] = [
      {
        id: "ci-fail",
        identifier: "ENG-91",
        title: "Write ok.txt",
        description: null,
      },
    ];
    const { db, close } = await tempStore();
    const queuedSummary = await queuedSummaries(db);
    const jobs = new JobLoop(db, systemClock);
    const outbox = new OutboxDispatcher(db, systemClock);
    const github = createFakeGitHub();
    const client = githubClient(layout.bare, github);
    const failedHeads = new Set<string>();
    const prompts: string[] = [];
    let sequence = 0;
    let implementRuns = 0;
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
            const head = (req.body as { variables: { head: string } }).variables.head;
            if (failedHeads.size > 0 && !failedHeads.has(head)) return client.request(req);
            failedHeads.add(head);
            const body = fakeMergeReadiness(head);
            body.data.repository.object.statusCheckRollup.contexts.nodes = [
              { name: "test", conclusion: "FAILURE", detailsUrl: "https://ci.example/1" },
            ];
            return { status: 200, body };
          },
        },
      })),
      launch(input) {
        sequence += 1;
        const scriptPath = path.join(layout.root, `ci-${sequence}.json`);
        const resultPath =
          input.purpose === "implement" ? path.join(layout.root, `ci-result-${sequence}.json`) : "";
        if (input.purpose === "implement") {
          implementRuns += 1;
          prompts.push(input.prompt);
        }
        const steps: FakeScript["steps"] =
          input.purpose === "implement"
            ? ask && implementRuns === 2
              ? [
                  {
                    type: "ask_team",
                    question: "Which CI fix should I use?",
                    options: ["Use the compatible fix"],
                  },
                  { type: "end" },
                ]
              : [writeOk(input.worktree, `ok-${implementRuns}\n`), { type: "end" }]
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
      await orchestrator.startIssue("ci-fail");
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && !(await settled(db, "ENG-91"))) {
        if (await openQuestion(db)) {
          expect((await askedQuestions(db)).at(-1)?.body).toContain("Which CI fix should I use?");
          expect(
            (await postedTexts(db)).filter((update) => update.kind === "response"),
          ).toHaveLength(1);
          await orchestrator.answerQuestion("Use the compatible fix");
        }
        if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
      }
      expect(await stateOf(db, "ENG-91"), await debug(layout, db)).toBe("merged");
      expect(implementRuns).toBe(ask ? 3 : 2);
      expect(prompts[1]).toContain("- test (https://ci.example/1)");
      expect((await postedTexts(db)).map((update) => update.body)).not.toContain(
        "CI: `test` failed. Sent back to the agent, fix 1 of 3.",
      );
      expect(await queuedSummary()).toContain(
        "CI: `test` failed. Sent back to the agent, fix 1 of 3.",
      );
      expect(await queuedSummary()).toContain("ENG-91: fixing CI (1 of 3)");
      expect((await postedTexts(db)).filter((update) => update.kind === "response")).toHaveLength(
        2,
      );
      if (ask) expect(prompts[2]).toContain("Use the compatible fix");
    } finally {
      await orchestrator.shutdown().catch(() => undefined);
      await close();
      await layout.cleanup();
    }
  },
  120_000,
);

test("a tracker rate limit during a run waits for the reset and merges instead of failing", async () => {
  const result = await runCiFix({ failRounds: 0, rateLimitFirstLaunch: true });
  expect(result.state, result.detail).toBe("merged");
  expect(result.implementRuns, result.detail).toBe(1);
  expect(
    result.bodies.filter((body) => body.includes("rate-limiting")),
    result.detail,
  ).toEqual([]);
}, 120_000);
