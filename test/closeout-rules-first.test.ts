import {
  askedQuestions,
  attachTestWork,
  type TestIssue,
  TEST_STARTER,
  TEST_WORKSPACE,
} from "./start-work";
import { checkCloseout } from "./closeout-liveness";
import { answerPg } from "./questions";
import { questionEffects } from "../src/loop";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../src/closeout-spec";
import { JOB_KIND, type Clock } from "../src/core";
import { createLiveStatusProvider, parseIssueDetailResponse } from "../src/dashboard";
import {
  JobLoop,
  OutboxDispatcher,
  getLinkAsk,
  getRun,
  EXECUTION_QUEUE,
  getWorkItem,
  listCloseoutProgress,
  listWorkItems,
  recordAgentCloseout,
  type AgentCloseoutProgress,
  type Db,
} from "../src/db";
import { createFakeGitHub } from "../packages/plugin-github/src/github";
import { type AgentLaunch } from "../src/loop";
import { CLOSEOUT_LIVE_OUTPUT_MAX_BYTES } from "../src/runner-protocol";
import { cloneRunnerPg, githubClient } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { runnerCheckout } from "./helpers";
import { seed as seedRows } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { forGitHub } from "./github-repository";
import { checksOf } from "./closeout-runner";

const exec = promisify(execFile);
const THIRTEEN = Array.from({ length: 13 }, (_, index) => `check-${index + 1}`);
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

test(
  "a checks run whose rule breaks asks the rule question before the checks, and they run after approval",
  () => approvedRule({ judgedFirst: false }),
  90_000,
);

test(
  "the checks run once after a rule approval that judges the recorded results first",
  () => approvedRule({ judgedFirst: true }),
  90_000,
);

async function approvedRule({ judgedFirst }: { judgedFirst: boolean }) {
  const root = await mkdtemp(path.join(tmpdir(), "paws-rules-first-"));
  const checkMark = path.join(root, "check-ran");
  const bare = await originWithPolicy(root, checkMark);
  const pawsRoot = path.join(root, "paws");
  const home = path.join(root, "home");
  await mkdir(pawsRoot, { recursive: true });
  await mkdir(home, { recursive: true });
  const { db, close } = await tempStore();
  const clock: Clock = { now: () => Date.now(), mono: () => performance.now() };
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const issues: TestIssue[] = [
    {
      id: "issue",
      identifier: "ENG-7",
      title: "Settings screen",
      description: null,
    },
  ];
  const checksRuns: Array<boolean | undefined> = [];
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const runner = cloneRunnerPg(
    repository,
    async (options: RunAgentOptions): Promise<RunAgentResult> => {
      if (options.checkpoint !== false) return runAgent(options);
      checksRuns.push(options.closeoutRulesFirst);
      const session = createCloseoutSession(options.worktreePath, {
        policy: async () => workspacePolicyFiles(options.worktreePath),
        ...(options.closeoutRulesFirst ? { rulesFirst: true } : {}),
      });
      const listed = JSON.parse(await session.report()) as { pending: string[] };
      for (const id of listed.pending) await session.run(id);
      return {
        role: "implementer",
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        closeoutReport: await session.report({ probes: true }),
      };
    },
    db,
  );
  const launch: AgentLaunch = (input) => {
    const scriptPath = path.join(root, `script-${crypto.randomUUID()}.json`);
    writeFileSync(
      scriptPath,
      JSON.stringify({
        steps: [
          {
            type: "fs_write",
            path: path.join(runnerCheckout(pawsRoot, input.itemId), "feature.txt"),
            content: "new\n",
          },
          { type: "end", stopReason: "end_turn" },
        ],
      }),
    );
    return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
  };
  const github = createFakeGitHub();
  const orchestrator = attachTestWork({
    store: db,
    issues,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    clock,
    pawsRoot,
    home,
    publicUrl: "https://paws.example",
    repositories: [{ ...repository, remoteUrl: bare }],
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: githubClient(bare, github),
    })),
    launch,
    remoteExecution: { agentForItem: () => runner },
  });
  const flush = async () => {
    for (let round = 0; round < 20; round++) {
      const claimed = await outbox.tick();
      await outbox.idle();
      if (claimed.length === 0) return;
    }
  };
  try {
    await orchestrator.startIssue();
    const turn = jobs.tick();
    await attachRunnerLease(db);
    await turn;
    await flush();

    const item = (await listWorkItems(db))[0]!;
    expect((await getWorkItem(db, item.id))?.state).toBe("awaiting_input");
    expect(checksRuns).toEqual([true]);
    expect(existsSync(checkMark)).toBe(false);
    const question = (await openQuestion(db))!;
    expect((await getLinkAsk(db, question.id))?.kind).toBe("rule");
    expect((await askedQuestions(db)).at(-1)?.body).toContain("Rule api-contract broke");

    expect(
      await orchestrator.decideLinkAsk({
        questionId: question.id,
        decision: "approve",
        note: "The field moved to a new route.",
        answeredBy: TEST_STARTER,
        actor: { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER, name: "Ada" },
        workspaceAdmin: true,
      }),
    ).toBe("answered");
    if (judgedFirst)
      await seedRows(db, (q) =>
        q.orm
          .update(q.t.job)
          .set({ payload: { itemId: item.id, decide: true } })
          .where(eq(q.t.job.queue, JOB_KIND.reverify)),
      );
    while ((await jobs.tick([JOB_KIND.reverify])) !== null);
    await flush();

    expect(checksRuns).toEqual([true, undefined]);
    expect(existsSync(checkMark)).toBe(true);
    expect((await getWorkItem(db, item.id))?.state).toBe("merge_queue");
    expect(existsSync(path.join(pawsRoot, "worktrees"))).toBe(false);
  } finally {
    await orchestrator.shutdown();
    await close();
    await rm(root, { recursive: true, force: true });
  }
}

test("idle checks ask once at the quiet limit and a twenty-minute command keeps running", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paws-remote-steps-"));
  const bare = await originWithChecks(root);
  const pawsRoot = path.join(root, "paws");
  const home = path.join(root, "home");
  await mkdir(pawsRoot, { recursive: true });
  await mkdir(home, { recursive: true });
  const { db, close } = await tempStore();
  let elapsed = 0;
  const clock: Clock = { now: () => Date.now() + elapsed, mono: () => performance.now() };
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const issues: TestIssue[] = [
    {
      id: "issue",
      identifier: "ENG-8",
      title: "Settings screen",
      description: null,
    },
  ];
  let ready!: () => void;
  const idle = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let checksCommands = 0;
  let ended = 0;
  const midRun: Array<Record<string, string>> = [];
  const provider = createLiveStatusProvider(db);
  const readTest = async () => {
    const detail = parseIssueDetailResponse(await provider.issue("ENG-8"));
    expect(detail.ok).toBe(true);
    return detail.ok
      ? detail.response.verdicts[0]?.checks.find((check) => check.id === "test")
      : undefined;
  };
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const runner = cloneRunnerPg(
    repository,
    async (options: RunAgentOptions): Promise<RunAgentResult> => {
      if (options.checkpoint !== false) return runAgent(options);
      expect(checksOf(options)).toBeDefined();
      checksCommands++;
      if (checksCommands === 1) {
        for (let activity = 0; activity < 2; activity++) {
          elapsed += 10 * 60_000;
          await options.onEvent?.({ type: "progress", text: "Still checking" });
          await checkCloseout(db, { now: clock.now(), ...orchestrator.closeoutMonitor() });
          expect(ended).toBe(0);
        }
        await options.closeoutProgress?.record({
          type: "report",
          head: (
            await exec("git", ["-C", options.worktreePath, "rev-parse", "HEAD"])
          ).stdout.trim(),
          maxAttempts: 3,
          checks: [],
          blocked: null,
        });
        ready();
        await new Promise<void>((resolve) =>
          options.signal!.addEventListener(
            "abort",
            () => {
              ended++;
              resolve();
            },
            { once: true },
          ),
        );
        return {
          role: "implementer",
          stopReason: "cancelled",
          timedOut: false,
          cancelled: true,
          authRequired: false,
          agentExited: true,
        };
      }
      let reported = Promise.resolve();
      const session = createCloseoutSession(options.worktreePath, {
        policy: async () => workspacePolicyFiles(options.worktreePath),
        onProgress: (event) => {
          reported = reported.then(async () => {
            await options.closeoutProgress?.record(event);
            if (event.type === "report" || event.id !== "test") return;
            const output = async (tail: string) =>
              options.closeoutProgress?.record({
                ...event,
                type: "output",
                tail,
                bytes: Buffer.byteLength(tail),
                elapsedMs: 1,
              });
            if (event.type === "started") {
              await output("first line");
              const first = await readTest();
              expect(first).toMatchObject({ state: "running", liveTail: "first line" });
              elapsed++;
              const tail = "é".repeat(CLOSEOUT_LIVE_OUTPUT_MAX_BYTES / 2);
              await output(tail);
              const latest = await readTest();
              expect(latest?.liveTail === tail).toBe(true);
              expect(latest?.liveAt).toBeGreaterThan(first!.liveAt!);
              const detail = await provider.issue("ENG-8");
              expect(
                detail?.verdicts[0]?.checks.find((check) => check.id === "install"),
              ).not.toHaveProperty("liveTail");
              const steps = (await listCloseoutProgress(db)).at(-1)?.steps ?? [];
              expect(steps.find((step) => step.id === "test")?.liveTail === tail).toBe(true);
              midRun.push(Object.fromEntries(steps.map((step) => [step.id, step.state])));
              elapsed += 20 * 60_000;
              await checkCloseout(db, { now: clock.now(), ...orchestrator.closeoutMonitor() });
              expect(ended).toBe(1);
              expect(await openQuestion(db)).toBeNull();
            }
            if (event.type === "finished") {
              const before = (await listCloseoutProgress(db)).at(-1);
              expect(before?.steps.find((step) => step.id === "test")).toMatchObject({
                state: "passed",
                liveTail: null,
                liveAt: null,
              });
              expect(await readTest()).not.toHaveProperty("liveTail");
              await output("late output");
              expect((await listCloseoutProgress(db)).at(-1)).toEqual(before!);
            }
          });
        },
      });
      const listed = JSON.parse(await session.report()) as { pending: string[] };
      for (const id of listed.pending) await session.run(id);
      await reported;
      return {
        role: "implementer",
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        closeoutReport: await session.report({ probes: true }),
      };
    },
    db,
  );
  const launch: AgentLaunch = (input) => {
    const scriptPath = path.join(root, `script-${crypto.randomUUID()}.json`);
    writeFileSync(
      scriptPath,
      JSON.stringify({
        steps: [
          {
            type: "fs_write",
            path: path.join(runnerCheckout(pawsRoot, input.itemId), "feature.txt"),
            content: "new\n",
          },
          { type: "end", stopReason: "end_turn" },
        ],
      }),
    );
    return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
  };
  const github = createFakeGitHub();
  let waited = false;
  const waitForRunner = async () => {
    if (waited) return;
    waited = true;
    elapsed += 14 * 60_000;
    await checkCloseout(db, { now: clock.now(), ...orchestrator.closeoutMonitor() });
    expect(checksCommands).toBe(0);
    expect(await openQuestion(db)).toBeNull();
    elapsed -= 14 * 60_000;
  };
  const register = jobs.register.bind(jobs);
  jobs.register = (queue, handler) =>
    register(
      queue,
      queue === EXECUTION_QUEUE
        ? async (job, context) => {
            await waitForRunner();
            await handler(job, context);
          }
        : handler,
    );
  const orchestrator = attachTestWork({
    store: db,
    issues,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    clock,
    pawsRoot,
    home,
    publicUrl: "https://paws.example",
    repositories: [{ ...repository, remoteUrl: bare }],
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: githubClient(bare, github),
    })),
    launch,
    remoteExecution: {
      agentForItem: () => runner,
    },
  });
  const flush = async () => {
    for (let round = 0; round < 20; round++) {
      const claimed = await outbox.tick();
      await outbox.idle();
      if (claimed.length === 0) return;
    }
  };
  try {
    await orchestrator.startIssue();
    const turn = jobs.tick();
    await attachRunnerLease(db);
    await idle;
    elapsed += 70 * 60_000;
    await checkCloseout(db, { now: clock.now(), ...orchestrator.closeoutMonitor() });
    await turn;
    expect(ended).toBe(1);
    const question = (await openQuestion(db))!;
    expect(question.reason).toBe("closeout_quiet");
    await answerPg(
      db,
      {
        sessionId: question.sessionId,
        deliveryId: "retry",
        body: "Retry Closeout",
        answeredBy: TEST_STARTER,
        now: clock.now(),
      },
      questionEffects(db, { now: clock.now() }),
    );
    await jobs.tick([JOB_KIND.reverify]);
    await flush();
    expect(checksCommands).toBe(2);
    expect(waited).toBe(true);

    expect(midRun).toMatchObject([{ install: "passed", test: "running" }]);
    const item = (await listWorkItems(db))[0]!;
    expect((await getWorkItem(db, item.id))?.state).toBe("merge_queue");
    const steps = (await listCloseoutProgress(db)).at(-1)?.steps ?? [];
    expect(Object.fromEntries(steps.map((step) => [step.id, step.state]))).toMatchObject({
      install: "passed",
      test: "passed",
    });
  } finally {
    await orchestrator.shutdown();
    await close();
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);

test("the runner checks command carries the checks passed in the turn at this head and runs only the rest", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paws-turn-carried-"));
  const marks = path.join(root, "ran");
  const bare = await originWithChecks(root, THIRTEEN, (id) => [
    process.execPath,
    "-e",
    `require("node:fs").appendFileSync(${JSON.stringify(marks)}, "${id}\\n")`,
  ]);
  let turnRecorded = false;
  const { checksCommands, checksRan, steps } = await runnerChecks(
    root,
    bare,
    marks,
    (pending) => pending,
    (inner, db, pawsRoot) => async (options) => {
      const result = await inner(options);
      if (options.checkpoint === false || options.role !== "implementer" || turnRecorded)
        return result;
      turnRecorded = true;
      const events: AgentCloseoutProgress[] = [];
      const tree = runnerCheckout(pawsRoot, options.itemId);
      const session = createCloseoutSession(tree, {
        policy: async () => workspacePolicyFiles(tree),
        onProgress: (event) => {
          if (event.type === "started" || event.type === "finished") events.push(event);
        },
      });
      await session.report();
      for (const id of THIRTEEN) await session.run(id);
      const itemId = (await getRun(db, options.runId))!.itemId;
      for (const event of events)
        await recordAgentCloseout(
          db,
          options.runId,
          itemId,
          event.type === "finished" && event.id === "check-13" ? { ...event, clean: false } : event,
          Date.now(),
        );
      readMarks(marks);
      return result;
    },
  );
  expect(checksCommands).toEqual([THIRTEEN.slice(0, 12)]);
  expect(checksRan).toEqual([["check-13"]]);
  for (const id of THIRTEEN.slice(0, 12))
    expect(steps.find((step) => step.id === id)).toMatchObject({
      state: "passed",
      detail: expect.stringContaining("passed in the agent's turn"),
    });
  expect(steps.find((step) => step.id === "check-13")?.detail ?? "").not.toContain(
    "passed in the agent's turn",
  );
}, 90_000);

test("with review_first the runner runs the fast checks first and the rest after them", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paws-review-first-"));
  const marks = path.join(root, "ran");
  const ids = ["lint", "slow"];
  const bare = await originWithChecks(
    root,
    ids,
    (id) => [
      process.execPath,
      "-e",
      `require("node:fs").appendFileSync(${JSON.stringify(marks)}, "${id}\\n")`,
    ],
    ["lint"],
  );
  const { checksCommands, checksRan, steps } = await runnerChecks(
    root,
    bare,
    marks,
    (_pending, carried) => ids.filter((id) => !carried.includes(id)),
    (inner) => inner,
  );
  expect(checksCommands).toEqual([["slow"], ["lint"]]);
  expect(checksRan).toEqual([["lint"], ["slow"]]);
  for (const id of ids) expect(steps.find((step) => step.id === id)?.state).toBe("passed");
}, 90_000);

type RunAgentFn = (options: RunAgentOptions) => Promise<RunAgentResult>;

function readMarks(marks: string): string[] {
  const lines = existsSync(marks) ? readFileSync(marks, "utf8").trim().split("\n") : [];
  rmSync(marks, { force: true });
  return lines.filter(Boolean);
}

async function runnerChecks(
  root: string,
  bare: string,
  marks: string,
  toRun: (pending: string[], carried: readonly string[]) => readonly string[],
  wrap: (inner: RunAgentFn, db: Db, pawsRoot: string) => RunAgentFn,
) {
  const pawsRoot = path.join(root, "paws");
  const home = path.join(root, "home");
  await mkdir(pawsRoot, { recursive: true });
  await mkdir(home, { recursive: true });
  const { db, close } = await tempStore();
  const clock: Clock = { now: () => Date.now(), mono: () => performance.now() };
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const issues: TestIssue[] = [
    {
      id: "issue",
      identifier: "ENG-7",
      title: "Settings screen",
      description: null,
    },
  ];
  const checksCommands: Array<readonly string[]> = [];
  const checksRan: string[][] = [];
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const inner = cloneRunnerPg(
    repository,
    async (options: RunAgentOptions): Promise<RunAgentResult> => {
      if (options.checkpoint !== false) return runAgent(options);
      const carried = options.carried ?? [];
      checksCommands.push(carried);
      const session = createCloseoutSession(options.worktreePath, {
        policy: async () => workspacePolicyFiles(options.worktreePath),
        ...(options.carried ? { carried: options.carried } : {}),
      });
      const listed = JSON.parse(await session.report()) as { pending: string[] };
      for (const id of toRun(listed.pending, carried)) await session.run(id);
      checksRan.push(readMarks(marks));
      return {
        role: "implementer",
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        closeoutReport: await session.report({ probes: true }),
      };
    },
    db,
  );
  const launch: AgentLaunch = (input) => {
    const scriptPath = path.join(root, `script-${crypto.randomUUID()}.json`);
    writeFileSync(
      scriptPath,
      JSON.stringify({
        steps: [
          {
            type: "fs_write",
            path: path.join(runnerCheckout(pawsRoot, input.itemId), "feature.txt"),
            content: "new\n",
          },
          { type: "end", stopReason: "end_turn" },
        ],
      }),
    );
    return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
  };
  const runner = wrap(inner, db, pawsRoot);
  const github = createFakeGitHub();
  const orchestrator = attachTestWork({
    store: db,
    issues,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    clock,
    pawsRoot,
    home,
    publicUrl: "https://paws.example",
    repositories: [{ ...repository, remoteUrl: bare }],
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: githubClient(bare, github),
    })),
    launch,
    remoteExecution: { agentForItem: () => runner },
  });
  try {
    await orchestrator.startIssue();
    const turn = jobs.tick();
    await attachRunnerLease(db);
    await turn;
    const steps = (await listCloseoutProgress(db)).at(-1)!.steps;
    return { checksCommands, checksRan, steps };
  } finally {
    await orchestrator.shutdown();
    await close();
    await rm(root, { recursive: true, force: true });
  }
}

async function originWithChecks(
  root: string,
  ids = ["install", "test"],
  command = (_id: string) => [process.execPath, "-e", "process.exit(0)"],
  fast: readonly string[] = [],
): Promise<string> {
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, seed]);
  await exec("git", ["-C", seed, "config", "user.email", "paws-test@example.com"]);
  await exec("git", ["-C", seed, "config", "user.name", "Paws Test"]);
  await exec("git", ["-C", seed, "config", "commit.gpgsign", "false"]);
  await mkdir(path.join(seed, ".agents"), { recursive: true });
  await writeFile(
    path.join(seed, ".agents", "closeout.yaml"),
    [
      'specVersion: "0.1"',
      ...(fast.length > 0 ? ["review_first: {}"] : []),
      "items:",
      ...ids.flatMap((id) => [
        `  - id: ${id}`,
        "    kind: command",
        "    gate: beforePR",
        `    exec: ${JSON.stringify(command(id))}`,
        "    timeoutSeconds: 30",
        ...(fast.includes(id) ? ["    fast: true"] : []),
      ]),
      "",
    ].join("\n"),
  );
  await writeFile(path.join(seed, "README.md"), "paws demo\n");
  await exec("git", ["-C", seed, "add", "."]);
  await exec("git", ["-C", seed, "commit", "-m", "init"]);
  await exec("git", ["-C", seed, "push", "origin", "HEAD:main"]);
  return bare;
}

async function originWithPolicy(root: string, checkMark: string): Promise<string> {
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, seed]);
  await exec("git", ["-C", seed, "config", "user.email", "paws-test@example.com"]);
  await exec("git", ["-C", seed, "config", "user.name", "Paws Test"]);
  await exec("git", ["-C", seed, "config", "commit.gpgsign", "false"]);
  await mkdir(path.join(seed, ".agents", "probes"), { recursive: true });
  await writeFile(path.join(seed, ".agents", "probes", "contract.ts"), "process.exit(1);\n");
  const check = [
    process.execPath,
    "-e",
    `require("node:fs").writeFileSync(${JSON.stringify(checkMark)}, "ran")`,
  ];
  await writeFile(
    path.join(seed, ".agents", "closeout.yaml"),
    [
      'specVersion: "0.1"',
      "items:",
      "  - id: test",
      "    kind: command",
      "    gate: beforePR",
      `    exec: ${JSON.stringify(check)}`,
      "    timeoutSeconds: 30",
    ].join("\n"),
  );
  await writeFile(
    path.join(seed, ".agents", "paws.yaml"),
    [
      "version: 1",
      "probes:",
      "  - id: api-contract",
      "    summary: No removed field or route.",
      "    probe: .agents/probes/contract.ts",
      "    failOn: P1",
      "    onFail: approve",
      "",
    ].join("\n"),
  );
  await writeFile(path.join(seed, "README.md"), "paws demo\n");
  await exec("git", ["-C", seed, "add", "."]);
  await exec("git", ["-C", seed, "commit", "-m", "init"]);
  await exec("git", ["-C", seed, "push", "origin", "HEAD:main"]);
  return bare;
}

async function openQuestion(db: Db) {
  return (await askedQuestions(db)).find((question) => question.status === "open") ?? null;
}

async function attachRunnerLease(db: Db): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const item = (await listWorkItems(db))[0];
    const run = item?.currentRunId ? await getRun(db, item.currentRunId) : null;
    if (run?.status === "active") {
      const now = Date.now();
      await seedRows(
        db,
        (q) =>
          q.orm.insert(q.t.runner).values({
            id: "runner-1",
            workspaceId: TEST_WORKSPACE,
            ownerUserId: TEST_STARTER,
            name: "Runner",
            status: "active",
            createdAt: now,
            lastSeenAt: now,
          }),
        (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: "runner-1", capacity: 1 }),
        (q) =>
          q.orm.insert(q.t.runnerWork).values({
            runId: run.id,
            runnerId: "runner-1",
            workspaceId: TEST_WORKSPACE,
            generation: 1,
            runnerFence: 0,
            commandId: `cmd-${run.id}`,
            leaseUntil: now + 60_000,
          }),
      );
      return;
    }
    await Bun.sleep(10);
  }
  throw new Error("implement run did not become active");
}
