import { useFixtureSettings } from "./fixture-agent-defaults";
import { existsSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";

import path from "node:path";

import { afterEach, expect, mock, spyOn, test } from "bun:test";

import { GROK_AGENT_ARGS, worktreePath } from "../src/acp";
import type { FakeResult, FakeScript } from "../src/acp/testing/script";

import { JOB_KIND, systemClock } from "../src/core";
import {
  JobLoop,
  bindWorkItemRepository,
  accrueAwake,
  configureWorkItem,
  failWorkItem,
  getWorkItemRepository,
  listWorkItems,
  OutboxDispatcher,
  getWorkItem,
  listJobs,
  listCloseoutRecoveries,
  listRuns,
  listArtifacts,
  listEvidence,
  listOutbox,
} from "../src/db";
import { createFakeGitHub, type GitHubTokenProvider } from "../src/github";
import { createFakeTracker, createLinearFileTransfer, type SessionUpdate } from "../src/linear";
import { createEvidenceStore } from "../src/evidence";
import { findOpenQuestion, getQuestion } from "../src/questions";
import { handleStatusRequest, parseIssueDetailResponse } from "../src/dashboard";
import {
  attachOrchestrator,
  createAcpCodexReviewer,
  KEEPALIVE_MS,
  type AgentLaunch,
} from "../src/loop";
import {
  CLOSEOUT_POLICY,
  emptyReview,
  gitIdentity,
  githubClient,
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
  commitOnMain,
  demoScript,
  scriptFor,
  linearEvent,
  write,
  reopenable,
  delegationMerged,
  branchOf,
  debug,
  sourceIdentifier,
  taskPath,
} from "./loop-e2e-support";
import type { DemoSeed } from "./loop-e2e-support";

afterEach(() => mock.restore());

test.each([false, true, "cap"] as const)(
  "Closeout repairs publish live progress to Linear and the dashboard, stopped: %s",
  async (stop) => {
    const layout = await repoLayout("paws-e2e-");
    const { db, close } = await tempStore();
    const tracker = createFakeTracker([
      {
        linearIssueId: "repair",
        identifier: "ENG-302",
        title: "Repair missing output",
        description: null,
        subIssues: [],
      },
    ]);
    const jobs = new JobLoop(db, systemClock);
    const outbox = new OutboxDispatcher(db, systemClock);
    let implementationTurns = 0;
    let entered = "";
    let release = "";
    const heartbeats: (() => void)[] = [];
    const interval = globalThis.setInterval;
    const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((
      handler: () => void,
      delay?: number,
    ) => {
      if (delay === KEEPALIVE_MS) heartbeats.push(handler);
      return interval(handler, delay);
    }) as typeof setInterval);
    const orchestrator = attachOrchestrator({
      store: db,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      tracker,
      caps: { maxAwakeMs: 3 * 60 * 60 * 1000 },
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      launch(input) {
        const fixing =
          input.purpose === "fix" || (input.purpose === "implement" && ++implementationTurns > 1);
        if (fixing) {
          entered = path.join(input.worktree, "fix-entered");
          release = path.join(input.worktree, "fix-release");
        }
        const scriptPath = path.join(layout.root, `repair-${input.purpose}.json`);
        const script: FakeScript = {
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps:
            input.purpose === "review"
              ? emptyReview().steps
              : fixing
                ? [
                    {
                      type: "update",
                      update: {
                        sessionUpdate: "plan",
                        entries: [
                          {
                            content: "Repair missing output",
                            priority: "high",
                            status: "in_progress",
                          },
                        ],
                      },
                    },
                    {
                      type: "update",
                      update: {
                        sessionUpdate: "agent_thought_chunk",
                        content: { type: "text", text: "PRIVATE_FIX_REASONING" },
                      },
                    },
                    ...["Fixing the ", "missing output."].map((text) => ({
                      type: "update" as const,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text },
                      },
                    })),
                    {
                      type: "update",
                      update: {
                        sessionUpdate: "tool_call",
                        toolCallId: "repair",
                        title: "Write repaired output",
                        status: "in_progress",
                      },
                    },
                    {
                      type: "terminal",
                      command: "bun",
                      args: [
                        "-e",
                        `await Bun.write(${JSON.stringify(entered)}, "ready"); while (!(await Bun.file(${JSON.stringify(release)}).exists())) await Bun.sleep(10);`,
                      ],
                    },
                    writeOk(input.worktree),
                    { type: "end" },
                  ]
                : [
                    {
                      type: "fs_write",
                      path: path.join(input.worktree, "candidate.txt"),
                      content: "needs repair",
                    },
                    { type: "end" },
                  ],
        };
        writeFileSync(scriptPath, JSON.stringify(script));
        return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
      },
    });
    let running: Promise<unknown> | undefined;
    let capped: string | null | undefined;
    try {
      await orchestrator.onLinearEvent(linearEvent("created", null, null, "repair"));
      running = tickWithRestarts(jobs, orchestrator, db);
      for (let i = 0; i < 1_000 && !existsSync(entered); i++) await Bun.sleep(10);
      expect(existsSync(entered), await debug(layout, db)).toBe(true);
      // Plan and summary are throttled to one request per 30 seconds, so check the newest
      // version queued for Linear rather than waiting for it to be sent.
      const metadata = async (op: string) =>
        (await listOutbox(db)).findLast((row) => row.op === op && row.status !== "dropped")
          ?.payload as SessionUpdate | undefined;
      const progressDeadline = performance.now() + 10_000;
      while (
        performance.now() < progressDeadline &&
        (!tracker.progress.some((update) => /fix attempt 1 of 2/i.test(update.body)) ||
          (await metadata("linear.session.summary"))?.summary !==
            "ENG-302: fixing Closeout findings (1 of 2)" ||
          (await metadata("linear.session.plan"))?.plan?.[0]?.status !== "inProgress" ||
          (await metadata("linear.session.plan"))?.plan?.[0]?.content !== "Repair missing output")
      ) {
        while ((await outbox.tick()).length > 0) await outbox.idle();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(tracker.progress.map((update) => update.body)).not.toContain(
        "Fixing the missing output.",
      );
      expect(tracker.progress.map((update) => update.body)).not.toContain("Write repaired output");
      expect(tracker.progress.some((update) => /fix attempt 1 of 2/i.test(update.body))).toBe(true);
      expect((await metadata("linear.session.summary"))?.summary).toBe(
        "ENG-302: fixing Closeout findings (1 of 2)",
      );
      expect((await metadata("linear.session.plan"))?.plan?.[0]).toEqual({
        content: "Repair missing output",
        status: "inProgress",
      });
      for (const heartbeat of heartbeats) heartbeat();
      await orchestrator.flushPosts();
      while ((await outbox.tick()).length > 0) await outbox.idle();
      // The keepalive names the agent's current step ahead of the fix-round line.
      expect(tracker.progress.at(-1)?.body).toBe("Step 1 of 1: Repair missing output.");
      const response = await handleStatusRequest(
        new Request("http://localhost/api/issues/ENG-302"),
        { store: db },
      );
      const parsed = parseIssueDetailResponse(await response!.json());
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error("Invalid issue detail");
      const run = parsed.response.runs.find((entry) => entry.itemId === "ENG-302");
      expect(run?.activity.map((entry) => entry.text)).not.toContain("Fixing the missing output.");
      expect(run?.summary).toContain("Step 1 of 1: Repair missing output.");
      expect(JSON.stringify(tracker.progress)).not.toContain("PRIVATE_FIX_REASONING");
      expect(JSON.stringify(parsed.response)).not.toContain("PRIVATE_FIX_REASONING");
      if (stop === true) {
        await orchestrator.onLinearEvent(linearEvent("prompted", null, "stop"));
        await running;
        const item = (await listWorkItems(db))[0]!;
        expect((await getWorkItem(db, item.id))?.state, await debug(layout, db)).toBe("paused");
        await orchestrator.onLinearEvent(linearEvent("prompted", "Continue the repair", null));
        expect((await getWorkItem(db, item.id))?.state).toBe("queued");
        expect(
          (await listJobs(db)).findLast((job) => job.queue === JOB_KIND.resume)?.payload,
        ).toMatchObject({ reason: "follow_up", handoff: "Continue the repair" });
        running = tickWithRestarts(jobs, orchestrator, db);
      }
      if (stop === "cap") {
        const item = (await listWorkItems(db))[0]!;
        await configureWorkItem(db, item.id, { limits: { fixes: 1_000 } });
        const since = item.lastMonoMs ?? systemClock.mono();
        expect(await accrueAwake(db, item.id, since + 1_000, Date.now(), since)).toMatchObject({
          asked: true,
          stopAgent: true,
        });
        await orchestrator.stopAgent(item.id);
        await running;
        await jobs.tick(["item.ask"]);
        expect((await getWorkItem(db, item.id))?.state, await debug(layout, db)).toBe(
          "awaiting_input",
        );
        capped = (await getWorkItem(db, item.id))!.currentRunId;
        await orchestrator.onLinearEvent(linearEvent("prompted", "Continue the repair", null));
        expect(await getWorkItem(db, item.id)).toMatchObject({
          state: "queued",
          cancelRequested: false,
          fixMs: 0,
          maxAwakeMs: 3 * 60 * 60 * 1000,
        });
        running = tickWithRestarts(jobs, orchestrator, db);
      }
      if (release) writeFileSync(release, "go");
      await running;
      while ((await outbox.tick()).length > 0) await outbox.idle();
      expect(await stateOf(db, "ENG-302")).toBe("merge_queue");
      if (capped !== undefined) expect((await listWorkItems(db))[0]!.currentRunId).not.toBe(capped);
    } finally {
      intervalSpy.mockRestore();
      if (release) writeFileSync(release, "go");
      await running;
      await orchestrator.shutdown();
      await close();
      await layout.cleanup();
    }
  },
  60_000,
);

test("a task retried after failing moves its Linear issue to started again", async () => {
  const layout = await repoLayout("paws-e2e-");
  const { db, close } = await tempStore();
  const tracker = createFakeTracker([
    {
      linearIssueId: "retry",
      identifier: "ENG-303",
      title: "Retry after a cap",
      description: null,
      subIssues: [],
    },
  ]);
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  let launches = 0;
  const entered = (launch: number) => path.join(layout.root, `entered-${launch}`);
  const release = path.join(layout.root, "release");
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    caps: { maxAwakeMs: 3 * 60 * 60 * 1000 },
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    launch(input) {
      const launch = input.purpose === "implement" ? ++launches : 0;
      const scriptPath = path.join(layout.root, `retry-${input.purpose}-${launch}.json`);
      const script: FakeScript = {
        model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
        steps:
          input.purpose === "review"
            ? emptyReview().steps
            : [
                {
                  type: "terminal",
                  command: "bun",
                  args: [
                    "-e",
                    `await Bun.write(${JSON.stringify(entered(launch))}, "ready"); while (!(await Bun.file(${JSON.stringify(release)}).exists())) await Bun.sleep(10);`,
                  ],
                },
                writeOk(input.worktree),
                { type: "end" },
              ],
      };
      writeFileSync(scriptPath, JSON.stringify(script));
      return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
    },
  });
  const started = () => tracker.statuses.filter((update) => update.stateType === "started");
  const waitFor = async (file: string) => {
    for (let i = 0; i < 1_000 && !existsSync(file); i++) await Bun.sleep(10);
    expect(existsSync(file), await debug(layout, db)).toBe(true);
  };
  let running: Promise<unknown> | undefined;
  try {
    await orchestrator.onLinearEvent(linearEvent("created", null, null, "retry"));
    running = tickWithRestarts(jobs, orchestrator, db);
    await waitFor(entered(1));
    while ((await outbox.tick()).length > 0) await outbox.idle();
    expect(started()).toHaveLength(1);
    const item = (await listWorkItems(db))[0]!;
    await failWorkItem(db, item, "run_error", "The run failed.", Date.now());
    expect((await getWorkItem(db, item.id))?.state).toBe("failed");
    await orchestrator.onLinearEvent(linearEvent("prompted", "Try again", null));
    await running;
    running = tickWithRestarts(jobs, orchestrator, db);
    await waitFor(entered(2));
    while ((await outbox.tick()).length > 0) await outbox.idle();
    expect(started(), await debug(layout, db)).toHaveLength(2);
  } finally {
    writeFileSync(release, "go");
    await running;
    await orchestrator.shutdown();
    await close();
    await layout.cleanup();
  }
}, 30_000);

test("a first run starts with main fetched, and a retried run with the main that moved while it was failed", async () => {
  const layout = await repoLayout("paws-e2e-");
  const { db, close } = await tempStore();
  const tracker = createFakeTracker([
    {
      linearIssueId: "moved",
      identifier: "ENG-304",
      title: "Retry after main moved",
      description: null,
      subIssues: [],
    },
  ]);
  const client = githubClient(layout.bare, createFakeGitHub());
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  let launches = 0;
  const entered = (launch: number) => path.join(layout.root, `moved-entered-${launch}`);
  const release = path.join(layout.root, "moved-release");
  const upstreamAtLaunch: string[] = [];
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    caps: { maxAwakeMs: 3 * 60 * 60 * 1000 },
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    publicationGitExec,
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client,
    }),
    launch(input) {
      const launch = input.purpose === "implement" ? ++launches : 0;
      if (launch > 0) {
        const upstream = Bun.spawnSync([
          "git",
          "-C",
          input.worktree,
          "rev-parse",
          "--verify",
          "--quiet",
          "refs/paws/upstream-main",
        ]);
        upstreamAtLaunch.push(upstream.stdout.toString().trim());
      }
      const scriptPath = path.join(layout.root, `moved-${input.purpose}-${launch}.json`);
      const script: FakeScript = {
        model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
        steps:
          input.purpose === "review"
            ? emptyReview().steps
            : [
                {
                  type: "terminal",
                  command: "bun",
                  args: [
                    "-e",
                    `await Bun.write(${JSON.stringify(entered(launch))}, "ready"); while (!(await Bun.file(${JSON.stringify(release)}).exists())) await Bun.sleep(10);`,
                  ],
                },
                writeOk(input.worktree),
                { type: "end" },
              ],
      };
      writeFileSync(scriptPath, JSON.stringify(script));
      return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
    },
  });
  const waitFor = async (file: string) => {
    for (let i = 0; i < 1_000 && !existsSync(file); i++) await Bun.sleep(10);
    expect(existsSync(file), await debug(layout, db)).toBe(true);
  };
  let running: Promise<unknown> | undefined;
  try {
    await orchestrator.onLinearEvent(linearEvent("created", null, null, "moved"));
    running = tickWithRestarts(jobs, orchestrator, db);
    await waitFor(entered(1));
    expect(upstreamAtLaunch[0]).toBe(
      (await exec("git", ["--git-dir", layout.bare, "rev-parse", "main"])).stdout.trim(),
    );
    const item = (await listWorkItems(db))[0]!;
    await failWorkItem(db, item, "run_error", "The run failed.", Date.now());
    expect((await getWorkItem(db, item.id))?.state).toBe("failed");
    await commitOnMain(layout.bare, "merged by hand\n", "hand.txt");
    const movedMain = (
      await exec("git", ["--git-dir", layout.bare, "rev-parse", "main"])
    ).stdout.trim();
    await orchestrator.onLinearEvent(linearEvent("prompted", "Try again", null));
    await running;
    running = tickWithRestarts(jobs, orchestrator, db);
    await waitFor(entered(2));
    expect(upstreamAtLaunch.at(-1), await debug(layout, db)).toBe(movedMain);
  } finally {
    writeFileSync(release, "go");
    await running;
    await orchestrator.shutdown();
    await close();
    await layout.cleanup();
  }
}, 30_000);

test("a frontend change without visual proof gets a fix round, publishes 16 screenshots, posts one evidence thought, and Closeout accepts", async () => {
  const layout = await repoLayout("paws-e2e-");
  const seed = path.join(layout.root, "seed");
  await writeFile(
    path.join(seed, ".agents", "closeout.yaml"),
    `${CLOSEOUT_POLICY.replace("  scope: task\n", "  scope: task\n  fix_rounds_per_item: 35\n")}  - id: visual-proof
    kind: evidence
    gate: beforePR
    paths: ["web/**"]
    hint: Screenshot the changed page.
`,
  );
  await exec("git", ["-C", seed, "commit", "-qam", "require visual proof"]);
  await exec("git", ["-C", seed, "push", "-q", "origin", "HEAD:main"]);
  const { db, close } = await tempStore();
  const tracker = createFakeTracker([
    {
      linearIssueId: "page",
      identifier: "ENG-303",
      title: "Restyle the page",
      description: null,
      subIssues: [],
    },
  ]);
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const prompts = new Map<string, string>();
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    caps: { maxAwakeMs: 3 * 60 * 60 * 1000 },
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    evidence: {
      publicUrl: "https://paws.example",
      store: createEvidenceStore({
        store: db,
        root: path.join(layout.pawsRoot, "evidence"),
      }),
    },
    launch(input) {
      prompts.set(input.purpose, input.prompt);
      const scriptPath = path.join(layout.root, `proof-${input.purpose}.json`);
      const script: FakeScript = {
        model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
        steps:
          input.purpose === "review"
            ? emptyReview().steps
            : input.purpose === "fix"
              ? [
                  {
                    type: "terminal",
                    command: "bun",
                    cwd: input.worktree,
                    args: [
                      "-e",
                      "for (let i = 0; i < 16; i++) await Bun.write(`shot-${i}.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, i]))",
                    ],
                  },
                  ...Array.from({ length: 16 }, (_, index) => ({
                    type: "publish_artifact" as const,
                    path: `shot-${index}.png`,
                    checkId: "visual-proof",
                  })),
                  { type: "end" },
                ]
              : [
                  writeOk(input.worktree),
                  {
                    type: "fs_write",
                    path: path.join(input.worktree, "web", "page.html"),
                    content: "<main>restyled</main>\n",
                  },
                  { type: "end" },
                ],
      };
      writeFileSync(scriptPath, JSON.stringify(script));
      return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
    },
  });
  try {
    await orchestrator.onLinearEvent(linearEvent("created", null, null, "page"));
    await tickWithRestarts(jobs, orchestrator, db);
    expect(await stateOf(db, "ENG-303"), await debug(layout, db)).toBe("merge_queue");
    const fixes = tracker.progress.filter((update) => update.body.startsWith("Fixing Closeout"));
    // Evidence checks have no attempt limit, so only the 35 fix rounds bound this repair.
    expect(fixes.map((update) => update.body)).toEqual([
      "Fixing Closeout findings for ENG-303, fix attempt 1 of 35.",
    ]);
    expect(prompts.get("fix")).toContain("visual-proof (evidence): failed");
    expect(prompts.get("fix")).toContain('publish_artifact with checkId "visual-proof"');
    const item = (await listWorkItems(db)).find((entry) => entry.linearIdentifier === "ENG-303")!;
    expect(await listEvidence(db, item.id)).toHaveLength(16);
    // One thought for the check, with the count and the Paws link; the images stay in Paws.
    const link = "https://paws.example/dashboard/issues/ENG-303#evidence-gallery";
    const evidence = tracker.progress.filter((update) => update.body.includes("Closeout evidence"));
    expect(evidence.map((update) => [update.kind, update.body])).toEqual([
      [
        "thought",
        `Closeout evidence for \`visual-proof\`: 16 screenshots. See them in Paws: ${link}`,
      ],
    ]);
    expect(tracker.progress.some((update) => update.body.includes("!["))).toBe(false);
    expect(tracker.attachments).toEqual([]);
  } finally {
    await orchestrator.shutdown();
    await close();
    await layout.cleanup();
  }
}, 60_000);

test("a bound two-item delegation asks, verifies and merges in its repository after the default changes", async () => {
  const layout = await repoLayout("paws-e2e-");
  const tracker = createFakeTracker([
    {
      linearIssueId: "parent",
      identifier: "ENG-1",
      title: "Add CSV export",
      description:
        "Design: ![diagram](https://uploads.linear.app/workspace/input.png?signature=expires)",
      subIssues: [
        { linearIssueId: "iss-2", identifier: "ENG-2", title: "Export rows" },
        { linearIssueId: "iss-3", identifier: "ENG-3", title: "Export the header" },
      ],
    },
  ]);
  tracker.deps.set("iss-2", [{ blockerLinearIssueId: "iss-2", blockedLinearIssueId: "iss-3" }]);
  const github = createFakeGitHub();
  const client = githubClient(layout.bare, github);
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const results = new Map<string, string>();
  let scripts = 0;
  const implementationLaunches: string[] = [];
  const repository = { owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare };
  const selectedRepositories: unknown[] = [];
  const launch: AgentLaunch = (input) => {
    if (input.purpose === "implement") implementationLaunches.push(sourceIdentifier(input.itemId));
    scripts += 1;
    const scriptPath = path.join(layout.root, `script-${scripts}.json`);
    const resultPath = path.join(layout.root, `result-${scripts}.json`);
    results.set(`${input.purpose}:${sourceIdentifier(input.itemId)}`, resultPath);
    writeFileSync(
      scriptPath,
      JSON.stringify({
        ...(() => {
          const script = scriptFor(input);
          if (
            input.purpose === "implement" &&
            sourceIdentifier(input.itemId) === "ENG-2" &&
            input.prompt.includes("Handoff from the previous session.")
          )
            script.steps.splice(script.steps.length - 1, 0, {
              type: "publish_artifact",
              path: "ok.txt",
            });
          return script;
        })(),
        model:
          input.profile?.agent === "codex" || input.role === "reviewer"
            ? "test-codex-model"
            : "test-claude-model",
      }),
    );
    return {
      command: process.execPath,
      args: [fakeAgent, resultPath, scriptPath],
      env: process.env,
    };
  };
  let uploadedDuringCode = false;
  let inputDownloads = 0;
  const artifactFiles = createLinearFileTransfer({
    client: {
      async query() {
        return {
          fileUpload: {
            success: true,
            uploadFile: {
              uploadUrl: "https://storage.example/upload?signature=host-only",
              assetUrl: "https://uploads.linear.app/workspace/result",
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
      if (request?.method !== "PUT") {
        inputDownloads++;
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": "image/png" },
        });
      }
      expect(await stateOf(db, "ENG-2")).toBe("running");
      expect(github.opened).toHaveLength(0);
      expect(tracker.progress.some((update) => update.kind === "response")).toBe(false);
      uploadedDuringCode = true;
      return new Response(null, { status: 200 });
    },
  });
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    linearTaskModes: true,
    files: artifactFiles,
    secretsDir: path.join(layout.pawsRoot, "secrets"),
    publicationGitExec,
    githubForRepository(selected) {
      selectedRepositories.push(selected);
      expect(selected).toEqual(repository);
      return { appId: "1", installationId: "2", privateKeyPem: PRIVATE_KEY, client };
    },
    launch,
  });

  const interval = globalThis.setInterval;
  const keepAliveTicks: Array<() => void> = [];
  const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((
    handler: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === KEEPALIVE_MS) keepAliveTicks.push(() => handler(...args));
    return interval(handler, delay, ...args);
  }) as typeof setInterval);
  let delivered = false;
  let whileAsking = "";
  let stop = false;
  const answerer = (async () => {
    for (;;) {
      if (stop) return;
      const question = tracker.questions.at(-1);
      if (question && !delivered) {
        delivered = true;
        const publicUpdates = tracker.progress.length;
        expect(keepAliveTicks.length).toBeGreaterThan(0);
        for (const tick of keepAliveTicks) tick();
        await outbox.idle();
        expect(tracker.progress).toHaveLength(publicUpdates);
        whileAsking = `${(await stateOf(db, "ENG-2")) ?? "missing"}/${(await stateOf(db, "ENG-3")) ?? "missing"}`;
        expect(tracker.progress.some((update) => update.kind === "response")).toBe(false);
        await orchestrator.onLinearEvent(linearEvent("prompted", "yes", null));
      }
      await Bun.sleep(20);
    }
  })();

  try {
    await orchestrator.onLinearEvent(linearEvent("created", null, null, "parent"));
    for (const item of await listWorkItems(db))
      await bindWorkItemRepository(db, item.id, repository);
    const deadline = Date.now() + 80_000;
    let idle = 0;
    while (Date.now() < deadline && !(await delegationMerged(db))) {
      const job = await tickWithRestarts(jobs, orchestrator, db);
      if (job === null) {
        idle += 1;
        if (idle > 3) break;
        await Bun.sleep(20);
      } else {
        idle = 0;
      }
    }
    stop = true;
    await answerer;

    expect(whileAsking, await debug(layout, db)).toBe("awaiting_input/queued");
    expect(tracker.progress.some((update) => update.body.includes("Epic complete"))).toBe(false);
    expect(tracker.progress.some((update) => update.body.includes("Epic abandoned"))).toBe(false);
    expect(
      tracker.sessionUpdates.some((update) =>
        update.addedExternalUrls?.some((link) => link.label === "Pull request"),
      ),
    ).toBe(true);
    const completedPlan = tracker.sessionUpdates.findLast((update) => update.plan)?.plan;
    expect(
      completedPlan
        ?.filter((step) =>
          ["Verify changes", "Open pull request", "Merge verified changes"].includes(step.content),
        )
        .map((step) => step.content),
    ).toEqual(["Verify changes", "Open pull request", "Merge verified changes"]);
    expect(completedPlan?.map((step) => step.content)).toContain("Wait for GitHub CI");
    expect(completedPlan?.every((step) => step.status === "completed")).toBe(true);

    expect(
      tracker.progress.some((update) => update.body.includes("Need a product decision.")),
    ).toBe(false);
    expect(tracker.progress.some((update) => update.body.includes("Adding the header."))).toBe(
      false,
    );
    const question = tracker.questions[0];
    expect(question?.options).toEqual(["yes", "no"]);
    expect(question?.body).toContain("Include archived rows?");
    expect(question?.body).toContain("answer in your own words");
    const asked = JSON.parse(await readFile(results.get("implement:ENG-2") ?? "", "utf8")) as {
      prompts?: unknown[];
    };
    expect(JSON.stringify(asked.prompts)).toContain("Answer: yes");
    const kinds = new Set(tracker.progress.map((update) => update.kind));
    expect(kinds.has("thought")).toBe(true);
    expect(kinds.has("action")).toBe(true);
    expect(kinds.has("response")).toBe(true);
    expect(await delegationMerged(db), await debug(layout, db)).toBe(true);
    expect(await stateOf(db, "ENG-2"), await debug(layout, db)).toBe("merged");
    expect(await stateOf(db, "ENG-3"), await debug(layout, db)).toBe("merged");
    expect(github.opened.map((pull) => pull.head)).toEqual(
      await Promise.all(["ENG-2", "ENG-3"].map((identifier) => branchOf(db, identifier))),
    );
    expect(github.opened.map((pull) => pull.body.split("\n")[0])).toEqual([
      "Fixes ENG-2",
      "Fixes ENG-3",
    ]);
    expect(github.opened[0]?.body).toContain("Closeout:");
    expect(github.opened[1]?.body).toContain(" · 0 fix attempts · ");
    expect(github.merged).toHaveLength(2);
    expect(implementationLaunches).toEqual(["ENG-2", "ENG-2", "ENG-3"]);
    expect(uploadedDuringCode).toBe(true);
    expect(inputDownloads).toBe(1);
    const inputTrace = JSON.parse(await readFile(results.get("implement:ENG-2")!, "utf8")) as {
      prompts: unknown[];
    };
    expect(JSON.stringify(inputTrace.prompts)).toContain(".paws-linear-inputs");
    expect(JSON.stringify(inputTrace.prompts)).not.toContain("signature=expires");
    const artifactItem = (await listWorkItems(db)).find((item) => item.linearIssueId === "iss-2")!;
    expect(await listArtifacts(db, artifactItem.id)).toHaveLength(1);
    expect((await listArtifacts(db, artifactItem.id))[0]?.state).toBe("uploaded");
    const artifactIndex = tracker.progress.findIndex((update) =>
      update.body.includes("https://uploads.linear.app/workspace/result"),
    );
    expect(artifactIndex).toBeGreaterThanOrEqual(0);
    expect(tracker.progress[artifactIndex]?.kind).toBe("thought");
    expect(selectedRepositories.length).toBeGreaterThanOrEqual(4);
    for (const item of await listWorkItems(db)) {
      expect(await getWorkItemRepository(db, item.id)).toEqual(repository);
    }
    const completedUpdates = tracker.progress.length;
    for (const tick of keepAliveTicks) tick();
    await outbox.idle();
    expect(tracker.progress).toHaveLength(completedUpdates);
    expect(tracker.progress.some((update) => update.body.includes("Epic complete"))).toBe(false);
  } finally {
    intervalSpy.mockRestore();
    stop = true;
    await answerer;
    await close();
    await layout.cleanup();
  }
}, 90_000);

test("the demo delegation merges three pull requests with gh auth", async () => {
  const seed = JSON.parse(
    await readFile(new URL("../examples/paws-demo/epic/epic.json", import.meta.url), "utf8"),
  ) as DemoSeed;
  const layout = await repoLayout("paws-e2e-");
  const parentId = "lin-parent";
  const children = seed.children.map((child, index) => ({
    ...child,
    linearIssueId: `lin-${child.slug}`,
    identifier: `ENG-${index + 2}`,
  }));
  const bySlug = new Map(children.map((child) => [child.slug, child]));
  const tracker = createFakeTracker([
    {
      linearIssueId: parentId,
      identifier: "ENG-1",
      title: seed.parent.title,
      description: seed.parent.description,
      subIssues: children.map((child) => ({
        linearIssueId: child.linearIssueId,
        identifier: child.identifier,
        title: child.title,
      })),
    },
  ]);
  const edges = children.flatMap((child) =>
    child.blockedBy.map((slug) => ({
      blockerLinearIssueId: bySlug.get(slug)?.linearIssueId ?? slug,
      blockedLinearIssueId: child.linearIssueId,
    })),
  );
  for (const id of [parentId, ...children.map((child) => child.linearIssueId)]) {
    tracker.deps.set(id, edges);
  }
  const github = createFakeGitHub();
  const apiPaths: string[] = [];
  const client = githubClient(layout.bare, github, apiPaths);
  const tokenProvider: GitHubTokenProvider = {
    mode: "token",
    async tokenFor() {
      return "ghp_gh_auth";
    },
  };
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const fixPrompts: string[] = [];
  let scripts = 0;
  const launch: AgentLaunch = (input) => {
    if (input.purpose === "fix") fixPrompts.push(input.prompt);
    scripts += 1;
    const scriptPath = path.join(layout.root, `demo-script-${scripts}.json`);
    writeFileSync(
      scriptPath,
      JSON.stringify({
        ...demoScript(input),
        model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
      }),
    );
    return {
      command: process.execPath,
      args: [fakeAgent, "", scriptPath],
      env: process.env,
    };
  };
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
      appId: "",
      installationId: "",
      privateKeyPem: "",
      client,
      tokenProvider,
    }),
    launch,
  });

  const askIssue = bySlug.get("archived-rows");
  if (askIssue === undefined) throw new Error("demo seed is missing archived-rows");
  let delivered = false;
  let whileAsking = "";
  let stop = false;
  const answerer = (async () => {
    for (;;) {
      if (stop) return;
      const question = tracker.questions.find((asked) =>
        asked.body.includes("Include archived rows?"),
      );
      if (question && !delivered) {
        delivered = true;
        whileAsking = (await Promise.all(children.map((child) => stateOf(db, child.identifier))))
          .map((state) => state ?? "missing")
          .join("/");
        await orchestrator.onLinearEvent(linearEvent("prompted", "yes", null));
      }
      await Bun.sleep(20);
    }
  })();

  try {
    await orchestrator.onLinearEvent(linearEvent("created", null, null, parentId));
    const deadline = Date.now() + 90_000;
    let idle = 0;
    while (Date.now() < deadline && !(await delegationMerged(db))) {
      const job = await tickWithRestarts(jobs, orchestrator, db);
      if (job === null) {
        idle += 1;
        if (idle > 3) break;
        await Bun.sleep(20);
      } else {
        idle = 0;
      }
    }
    stop = true;
    await answerer;

    expect(whileAsking, await debug(layout, db)).toBe("merged/merged/awaiting_input");
    expect(askIssue.title).toContain("Include archived rows?");
    const question = tracker.questions.find((asked) =>
      asked.body.includes("Include archived rows?"),
    );
    expect(JSON.stringify(question?.options)).toContain("yes");
    expect(JSON.stringify(question?.options)).toContain("no");
    expect(await delegationMerged(db), await debug(layout, db)).toBe(true);
    expect(
      await Promise.all(children.map((child) => stateOf(db, child.identifier))),
      await debug(layout, db),
    ).toEqual(["merged", "merged", "merged"]);
    expect(github.opened.map((pull) => pull.head)).toEqual(
      await Promise.all(["ENG-2", "ENG-3", "ENG-4"].map((identifier) => branchOf(db, identifier))),
    );
    expect(github.opened.map((pull) => pull.body.split("\n")[0])).toEqual([
      "Fixes ENG-2",
      "Fixes ENG-3",
      "Fixes ENG-4",
    ]);
    expect(github.opened[0]?.body).toContain(" · 0 fix attempts · ");
    expect(fixPrompts.some((prompt) => prompt.includes("P1") && prompt.includes("failOn"))).toBe(
      true,
    );
    const history = await readFile(
      path.join(layout.pawsRoot, "runs", await taskPath(db, "ENG-2"), "closeout-history.jsonl"),
      "utf8",
    );
    expect(history).toContain("failOn P1");
    expect(github.merged).toHaveLength(3);
    expect(apiPaths.some((apiPath) => apiPath.endsWith("/access_tokens"))).toBe(false);
    expect(apiPaths.some((apiPath) => apiPath.includes("webhook"))).toBe(false);
    expect(github.minted).toHaveLength(0);
    expect(tracker.progress.some((update) => update.body.includes("Epic complete"))).toBe(false);
  } finally {
    stop = true;
    await answerer;
    await close();
    await layout.cleanup();
  }
}, 120_000);

test.each(["claude", "codex", "grok"])(
  "stop from Linear pauses the live %s run",
  async (implementer) => {
    const layout = await repoLayout("paws-e2e-");
    useFixtureSettings(layout.pawsRoot, `[agents]\nimplementer = "${implementer}"\n`);
    const tracker = createFakeTracker([
      {
        linearIssueId: "iss-9",
        identifier: "ENG-9",
        title: "Hang",
        description: null,
        subIssues: [],
      },
    ]);
    const { db, close } = await tempStore();
    const jobs = new JobLoop(db, systemClock);
    const outbox = new OutboxDispatcher(db, systemClock);
    const launch: AgentLaunch = () => {
      const scriptPath = path.join(layout.root, "hang.json");
      writeFileSync(scriptPath, JSON.stringify({ steps: [{ type: "hang" }] }));
      return {
        command: process.execPath,
        args: [fakeAgent, "", scriptPath],
        env: process.env,
      };
    };
    const orchestrator = attachOrchestrator({
      store: db,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      tracker,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      launch,
    });
    const running = (async () => {
      await orchestrator.onLinearEvent(linearEvent("created", null, null, "iss-9"));
      await tickWithRestarts(jobs, orchestrator, db);
    })();
    const deadline = Date.now() + 15_000;
    while (
      Date.now() < deadline &&
      !tracker.progress.some((update) => update.body.includes("Working on ENG-9"))
    ) {
      await Bun.sleep(20);
    }
    expect(tracker.progress.some((update) => update.body.includes("Working on ENG-9"))).toBe(true);
    await orchestrator.onLinearEvent(linearEvent("prompted", null, "stop"));
    await running;
    expect(await stateOf(db, "ENG-9")).toBe("paused");
    expect((await listRuns(db)).some((run) => run.status === "active")).toBe(false);
    // A stop from Linear leaves the issue's status to people.
    expect(tracker.statuses.filter((update) => update.stateType === "canceled")).toEqual([]);
    expect(tracker.progress.at(-1)).toMatchObject({
      kind: "response",
      body: "Paused. Reply here or re-delegate to continue.",
    });
    expect((await listJobs(db)).some((job) => job.queue === JOB_KIND.merge)).toBe(false);
    const agents = (await listRuns(db)).map((run) => run.agent);
    await close();
    await layout.cleanup();
    expect(agents).toEqual([implementer]);
  },
  20_000,
);

test.each([false, true])(
  "mixed code publication blocks an ignored artifact failure and permits a corrected retry: %s",
  async (retry) => {
    const layout = await repoLayout("paws-e2e-");
    const { db, close } = await tempStore();
    const tracker = createFakeTracker([
      {
        linearIssueId: "artifact-gap",
        identifier: "ENG-98",
        title: "Change code and return a screenshot",
        description: null,
        subIssues: [],
      },
    ]);
    const github = createFakeGitHub();
    const jobs = new JobLoop(db, systemClock);
    const outbox = new OutboxDispatcher(db, systemClock);
    const resultPath = path.join(layout.root, "missing-artifact-result.json");
    const launch: AgentLaunch = (input) => {
      const script = path.join(layout.root, `artifact-${input.purpose}.json`);
      writeFileSync(
        script,
        JSON.stringify({
          model:
            input.role === "reviewer" || input.profile?.agent === "codex"
              ? "test-codex-model"
              : "test-claude-model",
          steps:
            input.purpose === "review"
              ? emptyReview().steps
              : [
                  writeOk(input.worktree),
                  { type: "publish_artifact", path: "missing.png", displayName: "Screenshot.png" },
                  ...(retry
                    ? [
                        { type: "fs_write", path: "correct.png", content: "PNG bytes" },
                        {
                          type: "publish_artifact",
                          path: "correct.png",
                          displayName: "Screenshot.png",
                        },
                      ]
                    : []),
                  { type: "end" },
                ],
        }),
      );
      return {
        command: process.execPath,
        args: [
          fakeAgent,
          input.purpose === "implement"
            ? resultPath
            : path.join(layout.root, `${input.purpose}.result.json`),
          script,
        ],
        env: process.env,
      };
    };
    let uploads = 0;
    const files = createLinearFileTransfer({
      client: {
        async query() {
          return {
            fileUpload: {
              success: true,
              uploadFile: {
                uploadUrl: "https://storage.example/upload?signature=host-only",
                assetUrl: "https://uploads.linear.app/workspace/result",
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
      fetch: async () => {
        uploads++;
        return new Response(null, { status: 200 });
      },
    });
    const orchestrator = attachOrchestrator({
      store: db,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      tracker,
      launch,
      files,
      secretsDir: path.join(layout.pawsRoot, "secrets"),
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      publicationGitExec,
      githubForRepository: () => ({
        appId: "1",
        installationId: "2",
        privateKeyPem: PRIVATE_KEY,
        client: githubClient(layout.bare, github),
      }),
    });
    try {
      await orchestrator.onLinearEvent(linearEvent("created", null, null, "artifact-gap"));
      for (
        let tick = 0;
        tick < 10 && !["failed", "merged"].includes((await stateOf(db, "ENG-98")) ?? "");
        tick++
      )
        await tickWithRestarts(jobs, orchestrator, db);
      const trace = JSON.parse(await readFile(resultPath, "utf8"));
      expect(
        trace.artifact,
        JSON.stringify({ trace, state: await stateOf(db, "ENG-98"), progress: tracker.progress }),
      ).toBeDefined();
      expect(trace.artifact.ok).toBe(retry);
      expect(await stateOf(db, "ENG-98"), await debug(layout, db)).toBe(
        retry ? "merged" : "failed",
      );
      expect(github.opened).toHaveLength(retry ? 1 : 0);
      expect(github.merged).toHaveLength(retry ? 1 : 0);
      expect(uploads).toBe(retry ? 1 : 0);
      if (!retry) {
        expect((await listJobs(db)).some((job) => job.queue === JOB_KIND.merge)).toBe(false);
        expect(tracker.progress.some((update) => update.kind === "response")).toBe(false);
        expect(
          tracker.progress.some(
            (update) => update.kind === "error" && update.body.includes("requested artifact"),
          ),
        ).toBe(true);
      }
    } finally {
      await close();
      await layout.cleanup();
    }
  },
  20000,
);

test("an unconfigured repository halts with an error and never completes the session", async () => {
  const { db, close } = await tempStore();
  const tracker = createFakeTracker([
    {
      linearIssueId: "failure",
      identifier: "ENG-99",
      title: "Failure",
      description: null,
      subIssues: [],
    },
  ]);
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    tracker,
    jobs,
    outbox,
    pawsRoot: "/unused",
  });
  try {
    await orchestrator.onLinearEvent(linearEvent("created", null, null, "failure"));
    await tickWithRestarts(jobs, orchestrator, db);
    while ((await outbox.tick()).length > 0) await outbox.idle();
    expect(await stateOf(db, "ENG-99")).toBe("failed");
    expect(
      tracker.progress.some(
        (update) =>
          update.kind === "error" &&
          update.body.includes("No configured GitHub repository is accessible"),
      ),
    ).toBe(true);
    expect(tracker.progress.some((update) => update.kind === "response")).toBe(false);
    expect(tracker.progress.at(-1)?.kind).toBe("error");
  } finally {
    await close();
  }
});

test("a missing reviewer blocks the item and needs a person", async () => {
  const layout = await repoLayout("paws-e2e-");
  const tracker = createFakeTracker([
    {
      linearIssueId: "iss-7",
      identifier: "ENG-7",
      title: "Needs a reviewer",
      description: null,
      subIssues: [],
    },
  ]);
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const launch: AgentLaunch = (input) => {
    if (input.purpose === "review") return { command: "/bin/false", args: [] };
    const scriptPath = path.join(layout.root, "reviewer-missing.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        steps: [writeOk(input.worktree), { type: "end", stopReason: "end_turn" }],
      }),
    );
    return {
      command: process.execPath,
      args: [fakeAgent, "", scriptPath],
      env: process.env,
    };
  };
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    launch,
  });
  try {
    await orchestrator.onLinearEvent(linearEvent("created", null, null, "iss-7"));
    const deadline = Date.now() + 40_000;
    while (Date.now() < deadline && (await stateOf(db, "ENG-7")) !== "awaiting_input") {
      const job = await tickWithRestarts(jobs, orchestrator, db);
      if (job === null) await Bun.sleep(20);
    }
    expect(await stateOf(db, "ENG-7"), await debug(layout, db)).toBe("awaiting_input");
    expect(tracker.progress.some((update) => update.kind === "error")).toBe(false);
    expect(tracker.questions).toHaveLength(1);
    expect((await listJobs(db)).some((job) => job.queue === JOB_KIND.merge)).toBe(false);
    const questionBody = tracker.questions[0]?.body;
    expect(questionBody).toContain("Closeout: blocked");
    expect(questionBody).toContain("reviewer preparation failed");
  } finally {
    await close();
    await layout.cleanup();
  }
}, 60_000);

test("a failed implementer preparation names the implementer in its question", async () => {
  const layout = await repoLayout("paws-e2e-");
  const tracker = createFakeTracker([
    {
      linearIssueId: "iss-8",
      identifier: "ENG-8",
      title: "Needs an implementer",
      description: null,
      subIssues: [],
    },
  ]);
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const launch: AgentLaunch = (input) => {
    if (input.purpose === "prepare" && input.role === "implementer")
      return { command: "/bin/false", args: [] };
    const scriptPath = path.join(layout.root, "implementer-missing.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        steps: [writeOk(input.worktree), { type: "end", stopReason: "end_turn" }],
      }),
    );
    return {
      command: process.execPath,
      args: [fakeAgent, "", scriptPath],
      env: process.env,
    };
  };
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    launch,
  });
  try {
    await orchestrator.onLinearEvent(linearEvent("created", null, null, "iss-8"));
    const deadline = Date.now() + 40_000;
    while (Date.now() < deadline && (await stateOf(db, "ENG-8")) !== "awaiting_input") {
      const job = await tickWithRestarts(jobs, orchestrator, db);
      if (job === null) await Bun.sleep(20);
    }
    expect(await stateOf(db, "ENG-8"), await debug(layout, db)).toBe("awaiting_input");
    expect(tracker.progress.some((update) => update.kind === "error")).toBe(false);
    expect(tracker.questions).toHaveLength(1);
    expect((await listJobs(db)).some((job) => job.queue === JOB_KIND.merge)).toBe(false);
    const questionBody = tracker.questions[0]?.body;
    expect(questionBody).toContain("implementer preparation failed");
    expect(questionBody).not.toContain("reviewer failed");
  } finally {
    await close();
    await layout.cleanup();
  }
}, 60_000);

for (const recovery of [
  "guidance",
  "bypass",
  "stale bypass",
  "reply bypass",
  "refused bypass",
  "missing bypass reason",
  "unfailed bypass check",
] as const) {
  test(`Closeout ${recovery} survives restart`, async () => {
    const layout = await repoLayout("paws-e2e-");
    const seed = path.join(layout.root, "seed");
    await writeFile(
      path.join(seed, ".agents", "closeout.yaml"),
      JSON.stringify({
        specVersion: "0.1",
        retry: { maxFailedAttemptsPerItem: 2, scope: "task" },
        items: [
          {
            id: "test",
            kind: "command",
            gate: "beforePR",
            exec: ["sh", "-c", "test -f ok.txt"],
            timeoutSeconds: 30,
          },
        ],
      }),
    );
    await exec("git", ["-C", seed, "add", "."]);
    await exec("git", ["-C", seed, "commit", "-m", "bounded recovery policy"]);
    await exec("git", ["-C", seed, "push", "origin", "HEAD:main"]);
    const tracker = createFakeTracker([
      {
        linearIssueId: "iss-8",
        identifier: "ENG-8",
        title: "Recover Closeout",
        description: null,
        subIssues: [],
      },
    ]);
    const github = createFakeGitHub();
    const client = githubClient(layout.bare, github);
    const reopen = await reopenable(layout);
    let { store: db, close } = await reopen();
    // Bypass is decided on the item page, which needs a link a person can open.
    const publicUrl = recovery === "guidance" ? null : "https://paws.example";
    await write(db, (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: Date.now() }),
    );
    await write(db, (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: "user-pascal",
        linearUserId: "pascal",
        name: "Pascal",
        email: "pascal@example.com",
      }),
    );
    const launches: string[] = [];
    const prompts: string[] = [];
    const launch: AgentLaunch = (input) => {
      launches.push(input.purpose);
      prompts.push(input.prompt);
      const scriptPath = path.join(layout.root, `recovery-${launches.length}.json`);
      const guided =
        recovery === "guidance" &&
        launches.filter((purpose) => purpose === "implement").length === 2;
      writeFileSync(
        scriptPath,
        JSON.stringify({
          steps: [
            {
              type: "fs_write",
              path: path.join(input.worktree, guided ? "ok.txt" : `attempt-${launches.length}.txt`),
              content: "done\n",
            },
            { type: "end", stopReason: "end_turn" },
          ],
        }),
      );
      return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
    };
    const attach = () => {
      const jobs = new JobLoop(db, systemClock);
      const outbox = new OutboxDispatcher(db, systemClock);
      const orchestrator = attachOrchestrator({
        store: db,
        admission: workspaceAdmission(db),
        jobs,
        outbox,
        pawsRoot: layout.pawsRoot,
        home: layout.home,
        publicUrl,
        tracker,
        launch,
        repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
        publicationGitExec,
        githubForRepository: () => ({
          appId: "1",
          installationId: "2",
          privateKeyPem: PRIVATE_KEY,
          client,
        }),
      });
      return { jobs, orchestrator };
    };
    try {
      let runtime = attach();
      await runtime.orchestrator.onLinearEvent(linearEvent("created", null, null, "iss-8"));
      await write(db, (q) => q.orm.update(q.t.workItem).set({ delegatedBy: "pascal" }));
      await tickWithRestarts(runtime.jobs, runtime.orchestrator, db);
      expect(await stateOf(db, "ENG-8"), await debug(layout, db)).toBe("awaiting_input");
      expect(launches).toEqual(["implement", "fix"]);
      expect(github.merged).toHaveLength(0);
      const question = (await findOpenQuestion(db, "ses_1"))!;
      const context = (await listCloseoutRecoveries(db, question.itemId))[0]!;
      expect(context.failedChecks).toEqual(["test"]);
      expect(context.retryBaseline).toHaveLength(2);
      expect(question.body).toContain(
        recovery === "guidance"
          ? "same Closeout retry limit"
          : "Decide in Paws: https://paws.example/dashboard/issues/ENG-8#closeout",
      );
      expect(question.body).not.toContain("/paws bypass");
      await close();
      ({ store: db, close } = await reopen());
      runtime = attach();
      expect((await findOpenQuestion(db, "ses_1"))?.id).toBe(question.id);
      if (recovery === "stale bypass") {
        const worktree = worktreePath(layout.pawsRoot, await taskPath(db, "ENG-8"));
        await gitIdentity(worktree);
        await exec("git", ["-C", worktree, "commit", "--allow-empty", "-m", "candidate changed"]);
      }
      const reason = "Approved known fixture failure";
      const decide = (answeredBy: string, bypasses: { checkId: string; reason: string }[]) =>
        runtime.orchestrator.decideLinkAsk({
          questionId: question.id,
          decision: "approve",
          note: null,
          bypasses,
          answeredBy,
          actor: { workspaceId: "ws", userId: "user-pascal", name: "Pascal" },
        });
      const answer =
        recovery === "guidance"
          ? "Create ok.txt to satisfy the command"
          : `/paws bypass test -- ${reason}`;
      if (recovery === "guidance" || recovery === "reply bypass") {
        const event = {
          ...linearEvent("prompted", answer, null),
          payload: JSON.stringify({ questionId: question.id, answeredBy: "pascal" }),
        };
        await runtime.orchestrator.onLinearEvent(event);
        await runtime.orchestrator.onLinearEvent(event);
        expect((await getQuestion(db, question.id))?.answeredBy).toBe("pascal");
      } else if (recovery === "refused bypass") {
        expect(await decide("someone-else", [{ checkId: "test", reason }])).toBe("forbidden");
      } else if (recovery === "missing bypass reason") {
        expect(await decide("pascal", [{ checkId: "test", reason: " " }])).toBe("rejected");
      } else if (recovery === "unfailed bypass check") {
        expect(await decide("pascal", [{ checkId: "unrelated", reason }])).toBe("rejected");
      } else {
        expect(await decide("pascal", [{ checkId: "test", reason }])).toBe("answered");
      }
      if (recovery === "reply bypass") {
        // The reply goes to the agent as guidance and Paws answers with the link.
        expect(
          (await listJobs(db)).filter(
            (job) => job.status === "pending" && job.queue === JOB_KIND.reverify,
          ),
        ).toHaveLength(0);
        expect(
          (await listJobs(db)).filter(
            (job) => job.status === "pending" && job.queue === JOB_KIND.resume,
          ),
        ).toHaveLength(1);
        expect(
          (await listOutbox(db)).some((row) =>
            JSON.stringify(row.payload).includes(
              "Bypass a check with a reason on the item page in Paws: https://paws.example/dashboard/issues/ENG-8#closeout",
            ),
          ),
        ).toBe(true);
        expect(github.merged).toHaveLength(0);
        return;
      }
      if (
        recovery === "refused bypass" ||
        recovery === "missing bypass reason" ||
        recovery === "unfailed bypass check"
      ) {
        expect(await stateOf(db, "ENG-8"), await debug(layout, db)).toBe("awaiting_input");
        expect((await getQuestion(db, question.id))?.status).toBe("open");
        expect(
          (await listJobs(db)).filter(
            (job) =>
              job.status === "pending" &&
              (job.queue === JOB_KIND.resume || job.queue === JOB_KIND.reverify),
          ),
        ).toHaveLength(0);
        expect(launches).toEqual(["implement", "fix"]);
        expect(github.opened).toHaveLength(0);
        expect(github.merged).toHaveLength(0);
        return;
      }
      expect(
        (await listJobs(db)).filter(
          (job) =>
            job.status === "pending" &&
            job.queue === (recovery === "guidance" ? JOB_KIND.resume : JOB_KIND.reverify),
        ),
      ).toHaveLength(1);
      for (let tick = 0; tick < 5; tick += 1) {
        if ((await tickWithRestarts(runtime.jobs, runtime.orchestrator, db)) === null) break;
      }
      if (recovery === "stale bypass") {
        expect(await stateOf(db, "ENG-8"), await debug(layout, db)).toBe("awaiting_input");
        expect(github.merged).toHaveLength(0);
        expect((await findOpenQuestion(db, "ses_1"))?.id).not.toBe(question.id);
      } else {
        expect(await stateOf(db, "ENG-8"), await debug(layout, db)).toBe("merged");
        expect(github.merged).toHaveLength(1);
        expect(launches).toEqual(
          recovery === "guidance" ? ["implement", "fix", "implement"] : ["implement", "fix"],
        );
        expect((await listCloseoutRecoveries(db, question.itemId))[0]?.retryBaseline).toEqual(
          context.retryBaseline,
        );
        if (recovery === "guidance") expect(prompts.at(-1)).toContain(answer);
        if (recovery === "bypass") {
          expect(github.opened[0]?.body).toContain("Bypassed checks:");
          expect(github.opened[0]?.body).toContain(
            `- test: ${reason} — approved by Pascal in Paws`,
          );
        }
      }
    } finally {
      await close();
      await layout.cleanup();
    }
  }, 60_000);
}

test("grok implementer runs the demo delegation with ask_team and one Closeout fix", async () => {
  const layout = await repoLayout("paws-e2e-");
  const argvLog = path.join(layout.root, "grok-argv.log");
  const wrapper = path.join(layout.root, "grok-wrapper");
  useFixtureSettings(layout.pawsRoot, `[agents]\nimplementer = "grok"\n`);
  const tracker = createFakeTracker([
    {
      linearIssueId: "parent",
      identifier: "ENG-1",
      title: "Add CSV export",
      description: null,
      subIssues: [
        { linearIssueId: "iss-2", identifier: "ENG-2", title: "Export rows" },
        { linearIssueId: "iss-3", identifier: "ENG-3", title: "Export the header" },
      ],
    },
  ]);
  tracker.deps.set("iss-2", [{ blockerLinearIssueId: "iss-2", blockedLinearIssueId: "iss-3" }]);
  const github = createFakeGitHub();
  const client = githubClient(layout.bare, github);
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const results = new Map<string, string>();
  let scripts = 0;
  const launch: AgentLaunch = (input) => {
    scripts += 1;
    const scriptPath = path.join(layout.root, `grok-script-${scripts}.json`);
    const resultPath = path.join(layout.root, `grok-result-${scripts}.json`);
    results.set(`${input.purpose}:${sourceIdentifier(input.itemId)}`, resultPath);
    const script = scriptFor(input);
    if (input.role === "implementer") {
      script.authMethods = [{ id: "cached_token", name: "Cached login" }];
    }
    writeFileSync(
      scriptPath,
      JSON.stringify({
        ...script,
        model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
      }),
    );
    writeFileSync(
      wrapper,
      `#!/bin/sh\n` +
        `printf '%s\\n' "$*" >> ${JSON.stringify(argvLog)}\n` +
        `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeAgent)} ${JSON.stringify(resultPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
      { mode: 0o755 },
    );
    const env = {
      ...process.env,
      XAI_API_KEY: "xai-should-not-leak",
      GH_TOKEN: "gh-should-not-leak",
      SSH_AUTH_SOCK: "/tmp/ssh-should-not-leak",
      AWS_SECRET_ACCESS_KEY: "aws-should-not-leak",
    };
    if (input.role === "reviewer") {
      return { command: process.execPath, args: [fakeAgent, resultPath, scriptPath], env };
    }
    return { command: wrapper, args: [...GROK_AGENT_ARGS], env };
  };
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
    launch,
  });

  let delivered = false;
  let whileAsking = "";
  let stop = false;
  const answerer = (async () => {
    for (;;) {
      if (stop) return;
      const question = tracker.questions.at(-1);
      if (question && !delivered) {
        delivered = true;
        whileAsking = `${(await stateOf(db, "ENG-2")) ?? "missing"}/${(await stateOf(db, "ENG-3")) ?? "missing"}`;
        expect(tracker.progress.some((update) => update.kind === "response")).toBe(false);
        await orchestrator.onLinearEvent(linearEvent("prompted", "yes", null));
      }
      await Bun.sleep(20);
    }
  })();

  try {
    await orchestrator.onLinearEvent(linearEvent("created", null, null, "parent"));
    const deadline = Date.now() + 80_000;
    let idle = 0;
    while (Date.now() < deadline && !(await delegationMerged(db))) {
      const job = await tickWithRestarts(jobs, orchestrator, db);
      if (job === null) {
        idle += 1;
        if (idle > 3) break;
        await Bun.sleep(20);
      } else {
        idle = 0;
      }
    }
    stop = true;
    await answerer;

    expect(whileAsking, await debug(layout, db)).toBe("awaiting_input/queued");
    expect(tracker.progress.some((update) => update.body.includes("Epic complete"))).toBe(false);
    expect(tracker.progress.some((update) => update.body.includes("Epic abandoned"))).toBe(false);
    expect(
      tracker.progress.some((update) => update.body.includes("Need a product decision.")),
    ).toBe(false);
    expect(tracker.progress.some((update) => update.body.includes("Adding the header."))).toBe(
      false,
    );
    expect(tracker.questions[0]?.options).toEqual(["yes", "no"]);
    const asked = JSON.parse(
      await readFile(results.get("implement:ENG-2") ?? "", "utf8"),
    ) as FakeResult;
    expect(JSON.stringify(asked.prompts)).toContain("Answer: yes");
    expect(asked.authenticate).toEqual({ methodId: "cached_token" });
    expect(asked.cwd).toBe(worktreePath(layout.pawsRoot, await taskPath(db, "ENG-2")));
    expect(asked.env).toMatchObject({
      xaiApiKey: false,
      ghToken: false,
      sshAuthSock: false,
      aws: false,
    });
    expect(JSON.stringify(asked)).not.toContain("xai-should-not-leak");
    const fixed = JSON.parse(await readFile(results.get("fix:ENG-3") ?? "", "utf8")) as FakeResult;
    expect(fixed.authenticate).toEqual({ methodId: "cached_token" });
    const reviewed = JSON.parse(
      await readFile(results.get("review:ENG-3") ?? "", "utf8"),
    ) as FakeResult;
    expect(reviewed.methods).not.toContain("authenticate");
    const spawned = (await readFile(argvLog, "utf8")).trim().split("\n");
    expect(spawned.length).toBeGreaterThan(0);
    for (const line of spawned) {
      expect(line).toBe(GROK_AGENT_ARGS.join(" "));
      expect(line).not.toContain("always-approve");
      expect(line).not.toContain("yolo");
    }
    expect(await delegationMerged(db), await debug(layout, db)).toBe(true);
    expect(await stateOf(db, "ENG-2"), await debug(layout, db)).toBe("merged");
    expect(await stateOf(db, "ENG-3"), await debug(layout, db)).toBe("merged");
    expect(github.opened[1]?.body).toContain(" · 0 fix attempts · ");
    expect(tracker.progress.some((update) => update.body.includes("Epic complete"))).toBe(false);
  } finally {
    stop = true;
    await answerer;
    await close();
    await layout.cleanup();
  }
}, 90_000);

test("ACP review timeout rejects a partial clean array", async () => {
  const layout = await repoLayout("paws-e2e-");
  const scriptPath = path.join(layout.root, "timeout-review.json");
  const script: FakeScript = {
    steps: [
      {
        type: "update",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[]" } },
      },
      { type: "hang" },
    ],
  };
  writeFileSync(scriptPath, JSON.stringify(script));
  const reviewer = createAcpCodexReviewer({
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    timeoutMs: 500,
    launch: () => ({
      command: process.execPath,
      args: [fakeAgent, "", scriptPath],
      env: process.env,
    }),
  });
  try {
    const head = (await exec("git", ["--git-dir", layout.bare, "rev-parse", "main"])).stdout.trim();
    await expect(
      reviewer.review({
        worktree: path.join(layout.root, "seed"),
        taskId: "timeout-review",
        itemId: "adversarial-review",
        base: head,
        head,
        candidate: { session: "implementer", model: "claude", provider: "anthropic" },
      }),
    ).rejects.toThrow("timeout");
  } finally {
    await layout.cleanup();
  }
}, 15_000);
