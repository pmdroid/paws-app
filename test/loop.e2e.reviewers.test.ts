import { askedQuestions, attachTestWork, postedTexts, type TestIssue } from "./start-work";
import { useFixtureAgents } from "./fixture-agents";
import { writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

import path from "node:path";

import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { worktreePath } from "../src/acp";
import type { FakeScript } from "../src/acp/testing/script";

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
  write,
  wakeJobs,
  setState,
  cancelPendingJobs,
  reopenable,
  queuedSummaries,
  debug,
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
    profiles: async () => ({
      implementer: { agent: "claude", model: null },
      reviewer: { agent: "codex", model: null },
    }),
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
      policyDigest: "policy",
      round: 1,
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
      policyDigest: "policy",
      round: 1,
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
    const agent = "codex";
    useFixtureAgents(
      configPath,
      sameModel
        ? { implementer: { agent, model: null }, reviewer: { agent, model: "model-a" } }
        : { implementer: { agent, model: "model-a" }, reviewer: { agent, model: "model-b" } },
    );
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
          useFixtureAgents(configPath, { implementer: { agent: "opencode", model: null } });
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
          provider: "openai",
        });
        expect(
          launches
            .filter((launch) => launch.purpose === "review")
            .every(
              (launch) =>
                JSON.stringify(launch.profile) ===
                JSON.stringify({ agent: "codex", model: "model-b", provider: "openai" }),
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
      useFixtureAgents(layout.pawsRoot, {
        implementer: { agent: "claude", model: "test-new-implementer" },
        reviewer: { agent: "codex", model: "test-codex-model" },
      });
      expect(
        await orchestrator.answerQuestion("Restart implementation using the configured profiles"),
      ).toBe("answered");
      for (let tick = 0; tick < 10; tick += 1)
        if ((await tickWithRestarts(jobs, orchestrator, db)) === null) break;
      expect(await stateOf(db, "ENG-30"), await debug(layout, db)).toBe("merged");
      expect((await getWorkItem(db, item.id))?.currentRunId).toBe(initialRun);
      expect(launched.filter((purpose) => purpose === "implement")).toHaveLength(2);
      expect(github.merged).toHaveLength(1);
      expect(implementerProfiles.at(-1)).toEqual({
        agent: "claude",
        model: "test-new-implementer",
        provider: "anthropic",
      });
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
        "ENG-31: waiting to merge",
        ...(movedHead ? ["ENG-31: waiting for GitHub CI", "ENG-31: waiting to merge"] : []),
        "ENG-31: merged",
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
